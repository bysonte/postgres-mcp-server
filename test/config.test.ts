import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, parseDatabaseDefinitions } from "../src/lib/config.js";

describe("config", () => {
  it("carga URL desde env y defaults seguros", () => {
    const config = loadConfig({ POSTGRES_URL: "postgresql://u:p@localhost/db" }, []);
    expect(config.name).toBe("postgres-mcp-server");
    expect(config.sqlPolicy).toEqual({ enableWrite: false, enableMaintenance: false });
    expect(config.postgres.statementTimeoutMs).toBe(30000);
    expect(config.ssh).toBeUndefined();
  });

  it("permite flags explícitos y SSH en modo legado de una sola base", () => {
    const config = loadConfig({
      DATABASE_URL: "postgresql://u:p@127.0.0.1:5433/db",
      POSTGRES_ENABLE_WRITE: "true",
      POSTGRES_ENABLE_MAINTENANCE: "true",
      PG_MAX_CONNECTIONS: "2",
      POSTGRES_SSH_HOST: "pamela",
      POSTGRES_SSH_IDENTITY_FILE: "~/.ssh/bysonte",
    }, ["--check-ssh"]);
    expect(config.sqlPolicy.enableWrite).toBe(true);
    expect(config.sqlPolicy.enableMaintenance).toBe(true);
    expect(config.postgres.maxConnections).toBe(2);
    expect(config.ssh).toEqual({
      host: "pamela",
      sshPort: 22,
      remoteHost: "127.0.0.1",
      remotePort: 5433,
      identityFile: join(homedir(), ".ssh", "bysonte"),
    });
  });

  it("falla si falta URL sin revelar secretos", () => {
    expect(() => loadConfig({}, [])).toThrow("Missing POSTGRES_URL");
  });

  it("valida enteros positivos", () => {
    expect(() => loadConfig({ POSTGRES_URL: "postgresql://u:p@h/db", PG_MAX_CONNECTIONS: "0" }, [])).toThrow("PG_MAX_CONNECTIONS");
    expect(() => loadConfig({ POSTGRES_URL: "postgresql://u:p@h/db", PG_MAX_CONNECTIONS: "2oops" }, [])).toThrow("PG_MAX_CONNECTIONS");
  });

  it("carga varias DB con permisos y límites propios sin heredar secretos del entorno", () => {
    const definitions = parseDatabaseDefinitions(`POSTGRES_DB_DEV_URL=postgresql://dev:password@localhost/dev
POSTGRES_DB_DEV_DESCRIPTION=Development
POSTGRES_DB_DEV_ENABLE_WRITE=true
POSTGRES_DB_DEV_MAX_CONNECTIONS=3
POSTGRES_DB_PROD_URL=postgresql://prod:password@localhost/prod
POSTGRES_DB_PROD_ENABLE_MAINTENANCE=false`, { POSTGRES_URL: "postgresql://secret@elsewhere/legacy", POSTGRES_ENABLE_WRITE: "true" });
    expect([...definitions.keys()]).toEqual(["DEV", "PROD"]);
    expect(definitions.get("DEV")?.config.postgres.maxConnections).toBe(3);
    expect(definitions.get("DEV")?.config.sqlPolicy.enableWrite).toBe(true);
    expect(definitions.get("PROD")?.config.sqlPolicy).toEqual({ enableWrite: false, enableMaintenance: false });
  });

  it("resuelve perfiles SSH compartidos, overrides por base y configuración SSH inline", () => {
    const definitions = parseDatabaseDefinitions(`
POSTGRES_SSH_SE7EN_HOST=72.60.61.147
POSTGRES_SSH_SE7EN_USER=root
POSTGRES_SSH_SE7EN_REMOTE_PORT=5432

POSTGRES_DB_HOMERO_URL=postgresql://u:p@127.0.0.1:5432/homero
POSTGRES_DB_HOMERO_SSH=SE7EN

POSTGRES_DB_CARTEDOR_URL=postgresql://u:p@127.0.0.1:15432/cartedor
POSTGRES_DB_CARTEDOR_SSH=SE7EN

POSTGRES_DB_CUSTOM_URL=postgresql://u:p@127.0.0.1:5432/custom
POSTGRES_DB_CUSTOM_SSH=SE7EN
POSTGRES_DB_CUSTOM_SSH_REMOTE_HOST=10.9.10.10
POSTGRES_DB_CUSTOM_SSH_REMOTE_PORT=5433
POSTGRES_DB_CUSTOM_SSH_LOCAL_PORT=25432

POSTGRES_DB_INLINE_URL=postgresql://u:p@82.112.245.45/tempe
POSTGRES_DB_INLINE_SSH_HOST=pamela_alias
POSTGRES_DB_INLINE_SSH_PORT=2222
`);
    expect(definitions.get("HOMERO")?.sshProfile).toBe("SE7EN");
    expect(definitions.get("HOMERO")?.config.ssh).toEqual({
      host: "72.60.61.147",
      user: "root",
      sshPort: 22,
      remoteHost: "127.0.0.1",
      remotePort: 5432,
    });
    expect(definitions.get("CARTEDOR")?.config.ssh).toEqual(definitions.get("HOMERO")?.config.ssh);
    expect(definitions.get("CUSTOM")?.config.ssh).toEqual({
      host: "72.60.61.147",
      user: "root",
      sshPort: 22,
      localPort: 25432,
      remoteHost: "10.9.10.10",
      remotePort: 5433,
    });
    expect(definitions.get("INLINE")?.config.ssh).toEqual({
      host: "pamela_alias",
      sshPort: 2222,
      remoteHost: "127.0.0.1",
      remotePort: 5432,
    });
  });

  it("rechaza configuración incompleta, IDs inválidos, URLs, perfiles SSH inexistentes y puertos malformados", () => {
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_ENABLE_WRITE=true")).toThrow("POSTGRES_DB_DEV_URL");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_lower_URL=postgresql://u:p@h/db")).toThrow("Invalid database");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_SECRETS=oops")).toThrow("Invalid database");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_URL=https://bad/db")).toThrow("Invalid PostgreSQL URL");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_URL=postgresql://u:p@h/db\nPOSTGRES_DB_DEV_ENABLE_WRITE=yes")).toThrow("Boolean configuration");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_URL=postgresql://u:p@h/db\nthis is not env")).toThrow(".env syntax");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_URL=postgresql://u:p@h/db\nPOSTGRES_DB_DEV_URL=postgresql://u:p@h/other")).toThrow("Duplicate");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_URL=postgresql://u:p@h/db\nPOSTGRES_DB_DEV_DESCRIPTION=\"unterminated")).toThrow("quoted value");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_URL=postgresql://u:p@h/db\nPOSTGRES_DB_DEV_SSH=MISSING")).toThrow("Unknown SSH profile");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_URL=postgresql://u:p@h/db\nPOSTGRES_DB_DEV_SSH_USER=root")).toThrow("POSTGRES_DB_DEV_SSH_HOST");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_URL=postgresql://u:p@h/db\nPOSTGRES_SSH_SE7EN_USER=root")).toThrow("POSTGRES_SSH_SE7EN_HOST");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_URL=postgresql://u:p@h/db\nPOSTGRES_SSH_lower_HOST=vps")).toThrow("Invalid SSH configuration key");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_URL=postgresql://u:p@h/db\nPOSTGRES_DB_DEV_SSH_HOST=vps\nPOSTGRES_DB_DEV_SSH_PORT=70000")).toThrow("TCP port");
    expect(() => parseDatabaseDefinitions("POSTGRES_DB_DEV_URL=postgresql://u:p@h/db\nPOSTGRES_DB_DEV_SSH_HOST=-oProxyCommand=bad")).toThrow("Invalid SSH tunnel");
  });
});
