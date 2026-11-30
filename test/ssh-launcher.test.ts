import { EventEmitter } from "node:events";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertPortAvailable,
  openTunnel,
  parseTunnelConfig,
  probePostgres,
  reserveLoopbackPort,
  sshArguments,
  waitForPostgres,
} from "../src/lib/ssh-launcher.js";

vi.mock("node:net", () => ({ createConnection: vi.fn(), createServer: vi.fn() }));

const config = parseTunnelConfig({ host: "vps.example.com", user: "operator", localPort: 15432 });

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  kill = vi.fn((signal?: NodeJS.Signals | number) => {
    this.killed = true;
    this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
    this.emit("exit", null, this.signalCode);
    return true;
  });
}

beforeEach(() => vi.clearAllMocks());

describe("SSH tunnel configuration and arguments", () => {
  it("uses a loopback-only local forward and noninteractive verified SSH", () => {
    const args = sshArguments(config);
    expect(config).toMatchObject({ sshPort: 22, localPort: 15432, remoteHost: "127.0.0.1", remotePort: 5432 });
    expect(args).toContain("127.0.0.1:15432:127.0.0.1:5432");
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args).toContain("ServerAliveInterval=15");
    expect(args).toContain("ServerAliveCountMax=3");
    expect(args).toContain("operator@vps.example.com");
    expect(args).not.toContain("-i");
  });

  it("supports SSH aliases without explicit user, home expansion, and custom remote host", () => {
    const aliasConfig = parseTunnelConfig({
      host: "bysonte_home_lab",
      sshPort: 2222,
      remoteHost: "10.9.10.10",
      remotePort: 5433,
      identityFile: "~/.ssh/bysonte",
    });
    expect(aliasConfig.localPort).toBeUndefined();
    expect(aliasConfig.identityFile).toBe(join(homedir(), ".ssh", "bysonte"));
    const args = sshArguments(aliasConfig, 51234);
    expect(args).toEqual(expect.arrayContaining([
      "2222",
      "127.0.0.1:51234:10.9.10.10:5433",
      "IdentitiesOnly=yes",
      join(homedir(), ".ssh", "bysonte"),
      "bysonte_home_lab",
    ]));
    expect(() => sshArguments(aliasConfig)).toThrow("local port");
  });

  it.each([
    null,
    [],
    {},
    { host: "-oProxyCommand=bad", user: "ops" },
    { host: "vps", remoteHost: "-oLocalCommand=bad" },
    { host: "vps", user: "ops;bad" },
    { host: "vps", user: "ops", localPort: 0 },
    { host: "vps", user: "ops", sshPort: 65536 },
    { host: "vps", user: "ops", remotePort: "5432" },
    { host: "vps", user: "ops", identityFile: " " },
  ])("rejects unsafe or invalid settings without leaking their contents", (value) => {
    expect(() => parseTunnelConfig(value)).toThrow("Invalid SSH tunnel configuration");
  });
});

describe("loopback port reservation", () => {
  it("reserves a dynamic or explicit loopback port exclusively", async () => {
    const server = new EventEmitter() as EventEmitter & {
      listen: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      address: ReturnType<typeof vi.fn>;
    };
    server.address = vi.fn(() => ({ port: 54321 }));
    server.close = vi.fn((done) => done());
    server.listen = vi.fn((_options, done) => done());
    vi.mocked(createServer).mockReturnValue(server as never);

    await expect(reserveLoopbackPort()).resolves.toBe(54321);
    expect(server.listen.mock.calls[0]?.[0]).toEqual({ host: "127.0.0.1", port: 0, exclusive: true });

    server.address = vi.fn(() => ({ port: 15432 }));
    await assertPortAvailable(15432);
    expect(server.listen.mock.calls[1]?.[0]).toEqual({ host: "127.0.0.1", port: 15432, exclusive: true });
  });

  it("refuses an occupied explicit port and distinguishes dynamic allocation failure", async () => {
    const server = new EventEmitter() as EventEmitter & { listen: ReturnType<typeof vi.fn> };
    server.listen = vi.fn();
    vi.mocked(createServer).mockReturnValue(server as never);

    const fixed = assertPortAvailable(15432);
    server.emit("error", new Error("EADDRINUSE"));
    await expect(fixed).rejects.toThrow("already in use");

    const dynamicServer = new EventEmitter() as EventEmitter & { listen: ReturnType<typeof vi.fn> };
    dynamicServer.listen = vi.fn();
    vi.mocked(createServer).mockReturnValue(dynamicServer as never);
    const dynamic = reserveLoopbackPort(0);
    dynamicServer.emit("error", new Error("EACCES"));
    await expect(dynamic).rejects.toThrow("Cannot allocate");
  });

  it("sanitizes errors releasing the probe port", async () => {
    const server = new EventEmitter() as EventEmitter & {
      listen: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      address: ReturnType<typeof vi.fn>;
    };
    server.address = vi.fn(() => ({ port: 15432 }));
    server.close = vi.fn((done) => done(new Error("sensitive details")));
    server.listen = vi.fn((_options, done) => done());
    vi.mocked(createServer).mockReturnValue(server as never);
    await expect(assertPortAvailable(15432)).rejects.toThrow("Cannot reserve SSH tunnel local port");
  });
});

describe("PostgreSQL readiness without credentials or SQL", () => {
  function socket() {
    const connection = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), write: vi.fn(), destroy: vi.fn() });
    vi.mocked(createConnection).mockReturnValue(connection as never);
    return connection;
  }

  it.each(["S", "N"])("accepts PostgreSQL SSLRequest response %s", async (response) => {
    const connection = socket();
    const result = probePostgres(15432);
    connection.emit("connect");
    expect(connection.write).toHaveBeenCalledWith(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]));
    connection.emit("data", Buffer.from(response));
    await expect(result).resolves.toBe(true);
    expect(connection.destroy).toHaveBeenCalledOnce();
    expect(createConnection).toHaveBeenCalledWith({ host: "127.0.0.1", port: 15432 });
  });

  it.each(["error", "timeout", "close"])("handles socket %s safely", async (event) => {
    const connection = socket();
    const result = probePostgres(15432);
    connection.emit(event);
    await expect(result).resolves.toBe(false);
    expect(connection.destroy).toHaveBeenCalledOnce();
  });

  it("rejects a non-PostgreSQL listener", async () => {
    const connection = socket();
    const result = probePostgres(15432);
    connection.emit("data", Buffer.from("HTTP/1.1"));
    await expect(result).resolves.toBe(false);
  });

  it("cancels an active probe and avoids connections if already cancelled", async () => {
    const controller = new AbortController();
    const connection = socket();
    const result = probePostgres(15432, controller.signal);
    controller.abort();
    await expect(result).resolves.toBe(false);
    expect(connection.destroy).toHaveBeenCalledOnce();
    vi.mocked(createConnection).mockClear();
    await expect(probePostgres(15432, controller.signal)).resolves.toBe(false);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("retries until ready and bounds startup timeout", async () => {
    const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const sleep = vi.fn().mockResolvedValue(undefined);
    await waitForPostgres(15432, new AbortController().signal, { probe, sleep, now: () => 0 });
    expect(probe).toHaveBeenCalledTimes(2);

    const controller = new AbortController();
    let now = 0;
    const failProbe = vi.fn().mockResolvedValue(false);
    await expect(
      waitForPostgres(15432, controller.signal, { probe: failProbe, sleep: vi.fn(async () => { now += 100; }), now: () => now, timeout: 200 }),
    ).rejects.toThrow("did not become ready");
  });
});

describe("openTunnel lifecycle", () => {
  it("allocates a dynamic port when localPort is omitted, waits for Postgres, and releases cleanly", async () => {
    const child = new FakeChild();
    const spawnProcess = vi.fn().mockReturnValue(child);
    const reservePort = vi.fn().mockResolvedValue(59123);
    const waitReady = vi.fn().mockResolvedValue(undefined);
    const dynamicConfig = parseTunnelConfig({ host: "72.60.61.147", user: "root" });

    const lease = await openTunnel(dynamicConfig, { spawnProcess: spawnProcess as never, reservePort, waitReady });
    expect(reservePort).toHaveBeenCalledWith(0);
    expect(lease.localPort).toBe(59123);
    expect(waitReady).toHaveBeenCalledWith(59123, expect.any(AbortSignal));
    expect(spawnProcess).toHaveBeenCalledWith(
      "ssh",
      sshArguments(dynamicConfig, 59123),
      { stdio: ["ignore", "ignore", "ignore"], windowsHide: true, shell: false },
    );

    lease.release();
    expect(child.kill).toHaveBeenCalledOnce();
    await expect(lease.closed).resolves.toEqual({ type: "ssh", code: 1 });
  });

  it.each(["exit", "error"])("cleans up on SSH %s during startup", async (event) => {
    const child = new FakeChild();
    const spawnProcess = vi.fn().mockReturnValue(child);
    const opening = openTunnel(config, {
      spawnProcess: spawnProcess as never,
      reservePort: vi.fn().mockResolvedValue(15432),
      waitReady: () => new Promise(() => {}),
    });
    const assertion = expect(opening).rejects.toThrow("SSH tunnel failed to start");
    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledOnce());
    child.exitCode = 255;
    child.emit(event, event === "error" ? new Error("private details") : 255);
    await assertion;
  });

  it("cancels before spawning or during readiness and escalates SIGKILL if child hangs", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const spawnProcess = vi.fn();
    await expect(openTunnel(config, {
      spawnProcess: spawnProcess as never,
      reservePort: vi.fn().mockResolvedValue(15432),
      signal: aborted.signal,
    })).rejects.toThrow("cancelled");
    expect(spawnProcess).not.toHaveBeenCalled();

    const child = new FakeChild();
    child.kill.mockImplementation(() => {
      child.killed = true;
      return true;
    });
    const active = new AbortController();
    const opening = openTunnel(config, {
      spawnProcess: vi.fn().mockReturnValue(child) as never,
      reservePort: vi.fn().mockResolvedValue(15432),
      waitReady: () => new Promise(() => {}),
      signal: active.signal,
    });
    const rejected = expect(opening).rejects.toThrow("SSH tunnel failed to start");
    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(0);
      active.abort();
      await rejected;
      expect(child.kill).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(child.kill).toHaveBeenLastCalledWith("SIGKILL");
    } finally {
      vi.useRealTimers();
    }
  });
});
