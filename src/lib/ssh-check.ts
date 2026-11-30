import { readFile } from "node:fs/promises";
import { DEFAULT_ENV_PATH, parseDatabaseDefinitions } from "./config.js";
import type { Logger } from "./logger.js";
import { logger as defaultLogger } from "./logger.js";
import { acquireSharedTunnel, fingerprint } from "./shared-tunnel.js";
import type { TunnelLease } from "./ssh-launcher.js";
import type { SshTunnelConfig } from "./types.js";

export interface CheckSshOptions {
  envPath?: string;
  env?: NodeJS.ProcessEnv;
  args?: string[];
  target?: string;
  logger?: Logger;
  readContent?: (path: string) => Promise<string>;
  acquire?: (config: SshTunnelConfig, signal: AbortSignal) => Promise<TunnelLease>;
}

export function extractCheckSshFlag(argv: string[]): { enabled: boolean; target?: string } {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--check-ssh") {
      const next = argv[index + 1];
      const target = next && !next.startsWith("-") ? next : undefined;
      return { enabled: true, ...(target !== undefined && { target }) };
    }
    if (arg?.startsWith("--check-ssh=")) {
      const target = arg.slice("--check-ssh=".length).trim();
      if (!target) throw new Error("Missing target value for --check-ssh");
      return { enabled: true, target };
    }
  }
  return { enabled: false };
}

export async function checkConfiguredTunnels(options: CheckSshOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const envPath = options.envPath ?? env.POSTGRES_ENV_PATH ?? DEFAULT_ENV_PATH;
  const log = options.logger ?? defaultLogger;
  const readContent = options.readContent ?? ((path: string) => readFile(path, "utf8"));
  const acquire = options.acquire ?? ((config: SshTunnelConfig, signal: AbortSignal) => acquireSharedTunnel(config, signal));

  const content = await readContent(envPath);
  const definitions = parseDatabaseDefinitions(content, env, options.args ?? []);
  const normalizedTarget = options.target?.trim().toUpperCase();

  const groups = new Map<string, { config: SshTunnelConfig; databases: string[] }>();
  for (const [name, definition] of definitions) {
    const ssh = definition.config.ssh;
    if (!ssh) continue;
    if (normalizedTarget && name.toUpperCase() !== normalizedTarget && definition.sshProfile !== normalizedTarget) {
      continue;
    }
    const key = fingerprint(ssh);
    const group = groups.get(key);
    if (group) group.databases.push(name);
    else groups.set(key, { config: ssh, databases: [name] });
  }

  if (groups.size === 0) {
    throw new Error(
      normalizedTarget
        ? `No SSH tunnel configured for "${normalizedTarget}"`
        : "No SSH tunnels configured in .env",
    );
  }

  const controller = new AbortController();
  for (const { config, databases } of groups.values()) {
    const lease = await acquire(config, controller.signal);
    try {
      log.info(`SSH tunnel ready for ${databases.join(", ")} (127.0.0.1:${lease.localPort} -> ${config.remoteHost}:${config.remotePort})`);
    } finally {
      lease.release();
    }
  }
  return groups.size;
}
