import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createConnection, createServer, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isValidPort, openTunnel, type OpenTunnelOptions, type TunnelLease } from "./ssh-launcher.js";
import type { SshTunnelConfig } from "./types.js";

export const BROKER_CONFIG_ENV = "POSTGRES_SSH_BROKER_CONFIG";
export const BROKER_BUSY_EXIT_CODE = 2;

function isDatabaseSecretKey(key: string): boolean {
  const upper = key.toUpperCase();
  return upper === "DATABASE_URL" || upper.startsWith("POSTGRES_") || upper.startsWith("PG");
}

export interface AcquireSharedTunnelOptions {
  connect?: (config: SshTunnelConfig, signal?: AbortSignal) => Promise<TunnelLease>;
  spawnProcess?: typeof spawn;
  sleep?: typeof delay;
  now?: () => number;
  brokerScriptPath?: string;
}

export interface ServeSharedTunnelOptions {
  open?: (config: SshTunnelConfig, options?: OpenTunnelOptions) => Promise<TunnelLease>;
  makeServer?: typeof createServer;
  lifecycle?: Pick<NodeJS.Process, "once" | "removeListener">;
  idleMs?: number;
}

interface RetryableError extends Error {
  retryable?: boolean;
}

export function fingerprint(config: SshTunnelConfig): string {
  return createHash("sha256").update(JSON.stringify({
    host: config.host,
    user: config.user ?? null,
    sshPort: config.sshPort,
    localPort: config.localPort ?? null,
    remoteHost: config.remoteHost,
    remotePort: config.remotePort,
    identityFile: config.identityFile ?? null,
  })).digest("hex");
}

export function endpoint(config: SshTunnelConfig): string {
  const scope = config.localPort !== undefined
    ? `${homedir()}:port:${config.localPort}`
    : `${homedir()}:tunnel:${fingerprint(config)}`;
  const id = createHash("sha256").update(scope).digest("hex").slice(0, 24);
  return process.platform === "win32"
    ? `\\\\.\\pipe\\postgres-mcp-ssh-${id}`
    : join(tmpdir(), `postgres-mcp-ssh-${id}.sock`);
}

export function brokerEnvironment(config: SshTunnelConfig, sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && !isDatabaseSecretKey(key)) {
      env[key] = value;
    }
  }
  env[BROKER_CONFIG_ENV] = JSON.stringify(config);
  return env;
}

function parseBrokerReadyLine(line: string, expectedFingerprint: string, fallbackPort?: number): number | undefined {
  const prefix = `ready:${expectedFingerprint}`;
  if (line === `${prefix}\n` && isValidPort(fallbackPort)) return fallbackPort;
  if (!line.startsWith(`${prefix}:`) || !line.endsWith("\n")) return undefined;
  const rawPort = line.slice(prefix.length + 1, -1);
  if (!/^\d+$/.test(rawPort)) return undefined;
  const parsed = Number(rawPort);
  return isValidPort(parsed) ? parsed : undefined;
}

export function connectLease(config: SshTunnelConfig, signal?: AbortSignal): Promise<TunnelLease> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: endpoint(config) });
    const expected = fingerprint(config);
    let ready = false;
    let settled = false;
    let text = "";
    let markClosed!: () => void;
    const closed = new Promise<void>((done) => { markClosed = done; });

    const fail = (error: Error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
      socket.destroy();
    };
    const abort = () => fail(new Error("SSH tunnel connection cancelled"));
    signal?.addEventListener("abort", abort, { once: true });
    socket.setTimeout(20_000);

    socket.on("error", (error: NodeJS.ErrnoException) => {
      const unavailable = error.code !== undefined && ["ENOENT", "ECONNREFUSED"].includes(error.code);
      const wrapped: RetryableError = Object.assign(new Error("SSH tunnel broker unavailable"), { retryable: unavailable });
      fail(wrapped);
    });
    socket.once("timeout", () => fail(new Error("SSH tunnel broker timed out")));
    socket.once("close", () => {
      signal?.removeEventListener("abort", abort);
      markClosed();
      if (!ready) fail(new Error("SSH tunnel broker closed before becoming ready"));
    });
    socket.on("data", (data: Buffer) => {
      if (ready) return;
      text += data.toString("utf8");
      if (text.length > 192) {
        fail(new Error("Invalid SSH tunnel broker response"));
        return;
      }
      if (!text.includes("\n")) return;
      const localPort = parseBrokerReadyLine(text, expected, config.localPort);
      if (localPort === undefined) {
        fail(new Error("SSH tunnel broker configuration mismatch"));
        return;
      }
      ready = true;
      settled = true;
      socket.setTimeout(0);
      resolve({ localPort, closed, release: () => socket.destroy() });
    });

    if (signal?.aborted) abort();
  });
}

export async function acquireSharedTunnel(
  config: SshTunnelConfig,
  signal: AbortSignal,
  options: AcquireSharedTunnelOptions = {},
): Promise<TunnelLease> {
  const {
    connect = connectLease,
    spawnProcess = spawn,
    sleep = delay,
    now = Date.now,
    brokerScriptPath = fileURLToPath(new URL("./ssh-broker.js", import.meta.url)),
  } = options;

  const deadline = now() + 25_000;
  let started = false;
  let spawnFailed = false;
  let brokerFailed = false;

  while (!signal.aborted && now() < deadline) {
    try {
      return await connect(config, signal);
    } catch (error) {
      if (!(error as RetryableError).retryable) throw error;
      if (brokerFailed) {
        throw new Error("SSH tunnel failed to start; check SSH access and tunnel configuration");
      }
      if (!started) {
        started = true;
        const broker = spawnProcess(process.execPath, [brokerScriptPath], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          shell: false,
          env: brokerEnvironment(config),
        });
        broker.once("error", () => { spawnFailed = true; });
        broker.once("exit", (code) => {
          if (code !== 0 && code !== BROKER_BUSY_EXIT_CODE) brokerFailed = true;
        });
        broker.unref();
      }
      if (spawnFailed) throw new Error("Could not start SSH tunnel broker");
      await sleep(100, undefined, { signal });
    }
  }
  throw new Error("SSH tunnel broker did not become ready");
}

export async function serveSharedTunnel(config: SshTunnelConfig, options: ServeSharedTunnelOptions = {}): Promise<void> {
  const {
    open = openTunnel,
    makeServer = createServer,
    lifecycle = process,
    idleMs = 1_000,
  } = options;
  const controller = new AbortController();
  const clients = new Set<Socket>();
  const expected = fingerprint(config);
  let lease: TunnelLease | undefined;
  let ending = false;
  let timer: NodeJS.Timeout | undefined;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });

  const announce = (client: Socket) => {
    if (lease) client.write(`ready:${expected}:${lease.localPort}\n`);
  };
  const scheduleIdle = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(shutdown, ms);
  };
  const server = makeServer((client) => {
    if (ending) {
      client.destroy();
      return;
    }
    clients.add(client);
    clearTimeout(timer);
    client.on("error", () => client.destroy());
    client.on("data", () => {});
    client.once("close", () => {
      clients.delete(client);
      if (clients.size === 0 && !ending) scheduleIdle(idleMs);
    });
    if (lease) announce(client);
  });

  function shutdown(): void {
    if (ending) return;
    ending = true;
    clearTimeout(timer);
    controller.abort();
    for (const client of clients) client.destroy();
    lease?.release();
    server.close(() => {});
    finish();
  }

  lifecycle.once("SIGINT", shutdown);
  lifecycle.once("SIGTERM", shutdown);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint(config), resolve);
    });
    server.on("error", shutdown);
    scheduleIdle(25_000);
    const opened = await open(config, { signal: controller.signal });
    if (ending) {
      opened.release();
      return;
    }
    lease = opened;
    for (const client of clients) announce(client);
    void opened.closed.then(shutdown);
    await done;
  } finally {
    shutdown();
    lifecycle.removeListener("SIGINT", shutdown);
    lifecycle.removeListener("SIGTERM", shutdown);
  }
}
