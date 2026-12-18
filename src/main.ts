#!/usr/bin/env node
import { ConfigError, type GatewaySettings, loadConfig } from "./config.js";
import { runMcp } from "./run.js";

/** Starts the MCP endpoint (and nothing else) from environment settings and mounted secret files. */
async function main(): Promise<void> {
  let settings: GatewaySettings;
  try {
    settings = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`${e.message}\nSee the README.\n`);
      process.exit(2);
    }
    throw e;
  }
  const { url } = await runMcp(settings);
  process.stderr.write(`Gateway listening on ${url}/mcp (${settings.servicenow.mode === "mock" ? "mock ServiceNow, invented data" : "ServiceNow over the Table API"}; ${settings.database ? "shared state in Postgres" : "state in this process's memory"})\n`);
}

await main();
