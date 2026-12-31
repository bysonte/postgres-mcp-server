import { parse } from "dotenv";
import { fileURLToPath } from "node:url";
import { parseTunnelConfig } from "./ssh-launcher.js";
import type { AppConfig, SshTunnelConfig } from "./types.js";

const DEFAULTS = {
  NAME: "postgres-mcp-server",
  VERSION: "1.0.0",
  TRANSACTION_TIMEOUT_MS: 60_000,
  MONITOR_INTERVAL_MS: 5_000,
  MAX_CONCURRENT_TRANSACTIONS: 5,
  MAX_READ_ROWS: 1000,
  PG_MAX_CONNECTIONS: 10,
  PG_IDLE_TIMEOUT_MS: 30_000,
  PG_STATEMENT_TIMEOUT_MS: 30_000,
} as const;

type Env = NodeJS.ProcessEnv;

function readBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  if (value.toLowerCase() === "true") return true;
  if (value.toLowerCase() === "false") return false;
  throw new Error("Boolean configuration must be true or false");
}

function readPositiveInt(env: Env, key: string, defaultValue: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return defaultValue;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${key} must be a positive integer`);
  }
  return value;
}

function readOptionalPort(env: Env, key: string): number | undefined {
  const raw = env[key];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value <= 0 || value > 65535) {
    throw new Error(`${key} must be a valid TCP port (1-65535)`);
  }
  return value;
}

function readOptionalText(env: Env, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined || raw === "") return undefined;
  if (raw.includes("\n") || raw.includes("\r")) throw new Error(`Invalid ${key}`);
  return raw.trim();
}

export interface DatabaseDefinition {
  description: string;
  sshProfile?: string;
  config: AppConfig;
}

export type DatabaseDefinitions = Map<string, DatabaseDefinition>;

export const DEFAULT_ENV_PATH = fileURLToPath(new URL("../../.env", import.meta.url));

// Longest suffixes first so `.find((part) => key.endsWith(...))` never matches a shorter suffix early.
const DB_FIELDS = [
  "MAX_CONCURRENT_TRANSACTIONS",
  "ENABLE_TRANSACTION_MONITOR",
  "TRANSACTION_TIMEOUT_MS",
  "STATEMENT_TIMEOUT_MS",
  "MONITOR_INTERVAL_MS",
  "ENABLE_MAINTENANCE",
  "SSH_IDENTITY_FILE",
  "IDLE_TIMEOUT_MS",
  "MAX_CONNECTIONS",
  "SSH_REMOTE_HOST",
  "SSH_REMOTE_PORT",
  "SSH_LOCAL_PORT",
  "ENABLE_WRITE",
  "DESCRIPTION",
  "SSH_HOST",
  "SSH_USER",
  "SSH_PORT",
  "SSH",
  "URL",
] as const;

const SSH_PROFILE_FIELDS = [
  "IDENTITY_FILE",
  "REMOTE_HOST",
  "REMOTE_PORT",
  "LOCAL_PORT",
  "HOST",
  "USER",
  "PORT",
] as const;

interface PartialSshSettings {
  host?: string;
  user?: string;
  sshPort?: number;
  localPort?: number;
  remoteHost?: string;
  remotePort?: number;
  identityFile?: string;
}

function validateUrl(url: string): URL {
  try {
    const parsed = new URL(url);
    if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !parsed.hostname || !parsed.pathname.slice(1)) {
      throw new Error();
    }
    return parsed;
  } catch {
    throw new Error("Invalid PostgreSQL URL in configuration");
  }
}

function defaultPortFromUrl(databaseUrl: string): number {
  try {
    const parsed = new URL(databaseUrl);
    return parsed.port ? Number(parsed.port) : 5432;
  } catch {
    return 5432;
  }
}

function parseFile(content: string): Env {
  const keys = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!match) throw new Error("Invalid .env syntax");
    const key = match[1];
    if (!key || keys.has(key)) throw new Error("Duplicate or invalid .env key");
    keys.add(key);
    const value = match[2]?.trimStart() ?? "";
    if (value.startsWith("\"") || value.startsWith("'") || value.startsWith("`")) {
      const end = value.lastIndexOf(value[0] ?? "");
      if (end === 0 || !/^(\s*|\s*#.*)$/.test(value.slice(end + 1))) throw new Error("Invalid .env quoted value");
    }
  }
  return parse(content);
}

function readSshSettings(env: Env, prefix: string): PartialSshSettings {
  const host = readOptionalText(env, `${prefix}HOST`);
  const user = readOptionalText(env, `${prefix}USER`);
  const sshPort = readOptionalPort(env, `${prefix}PORT`);
  const localPort = readOptionalPort(env, `${prefix}LOCAL_PORT`);
  const remoteHost = readOptionalText(env, `${prefix}REMOTE_HOST`);
  const remotePort = readOptionalPort(env, `${prefix}REMOTE_PORT`);
  const identityFile = readOptionalText(env, `${prefix}IDENTITY_FILE`);
  return {
    ...(host !== undefined && { host }),
    ...(user !== undefined && { user }),
    ...(sshPort !== undefined && { sshPort }),
    ...(localPort !== undefined && { localPort }),
    ...(remoteHost !== undefined && { remoteHost }),
    ...(remotePort !== undefined && { remotePort }),
    ...(identityFile !== undefined && { identityFile }),
  };
}

function hasAnySshField(settings: PartialSshSettings): boolean {
  return Object.keys(settings).length > 0;
}

function parseSshProfiles(fileEnv: Env): Map<string, PartialSshSettings> {
  const names = new Set<string>();
  for (const key of Object.keys(fileEnv)) {
    if (!key.startsWith("POSTGRES_SSH_")) continue;
    const field = SSH_PROFILE_FIELDS.find((part) => key.endsWith(`_${part}`));
    const name = field ? key.slice("POSTGRES_SSH_".length, -field.length - 1) : "";
    if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
      throw new Error(`Invalid SSH configuration key: ${key}`);
    }
    names.add(name);
  }

  const profiles = new Map<string, PartialSshSettings>();
  for (const name of names) {
    const prefix = `POSTGRES_SSH_${name}_`;
    const settings = readSshSettings(fileEnv, prefix);
    if (!settings.host) throw new Error(`Missing ${prefix}HOST`);
    parseTunnelConfig({
      ...settings,
      sshPort: settings.sshPort ?? 22,
      remoteHost: settings.remoteHost ?? "127.0.0.1",
      remotePort: settings.remotePort ?? 5432,
    });
    profiles.set(name, settings);
  }
  return profiles;
}

function resolveSshTunnelConfig(
  base: PartialSshSettings | undefined,
  inline: PartialSshSettings,
  urlPort: number,
  missingHostKey: string,
): SshTunnelConfig | undefined {
  if (!base && !hasAnySshField(inline)) return undefined;
  const host = inline.host ?? base?.host;
  if (!host) throw new Error(`Missing ${missingHostKey}`);
  const user = inline.user ?? base?.user;
  const localPort = inline.localPort ?? base?.localPort;
  const identityFile = inline.identityFile ?? base?.identityFile;
  return parseTunnelConfig({
    host,
    sshPort: inline.sshPort ?? base?.sshPort ?? 22,
    remoteHost: inline.remoteHost ?? base?.remoteHost ?? "127.0.0.1",
    remotePort: inline.remotePort ?? base?.remotePort ?? urlPort,
    ...(user !== undefined && { user }),
    ...(localPort !== undefined && { localPort }),
    ...(identityFile !== undefined && { identityFile }),
  });
}

/** The file is authoritative for named connections. Ambient credentials are only a legacy fallback. */
export function parseDatabaseDefinitions(content: string, runtimeEnv: Env = {}, args: string[] = []): DatabaseDefinitions {
  const fileEnv = parseFile(content);
  const names = new Set<string>();
  for (const key of Object.keys(fileEnv)) {
    if (!key.startsWith("POSTGRES_DB_")) continue;
    const field = DB_FIELDS.find((part) => key.endsWith(`_${part}`));
    const name = field ? key.slice("POSTGRES_DB_".length, -field.length - 1) : "";
    if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
      throw new Error(`Invalid database configuration key: ${key}`);
    }
    names.add(name);
  }

  const definitions: DatabaseDefinitions = new Map();
  if (names.size === 0) {
    const config = loadConfig({ ...runtimeEnv, ...fileEnv }, args);
    validateUrl(config.postgres.databaseUrl);
    definitions.set("default", { description: "Default PostgreSQL database", config });
    return definitions;
  }

  const sshProfiles = parseSshProfiles(fileEnv);

  for (const name of names) {
    const prefix = `POSTGRES_DB_${name}_`;
    const url = fileEnv[`${prefix}URL`];
    if (!url) throw new Error(`Missing ${prefix}URL`);
    const parsedUrl = validateUrl(url);
    const urlPort = parsedUrl.port ? Number(parsedUrl.port) : 5432;

    const sshProfile = readOptionalText(fileEnv, `${prefix}SSH`);
    const profileSettings = sshProfile !== undefined ? sshProfiles.get(sshProfile) : undefined;
    if (sshProfile !== undefined && !profileSettings) {
      throw new Error(`Unknown SSH profile "${sshProfile}" in ${prefix}SSH`);
    }
    const inlineSsh = readSshSettings(fileEnv, `${prefix}SSH_`);
    const ssh = resolveSshTunnelConfig(profileSettings, inlineSsh, urlPort, `${prefix}SSH_HOST`);

    const dbEnv: Env = {
      POSTGRES_URL: url,
      POSTGRES_ENABLE_WRITE: fileEnv[`${prefix}ENABLE_WRITE`],
      POSTGRES_ENABLE_MAINTENANCE: fileEnv[`${prefix}ENABLE_MAINTENANCE`],
      PG_MAX_CONNECTIONS: fileEnv[`${prefix}MAX_CONNECTIONS`] ?? fileEnv.PG_MAX_CONNECTIONS,
      PG_IDLE_TIMEOUT_MS: fileEnv[`${prefix}IDLE_TIMEOUT_MS`] ?? fileEnv.PG_IDLE_TIMEOUT_MS,
      PG_STATEMENT_TIMEOUT_MS: fileEnv[`${prefix}STATEMENT_TIMEOUT_MS`] ?? fileEnv.PG_STATEMENT_TIMEOUT_MS,
      TRANSACTION_TIMEOUT_MS: fileEnv[`${prefix}TRANSACTION_TIMEOUT_MS`] ?? fileEnv.TRANSACTION_TIMEOUT_MS,
      MONITOR_INTERVAL_MS: fileEnv[`${prefix}MONITOR_INTERVAL_MS`] ?? fileEnv.MONITOR_INTERVAL_MS,
      ENABLE_TRANSACTION_MONITOR: fileEnv[`${prefix}ENABLE_TRANSACTION_MONITOR`] ?? fileEnv.ENABLE_TRANSACTION_MONITOR,
      MAX_CONCURRENT_TRANSACTIONS: fileEnv[`${prefix}MAX_CONCURRENT_TRANSACTIONS`] ?? fileEnv.MAX_CONCURRENT_TRANSACTIONS,
      POSTGRES_MAX_ROWS: fileEnv[`${prefix}MAX_ROWS`] ?? fileEnv.POSTGRES_MAX_ROWS,
      npm_package_version: runtimeEnv.npm_package_version,
    };
    const description = fileEnv[`${prefix}DESCRIPTION`] ?? "";
    if (description.includes("\n") || description.includes("\r")) throw new Error(`Invalid ${prefix}DESCRIPTION`);
    const baseConfig = loadConfig(dbEnv, []);
    definitions.set(name, {
      description,
      ...(sshProfile !== undefined && { sshProfile }),
      config: ssh ? { ...baseConfig, ssh } : baseConfig,
    });
  }
  return definitions;
}

export function loadConfig(env: Env = process.env, args: string[] = process.argv.slice(2)): AppConfig {
  const databaseUrl = env.POSTGRES_URL ?? env.DATABASE_URL ?? args.find((arg) => !arg.startsWith("-"));
  if (!databaseUrl) {
    throw new Error("Missing POSTGRES_URL or DATABASE_URL. You can also pass the URL as first argument.");
  }
  const inlineSsh = readSshSettings(env, "POSTGRES_SSH_");
  const ssh = resolveSshTunnelConfig(undefined, inlineSsh, defaultPortFromUrl(databaseUrl), "POSTGRES_SSH_HOST");

  return {
    name: DEFAULTS.NAME,
    version: env.npm_package_version ?? DEFAULTS.VERSION,
    postgres: {
      databaseUrl,
      maxConnections: readPositiveInt(env, "PG_MAX_CONNECTIONS", DEFAULTS.PG_MAX_CONNECTIONS),
      idleTimeoutMs: readPositiveInt(env, "PG_IDLE_TIMEOUT_MS", DEFAULTS.PG_IDLE_TIMEOUT_MS),
      statementTimeoutMs: readPositiveInt(env, "PG_STATEMENT_TIMEOUT_MS", DEFAULTS.PG_STATEMENT_TIMEOUT_MS),
    },
    ...(ssh !== undefined && { ssh }),
    transactionTimeoutMs: readPositiveInt(env, "TRANSACTION_TIMEOUT_MS", DEFAULTS.TRANSACTION_TIMEOUT_MS),
    monitorIntervalMs: readPositiveInt(env, "MONITOR_INTERVAL_MS", DEFAULTS.MONITOR_INTERVAL_MS),
    enableTransactionMonitor: readBoolean(env.ENABLE_TRANSACTION_MONITOR, true),
    maxConcurrentTransactions: readPositiveInt(env, "MAX_CONCURRENT_TRANSACTIONS", DEFAULTS.MAX_CONCURRENT_TRANSACTIONS),
    maxReadRows: readPositiveInt(env, "POSTGRES_MAX_ROWS", DEFAULTS.MAX_READ_ROWS),
    sqlPolicy: {
      enableWrite: readBoolean(env.POSTGRES_ENABLE_WRITE, false),
      enableMaintenance: readBoolean(env.POSTGRES_ENABLE_MAINTENANCE, false),
    },
  };
}
