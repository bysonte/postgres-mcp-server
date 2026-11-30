#!/usr/bin/env node
import { fileURLToPath } from "node:url";

try {
  process.env.POSTGRES_ENV_PATH ??= fileURLToPath(new URL("../.env", import.meta.url));
  const rawArgs = process.argv.slice(2);
  const args = rawArgs.map((arg) => (arg === "--check" ? "--check-ssh" : arg));
  const { run } = await import("../dist/runtime.js");
  await run(args);
} catch (error) {
  const detail = error instanceof Error ? ` ${error.message}` : "";
  process.stderr.write(`Postgres MCP launcher failed.${detail}\n`);
  process.exitCode = 1;
}
