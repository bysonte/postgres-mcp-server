import { acquireSharedTunnel, fingerprint } from "./shared-tunnel.js";
import type { TunnelLease } from "./ssh-launcher.js";
import type { SshTunnelConfig } from "./types.js";

export interface TunnelManagerOptions {
  acquire?: (config: SshTunnelConfig, signal: AbortSignal) => Promise<TunnelLease>;
}

interface TunnelEntry {
  lease?: TunnelLease | undefined;
  pending?: Promise<number> | undefined;
}

export function rewritePostgresEndpoint(databaseUrl: string, host: string, port: number): string {
  const parsed = new URL(databaseUrl);
  parsed.hostname = host;
  parsed.port = String(port);
  return parsed.toString();
}

/** Lazy per-tunnel lease manager shared across databases targeting the same SSH endpoint. */
export class TunnelManager {
  private readonly acquire: (config: SshTunnelConfig, signal: AbortSignal) => Promise<TunnelLease>;
  private readonly entries = new Map<string, TunnelEntry>();
  private readonly controller = new AbortController();
  private closed = false;

  constructor(options: TunnelManagerOptions = {}) {
    this.acquire = options.acquire ?? ((config, signal) => acquireSharedTunnel(config, signal));
  }

  async ensure(config: SshTunnelConfig): Promise<number> {
    if (this.closed) throw new Error("SSH tunnel access is shutting down");
    const key = fingerprint(config);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {};
      this.entries.set(key, entry);
    }
    if (entry.lease) return entry.lease.localPort;
    if (entry.pending) return entry.pending;
    const target = entry;
    const pending = (async () => {
      const current = await this.acquire(config, this.controller.signal);
      if (this.closed || this.entries.get(key) !== target) {
        current.release();
        throw new Error("SSH tunnel access is shutting down");
      }
      target.lease = current;
      void current.closed.then(() => {
        if (target.lease === current) target.lease = undefined;
      });
      return current.localPort;
    })().catch((error) => {
      if (this.closed && error instanceof Error && error.message.includes("shutting down")) {
        throw error;
      }
      throw new Error("SSH tunnel unavailable for this database; check SSH access and tunnel configuration");
    }).finally(() => {
      target.pending = undefined;
    });
    target.pending = pending;
    return pending;
  }

  localPortFor(config: SshTunnelConfig): number {
    const port = this.entries.get(fingerprint(config))?.lease?.localPort;
    if (port === undefined) {
      throw new Error("SSH tunnel is not active for this database");
    }
    return port;
  }

  retain(activeConfigs: Iterable<SshTunnelConfig>): void {
    const keep = new Set<string>();
    for (const config of activeConfigs) {
      keep.add(fingerprint(config));
    }
    for (const [key, entry] of this.entries) {
      if (!keep.has(key)) {
        entry.lease?.release();
        entry.lease = undefined;
        this.entries.delete(key);
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.controller.abort();
    const pending: Array<Promise<unknown>> = [];
    for (const entry of this.entries.values()) {
      entry.lease?.release();
      entry.lease = undefined;
      if (entry.pending) pending.push(entry.pending.catch(() => {}));
    }
    this.entries.clear();
    await Promise.all(pending);
  }
}
