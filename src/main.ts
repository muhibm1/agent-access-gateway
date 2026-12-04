import { FileAuditSink } from "./audit.js";
import { buildServiceNow } from "./backend.js";
import { ConfigError, loadConfig, type GatewaySettings } from "./config.js";
import { createGateway } from "./gateway.js";
import { remoteKeys } from "./passcheck.js";
import type { DownstreamIdentity, ServiceNowClient } from "./servicenow/client.js";

/** Starts the gateway from environment settings and mounted secret files. */
async function main(): Promise<void> {
  let settings: GatewaySettings;
  let servicenow: ServiceNowClient & DownstreamIdentity;
  try {
    settings = loadConfig();
    servicenow = buildServiceNow(settings);
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`${e.message}\nSee the README.\n`);
      process.exit(2);
    }
    throw e;
  }
  const gateway = createGateway({
    issuer: settings.issuer,
    resource: settings.resource,
    keys: remoteKeys(settings.jwksUrl),
    allowedAgentApps: settings.allowedApps,
    auditKey: settings.auditKey,
    auditSink: new FileAuditSink(settings.auditFile),
    servicenow,
    ...(settings.publicUrl ? { publicBaseUrl: settings.publicUrl } : {}),
  });
  const { url } = await gateway.start(settings.port, settings.host);
  process.stderr.write(`Gateway listening on ${url}/mcp (${settings.servicenow.mode === "mock" ? "mock ServiceNow, invented data" : "ServiceNow over the Table API"})\n`);
}

await main();
