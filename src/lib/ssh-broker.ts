import { readFile } from "node:fs/promises";
import { parseTunnelConfig } from "./ssh-launcher.js";
import { BROKER_BUSY_EXIT_CODE, BROKER_CONFIG_ENV, serveSharedTunnel } from "./shared-tunnel.js";

async function loadBrokerConfig(): Promise<unknown> {
  const inline = process.env[BROKER_CONFIG_ENV];
  if (inline) return JSON.parse(inline);
  const configPath = process.argv[2];
  if (!configPath) throw new Error("Missing SSH tunnel broker configuration");
  return JSON.parse(await readFile(configPath, "utf8"));
}

try {
  const config = parseTunnelConfig(await loadBrokerConfig());
  await serveSharedTunnel(config);
} catch (error) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  process.exitCode = code === "EADDRINUSE" ? BROKER_BUSY_EXIT_CODE : 1;
}
