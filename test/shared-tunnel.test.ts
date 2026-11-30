import { EventEmitter } from "node:events";
import { createConnection } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseTunnelConfig } from "../src/lib/ssh-launcher.js";
import {
  acquireSharedTunnel,
  BROKER_BUSY_EXIT_CODE,
  BROKER_CONFIG_ENV,
  brokerEnvironment,
  connectLease,
  endpoint,
  fingerprint,
  serveSharedTunnel,
} from "../src/lib/shared-tunnel.js";

vi.mock("node:net", () => ({ createConnection: vi.fn(), createServer: vi.fn() }));

const fixedConfig = parseTunnelConfig({ host: "vps.example.com", user: "operator", localPort: 15432 });
const dynamicConfig = parseTunnelConfig({ host: "vps.example.com", user: "operator" });

class FakeSocket extends EventEmitter {
  closed = false;
  setTimeout = vi.fn();
  write = vi.fn();
  destroy = vi.fn(() => {
    if (!this.closed) {
      this.closed = true;
      this.emit("close");
    }
  });
}

function socket() {
  const client = new FakeSocket();
  vi.mocked(createConnection).mockReturnValue(client as never);
  return client;
}

function brokerSetup(localPort = 54111, overrides = {}) {
  let accept!: (client: FakeSocket) => void;
  let closeTunnel!: () => void;
  const lease = {
    localPort,
    release: vi.fn(),
    closed: new Promise<void>((resolve) => { closeTunnel = resolve; }),
  };
  const server = Object.assign(new EventEmitter(), {
    listen: vi.fn((_path, ready) => ready()),
    close: vi.fn((done) => done()),
  });
  const lifecycle = new EventEmitter();
  const open = vi.fn().mockResolvedValue(lease);
  const makeServer = vi.fn((callback) => {
    accept = callback;
    return server;
  });
  const options = { open, makeServer: makeServer as never, lifecycle: lifecycle as never, ...overrides };
  return {
    lease,
    server,
    lifecycle,
    open,
    options,
    accept: (client: FakeSocket) => accept(client),
    closeTunnel: () => closeTunnel(),
  };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("shared tunnel identity and sanitized broker environment", () => {
  it("isolates dynamic tunnels per target and shares fixed-port endpoints to detect collisions", () => {
    const otherDynamic = parseTunnelConfig({ host: "other.example.com", user: "operator" });
    expect(endpoint(dynamicConfig)).not.toBe(endpoint(otherDynamic));
    expect(endpoint(dynamicConfig)).toBe(endpoint(parseTunnelConfig({ host: "vps.example.com", user: "operator" })));

    const otherFixed = parseTunnelConfig({ host: "other.example.com", user: "operator", localPort: 15432 });
    expect(endpoint(fixedConfig)).toBe(endpoint(otherFixed));
    expect(fingerprint(fixedConfig)).not.toBe(fingerprint(otherFixed));
    expect(endpoint(fixedConfig)).not.toContain(fixedConfig.host);
  });

  it("passes serialized tunnel config without leaking database URLs or secrets to child env", () => {
    const env = brokerEnvironment(dynamicConfig, {
      PATH: "/usr/bin",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      POSTGRES_URL: "postgresql://secret:pass@host/db",
      POSTGRES_DB_PROD_URL: "postgresql://secret:pass@host/prod",
    });
    expect(env[BROKER_CONFIG_ENV]).toBe(JSON.stringify(dynamicConfig));
    expect(env.PATH).toBe("/usr/bin");
    expect(env.SSH_AUTH_SOCK).toBe("/tmp/agent.sock");
    expect(env.POSTGRES_URL).toBeUndefined();
    expect(env.POSTGRES_DB_PROD_URL).toBeUndefined();
  });
});

describe("client leases", () => {
  it("accepts fragmented readiness with assigned dynamic port and keeps lease until released", async () => {
    const client = socket();
    const result = connectLease(dynamicConfig, new AbortController().signal);
    client.emit("data", Buffer.from("ready:"));
    client.emit("data", Buffer.from(`${fingerprint(dynamicConfig)}:58901\n`));
    const lease = await result;
    expect(lease.localPort).toBe(58901);
    expect(client.setTimeout).toHaveBeenLastCalledWith(0);
    client.emit("data", Buffer.from("ignored"));
    lease.release();
    await expect(lease.closed).resolves.toBeUndefined();
  });

  it.each([
    "ready:wrong:15432\n",
    `ready:${fingerprint(dynamicConfig)}:0\n`,
    `ready:${fingerprint(dynamicConfig)}:bad\n`,
    "x".repeat(193),
  ])("rejects mismatched or malformed broker response %#", async (response) => {
    const client = socket();
    const result = connectLease(dynamicConfig);
    client.emit("data", Buffer.from(response));
    await expect(result).rejects.toThrow(/response|mismatch/);
    expect(client.destroy).toHaveBeenCalled();
  });

  it.each(["ENOENT", "ECONNREFUSED", "EACCES"])("classifies broker connection error %s without exposing details", async (code) => {
    const client = socket();
    const result = connectLease(dynamicConfig);
    client.emit("error", Object.assign(new Error("private detail"), { code }));
    await expect(result).rejects.toMatchObject({ message: "SSH tunnel broker unavailable", retryable: code !== "EACCES" });
  });

  it.each(["timeout", "close"])("handles %s before readiness", async (event) => {
    const client = socket();
    const result = connectLease(dynamicConfig);
    client.emit(event);
    await expect(result).rejects.toThrow(/timed out|closed before/);
  });

  it("cancels a pending connection and closes an established lease on abort", async () => {
    const controller = new AbortController();
    controller.abort();
    const first = socket();
    await expect(connectLease(dynamicConfig, controller.signal)).rejects.toThrow("cancelled");
    expect(first.destroy).toHaveBeenCalled();

    const active = new AbortController();
    const second = socket();
    const result = connectLease(dynamicConfig, active.signal);
    second.emit("data", Buffer.from(`ready:${fingerprint(dynamicConfig)}:51000\n`));
    const lease = await result;
    active.abort();
    await expect(lease.closed).resolves.toBeUndefined();
  });
});

describe("shared tunnel acquisition", () => {
  it("reuses an existing coordinator without spawning", async () => {
    const lease = { localPort: 51000, closed: new Promise(() => {}), release: vi.fn() };
    const spawnProcess = vi.fn();
    await expect(
      acquireSharedTunnel(dynamicConfig, new AbortController().signal, {
        connect: vi.fn().mockResolvedValue(lease),
        spawnProcess: spawnProcess as never,
      }),
    ).resolves.toBe(lease);
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("starts at most one detached broker, tolerates EADDRINUSE race (exit 2), and connects", async () => {
    const broker = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const unavailable = Object.assign(new Error("missing"), { retryable: true });
    const lease = { localPort: 51234, release: vi.fn(), closed: new Promise(() => {}) };
    const connect = vi.fn().mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable).mockResolvedValue(lease);
    const spawnProcess = vi.fn().mockReturnValue(broker);
    const sleep = vi.fn(async () => { broker.emit("exit", BROKER_BUSY_EXIT_CODE); });

    await expect(
      acquireSharedTunnel(dynamicConfig, new AbortController().signal, {
        connect,
        spawnProcess: spawnProcess as never,
        sleep: sleep as never,
        brokerScriptPath: "/dist/lib/ssh-broker.js",
      }),
    ).resolves.toBe(lease);
    expect(spawnProcess).toHaveBeenCalledOnce();
    expect(spawnProcess.mock.calls[0]?.[1]).toEqual(["/dist/lib/ssh-broker.js"]);
    expect(broker.unref).toHaveBeenCalledOnce();
  });

  it("fails immediately when the spawned broker exits with code 1 instead of waiting 25s", async () => {
    const broker = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const unavailable = Object.assign(new Error("missing"), { retryable: true });
    const spawnProcess = vi.fn().mockReturnValue(broker);
    const sleep = vi.fn(async () => { broker.emit("exit", 1); });

    await expect(
      acquireSharedTunnel(fixedConfig, new AbortController().signal, {
        connect: vi.fn().mockRejectedValue(unavailable),
        spawnProcess: spawnProcess as never,
        sleep: sleep as never,
      }),
    ).rejects.toThrow("SSH tunnel failed to start");
    expect(sleep).toHaveBeenCalledOnce();
  });

  it("reports broker spawn failure and bounds retries", async () => {
    const broker = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const unavailable = Object.assign(new Error("missing"), { retryable: true });
    const spawnProcess = vi.fn().mockReturnValue(broker);
    const sleep = vi.fn(async () => { broker.emit("error", new Error("private detail")); });

    await expect(
      acquireSharedTunnel(dynamicConfig, new AbortController().signal, {
        connect: vi.fn().mockRejectedValue(unavailable),
        spawnProcess: spawnProcess as never,
        sleep: sleep as never,
      }),
    ).rejects.toThrow("Could not start");

    let now = 0;
    const runningBroker = Object.assign(new EventEmitter(), { unref: vi.fn() });
    await expect(
      acquireSharedTunnel(dynamicConfig, new AbortController().signal, {
        connect: vi.fn().mockRejectedValue(unavailable),
        spawnProcess: vi.fn().mockReturnValue(runningBroker) as never,
        now: () => now,
        sleep: (async () => { now += 25_000; }) as never,
      }),
    ).rejects.toThrow("did not become ready");
  });
});

describe("shared broker lifecycle", () => {
  it("announces assigned dynamic port to clients and closes SSH after last client disconnects", async () => {
    const state = brokerSetup(58432);
    const result = serveSharedTunnel(dynamicConfig, state.options);
    await vi.waitFor(() => expect(state.open).toHaveBeenCalledOnce());
    const first = new FakeSocket();
    const second = new FakeSocket();
    state.accept(first);
    state.accept(second);
    expect(first.write).toHaveBeenCalledWith(`ready:${fingerprint(dynamicConfig)}:58432\n`);
    expect(second.write).toHaveBeenCalledWith(`ready:${fingerprint(dynamicConfig)}:58432\n`);
    first.emit("data", Buffer.from("ignored"));
    vi.useFakeTimers();
    first.destroy();
    vi.advanceTimersByTime(1000);
    expect(state.lease.release).not.toHaveBeenCalled();
    second.destroy();
    vi.advanceTimersByTime(1000);
    await result;
    expect(state.lease.release).toHaveBeenCalledOnce();
    expect(state.server.close).toHaveBeenCalledOnce();
  });

  it("waits for SSH readiness before announcing and cleans up on SSH exit or signals", async () => {
    let ready!: (lease: unknown) => void;
    const open = vi.fn(() => new Promise((resolve) => { ready = resolve; }));
    const state = brokerSetup(58432, { open });
    const result = serveSharedTunnel(dynamicConfig, state.options);
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    const client = new FakeSocket();
    state.accept(client);
    expect(client.write).not.toHaveBeenCalled();
    ready(state.lease);
    await vi.waitFor(() => expect(client.write).toHaveBeenCalledWith(`ready:${fingerprint(dynamicConfig)}:58432\n`));
    state.closeTunnel();
    await result;
    expect(client.destroy).toHaveBeenCalled();

    const sigState = brokerSetup(58432);
    const sigResult = serveSharedTunnel(dynamicConfig, sigState.options);
    await vi.waitFor(() => expect(sigState.open).toHaveBeenCalledOnce());
    sigState.lifecycle.emit("SIGTERM");
    await sigResult;
    expect(sigState.lease.release).toHaveBeenCalledOnce();
  });

  it("cleans up on EADDRINUSE, late tunnel startup, or client socket errors", async () => {
    const busy = brokerSetup();
    busy.server.listen.mockImplementation(() => {
      queueMicrotask(() => busy.server.emit("error", Object.assign(new Error("EADDRINUSE"), { code: "EADDRINUSE" })));
    });
    await expect(serveSharedTunnel(dynamicConfig, busy.options)).rejects.toThrow("EADDRINUSE");
    expect(busy.open).not.toHaveBeenCalled();

    let lateReady!: (lease: unknown) => void;
    const lateOpen = vi.fn(() => new Promise((resolve) => { lateReady = resolve; }));
    const late = brokerSetup(58432, { open: lateOpen });
    const lateResult = serveSharedTunnel(dynamicConfig, late.options);
    await vi.waitFor(() => expect(lateOpen).toHaveBeenCalledOnce());
    late.lifecycle.emit("SIGINT");
    lateReady(late.lease);
    await lateResult;
    expect(late.lease.release).toHaveBeenCalledOnce();

    const errState = brokerSetup();
    vi.useFakeTimers();
    const errResult = serveSharedTunnel(dynamicConfig, errState.options);
    await vi.advanceTimersByTimeAsync(0);
    const client = new FakeSocket();
    errState.accept(client);
    client.emit("error", new Error("pipe closed"));
    await vi.advanceTimersByTimeAsync(1000);
    await errResult;
    const rejectedLate = new FakeSocket();
    errState.accept(rejectedLate);
    expect(rejectedLate.destroy).toHaveBeenCalled();
  });
});
