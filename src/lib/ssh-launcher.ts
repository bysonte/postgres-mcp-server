import { spawn, type ChildProcess } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SshTunnelConfig } from "./types.js";

const HOST_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const USER_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
const SSL_REQUEST_PACKET = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);

export interface TunnelLease {
  localPort: number;
  closed: Promise<unknown>;
  release: () => void;
}

export interface WaitForPostgresDeps {
  probe?: (port: number, signal?: AbortSignal) => Promise<boolean>;
  sleep?: typeof delay;
  now?: () => number;
  timeout?: number;
}

export interface OpenTunnelOptions {
  spawnProcess?: typeof spawn;
  reservePort?: (port?: number) => Promise<number>;
  waitReady?: (port: number, signal: AbortSignal) => Promise<void>;
  sshCommand?: string;
  signal?: AbortSignal;
}

export function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535;
}

export function expandIdentityPath(identityFile: string): string {
  const trimmed = identityFile.trim();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function parseTunnelConfig(value: unknown): SshTunnelConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid SSH tunnel configuration");
  }
  const raw = value as Record<string, unknown>;
  const {
    host,
    user,
    sshPort = 22,
    localPort,
    remoteHost = "127.0.0.1",
    remotePort = 5432,
    identityFile,
  } = raw;

  if (
    typeof host !== "string" || !HOST_PATTERN.test(host)
    || (user !== undefined && (typeof user !== "string" || !USER_PATTERN.test(user)))
    || typeof remoteHost !== "string" || !HOST_PATTERN.test(remoteHost)
    || !isValidPort(sshPort)
    || !isValidPort(remotePort)
    || (localPort !== undefined && !isValidPort(localPort))
    || (identityFile !== undefined && (typeof identityFile !== "string" || !identityFile.trim()))
  ) {
    throw new Error("Invalid SSH tunnel configuration");
  }

  return {
    host,
    sshPort,
    remoteHost,
    remotePort,
    ...(user !== undefined && { user }),
    ...(localPort !== undefined && { localPort }),
    ...(identityFile !== undefined && { identityFile: expandIdentityPath(identityFile) }),
  };
}

export function sshArguments(config: SshTunnelConfig, localPort = config.localPort): string[] {
  if (!isValidPort(localPort)) {
    throw new Error("Invalid SSH tunnel local port");
  }
  return [
    "-N", "-T",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ConnectionAttempts=1",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-p", String(config.sshPort),
    ...(config.identityFile ? ["-o", "IdentitiesOnly=yes", "-i", config.identityFile] : []),
    "-L", `127.0.0.1:${localPort}:${config.remoteHost}:${config.remotePort}`,
    config.user ? `${config.user}@${config.host}` : config.host,
  ];
}

export function reserveLoopbackPort(port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", () => reject(new Error(
      port === 0
        ? "Cannot allocate SSH tunnel local port"
        : "SSH tunnel local port is already in use; close the other launcher or choose another port",
    )));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      const address = server.address();
      const assigned = typeof address === "object" && address ? address.port : port;
      server.close((error) => {
        if (error || !isValidPort(assigned)) {
          reject(new Error("Cannot reserve SSH tunnel local port"));
          return;
        }
        resolve(assigned);
      });
    });
  });
}

export async function assertPortAvailable(port: number): Promise<void> {
  await reserveLoopbackPort(port);
}

export function probePostgres(port: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      resolve(ready);
    };
    const abort = () => finish(false);
    signal?.addEventListener("abort", abort, { once: true });
    socket.setTimeout(500);
    socket.once("connect", () => { socket.write(SSL_REQUEST_PACKET); });
    socket.once("data", (data) => finish(data.length === 1 && (data[0] === 83 || data[0] === 78)));
    socket.once("error", abort);
    socket.once("timeout", abort);
    socket.once("close", abort);
  });
}

export async function waitForPostgres(port: number, signal: AbortSignal, dependencies: WaitForPostgresDeps = {}): Promise<void> {
  const { probe = probePostgres, sleep = delay, now = Date.now, timeout = 15_000 } = dependencies;
  const deadline = now() + timeout;
  while (!signal.aborted && now() < deadline) {
    if (await probe(port, signal)) return;
    await sleep(100, undefined, { signal });
  }
  throw new Error("SSH tunnel did not become ready; check SSH access and PostgreSQL");
}

function exited(child: ChildProcess): Promise<{ type: "ssh"; code: number }> {
  return new Promise((resolve) => {
    child.once("error", () => resolve({ type: "ssh", code: 1 }));
    child.once("exit", (code) => resolve({ type: "ssh", code: code ?? 1 }));
  });
}

function stopChild(child: ChildProcess | undefined): void {
  if (child && child.exitCode === null && child.signalCode === null && !child.killed) {
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 5_000);
    force.unref();
    child.once("exit", () => clearTimeout(force));
    child.kill();
  }
}

export async function openTunnel(config: SshTunnelConfig, options: OpenTunnelOptions = {}): Promise<TunnelLease> {
  const {
    spawnProcess = spawn,
    reservePort = reserveLoopbackPort,
    waitReady = waitForPostgres,
    sshCommand = "ssh",
    signal,
  } = options;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();

  let tunnel: ChildProcess | undefined;
  let ready = false;
  try {
    const localPort = await reservePort(config.localPort ?? 0);
    if (controller.signal.aborted) throw new Error("SSH tunnel startup cancelled");
    tunnel = spawnProcess(sshCommand, sshArguments(config, localPort), {
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
      shell: false,
    });
    const closed = exited(tunnel);
    const startup = await Promise.race([
      waitReady(localPort, controller.signal).then(() => ({ type: "ready" as const })),
      closed,
      new Promise<{ type: "stop" }>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve({ type: "stop" }), { once: true });
      }),
    ]);
    if (startup.type !== "ready") {
      throw new Error("SSH tunnel failed to start; check SSH key access and known_hosts");
    }
    ready = true;
    const activeTunnel = tunnel;
    return { localPort, closed, release: () => stopChild(activeTunnel) };
  } finally {
    signal?.removeEventListener("abort", abort);
    controller.abort();
    if (!ready) stopChild(tunnel);
  }
}
