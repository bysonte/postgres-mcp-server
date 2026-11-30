import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseRegistry } from "../src/lib/database-registry.js";
import { parseTunnelConfig } from "../src/lib/ssh-launcher.js";
import { checkConfiguredTunnels, extractCheckSshFlag } from "../src/lib/ssh-check.js";
import { rewritePostgresEndpoint, TunnelManager } from "../src/lib/tunnel-manager.js";
import { asPool, FakePool } from "./helpers.js";

const se7en = parseTunnelConfig({ host: "72.60.61.147", user: "root" });
const pamela = parseTunnelConfig({ host: "82.112.245.45", user: "root" });
const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

afterEach(() => vi.clearAllMocks());

describe("TunnelManager", () => {
  it("rewrites only host and port in PostgreSQL URLs while preserving credentials and query params", () => {
    const rewritten = rewritePostgresEndpoint("postgresql://app%40user:s3cr3t@82.112.245.45:5432/tempe?sslmode=prefer", "127.0.0.1", 59123);
    expect(rewritten).toBe("postgresql://app%40user:s3cr3t@127.0.0.1:59123/tempe?sslmode=prefer");
  });

  it("shares one startup and lease per SSH endpoint while isolating independent servers", async () => {
    const se7enWait = deferred<{ localPort: number; closed: Promise<void>; release: () => void }>();
    const pamelaLease = { localPort: 52002, closed: new Promise<void>(() => {}), release: vi.fn() };
    const se7enLease = { localPort: 51001, closed: new Promise<void>(() => {}), release: vi.fn() };

    const acquire = vi.fn((config) => (config.host === se7en.host ? se7enWait.promise : Promise.resolve(pamelaLease)));
    const manager = new TunnelManager({ acquire });

    const firstSe7en = manager.ensure(se7en);
    const secondSe7en = manager.ensure({ ...se7en });
    await expect(manager.ensure(pamela)).resolves.toBe(52002);
    expect(manager.localPortFor(pamela)).toBe(52002);

    se7enWait.resolve(se7enLease);
    await expect(Promise.all([firstSe7en, secondSe7en])).resolves.toEqual([51001, 51001]);
    expect(acquire).toHaveBeenCalledTimes(2);

    manager.retain([se7en]);
    expect(pamelaLease.release).toHaveBeenCalledOnce();
    expect(se7enLease.release).not.toHaveBeenCalled();
    expect(() => manager.localPortFor(pamela)).toThrow("not active");

    await manager.close();
    expect(se7enLease.release).toHaveBeenCalledOnce();
  });

  it("sanitizes failures, reacquires after tunnel loss, and releases late leases on shutdown", async () => {
    const ended = deferred<void>();
    const firstLease = { localPort: 51001, closed: ended.promise, release: vi.fn() };
    const secondLease = { localPort: 51099, closed: new Promise<void>(() => {}), release: vi.fn() };
    const lateWait = deferred<{ localPort: number; closed: Promise<void>; release: () => void }>();
    const lateLease = { localPort: 53000, closed: new Promise<void>(() => {}), release: vi.fn() };

    const acquire = vi.fn()
      .mockRejectedValueOnce(new Error("password=private"))
      .mockResolvedValueOnce(firstLease)
      .mockResolvedValueOnce(secondLease)
      .mockImplementationOnce(() => lateWait.promise);

    const manager = new TunnelManager({ acquire });
    await expect(manager.ensure(se7en)).rejects.toThrow("SSH tunnel unavailable for this database");
    await expect(manager.ensure(se7en)).resolves.toBe(51001);

    ended.resolve();
    await Promise.resolve();
    await expect(manager.ensure(se7en)).resolves.toBe(51099);

    const pendingPam = expect(manager.ensure(pamela)).rejects.toThrow("shutting down");
    const closing = manager.close();
    lateWait.resolve(lateLease);
    await Promise.all([pendingPam, closing]);
    expect(lateLease.release).toHaveBeenCalledOnce();
    await expect(manager.ensure(se7en)).rejects.toThrow("shutting down");
  });
});

describe("DatabaseRegistry native SSH integration and hot-reload", () => {
  it("opens tunnels only on demand, shares across databases on the same server, and releases removed tunnels on reload", async () => {
    const directory = await mkdtemp(join(tmpdir(), "postgres-ssh-reg-"));
    const envPath = join(directory, ".env");
    const se7enRelease = vi.fn();
    const acquire = vi.fn().mockResolvedValue({
      localPort: 54888,
      closed: new Promise<void>(() => {}),
      release: se7enRelease,
    });
    const tunnels = new TunnelManager({ acquire });
    const resolvedPorts: Array<number | undefined> = [];

    const registry = new DatabaseRegistry({
      envPath,
      env: {},
      logger: quiet,
      tunnels,
      poolFactory: (_config, resolveLocalPort) => {
        const pool = new FakePool();
        const origConnect = pool.connect.bind(pool);
        pool.connect = async () => {
          resolvedPorts.push(resolveLocalPort?.());
          return origConnect();
        };
        return asPool(pool);
      },
    });

    try {
      await writeFile(envPath, `
POSTGRES_SSH_SE7EN_HOST=72.60.61.147
POSTGRES_SSH_SE7EN_USER=root
POSTGRES_DB_HOMERO_URL=postgresql://u:p@127.0.0.1:5432/homero
POSTGRES_DB_HOMERO_SSH=SE7EN
POSTGRES_DB_CARTEDOR_URL=postgresql://u:p@127.0.0.1:5432/cartedor
POSTGRES_DB_CARTEDOR_SSH=SE7EN
POSTGRES_DB_LOCAL_URL=postgresql://u:p@127.0.0.1:5432/local
`);
      await registry.initialize();
      expect(await registry.list()).toHaveLength(3);
      expect(acquire).not.toHaveBeenCalled();

      await registry.withDatabase("LOCAL", async ({ pool }) => {
        const client = await pool.connect();
        client.release();
      });
      expect(acquire).not.toHaveBeenCalled();

      await registry.withDatabase("HOMERO", async ({ pool }) => {
        const client = await pool.connect();
        client.release();
      });
      await registry.withDatabase("CARTEDOR", async ({ pool }) => {
        const client = await pool.connect();
        client.release();
      });
      expect(acquire).toHaveBeenCalledOnce();
      expect(resolvedPorts).toEqual([undefined, 54888, 54888]);

      await writeFile(envPath, "POSTGRES_DB_LOCAL_URL=postgresql://u:p@127.0.0.1:5432/local\n");
      await registry.list();
      expect(se7enRelease).toHaveBeenCalledOnce();
    } finally {
      await registry.shutdown();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("SSH CLI check (--check-ssh)", () => {
  it("parses --check-ssh flags with or without target", () => {
    expect(extractCheckSshFlag(["--other"])).toEqual({ enabled: false });
    expect(extractCheckSshFlag(["--check-ssh"])).toEqual({ enabled: true });
    expect(extractCheckSshFlag(["--check-ssh", "SE7EN"])).toEqual({ enabled: true, target: "SE7EN" });
    expect(extractCheckSshFlag(["--check-ssh=cartedor"])).toEqual({ enabled: true, target: "cartedor" });
    expect(() => extractCheckSshFlag(["--check-ssh="])).toThrow("Missing target");
  });

  it("verifies deduplicated SSH tunnels and releases leases immediately", async () => {
    const release = vi.fn();
    const acquire = vi.fn().mockResolvedValue({ localPort: 57777, closed: new Promise(() => {}), release });
    const envContent = `
POSTGRES_SSH_SE7EN_HOST=72.60.61.147
POSTGRES_DB_HOMERO_URL=postgresql://u:p@127.0.0.1:5432/homero
POSTGRES_DB_HOMERO_SSH=SE7EN
POSTGRES_DB_CARTEDOR_URL=postgresql://u:p@127.0.0.1:5432/cartedor
POSTGRES_DB_CARTEDOR_SSH=SE7EN
POSTGRES_DB_LOCAL_URL=postgresql://u:p@127.0.0.1:5432/local
`;
    const checked = await checkConfiguredTunnels({
      envPath: "memory.env",
      env: {},
      logger: quiet,
      readContent: async () => envContent,
      acquire,
    });
    expect(checked).toBe(1);
    expect(acquire).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(quiet.info).toHaveBeenCalledWith(expect.stringContaining("HOMERO, CARTEDOR"));

    await expect(checkConfiguredTunnels({
      envPath: "memory.env",
      env: {},
      target: "LOCAL",
      logger: quiet,
      readContent: async () => envContent,
      acquire,
    })).rejects.toThrow('No SSH tunnel configured for "LOCAL"');
  });
});
