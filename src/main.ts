import { FileAuditSink } from "./audit.js";
import { loadAuditKey } from "./auditkey.js";
import { createGateway } from "./gateway.js";
import { remoteKeys } from "./passcheck.js";
import { MockServiceNow } from "./servicenow/mock/instance.js";

/** Reads a required environment variable or exits with a plain message. */
function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    process.stderr.write(`Missing environment variable ${name}. See the README.\n`);
    process.exit(2);
  }
  return v;
}

/** Starts the gateway against the mock ServiceNow, configured from environment variables. */
async function main(): Promise<void> {
  const gateway = createGateway({
    issuer: need("GATEWAY_ISSUER"),
    resource: need("GATEWAY_RESOURCE"),
    keys: remoteKeys(need("GATEWAY_JWKS_URL")),
    allowedAgentApps: need("GATEWAY_ALLOWED_APPS").split(",").map((s) => s.trim()).filter(Boolean),
    auditKey: loadAuditKey(),
    auditSink: new FileAuditSink(process.env.GATEWAY_AUDIT_FILE ?? "audit/audit.jsonl"),
    servicenow: new MockServiceNow(),
    ...(process.env.GATEWAY_PUBLIC_URL ? { publicBaseUrl: process.env.GATEWAY_PUBLIC_URL } : {}),
  });
  const { url } = await gateway.start(Number(process.env.PORT ?? 8787), process.env.HOST ?? "127.0.0.1");
  process.stderr.write(`Gateway listening on ${url}/mcp (mock ServiceNow, invented data)\n`);
}

await main();
