import { FileAuditSink } from "../audit.js";
import { buildServiceNow } from "../backend.js";
import { ConfigError, loadConfig } from "../config.js";
import { createGateway } from "../gateway.js";
import { remoteKeys } from "../passcheck.js";
import { type ApproverSettings, loadApproverConfig } from "./config.js";
import { createApprover } from "./server.js";

/**
 * Starts the approval page on its own port, next to the MCP endpoint on its port. The two are separate listeners with
 * separate sign-in (the page takes only its own session cookie, the MCP endpoint only bearer tokens), so each can be
 * bound and network-restricted on its own. They share one process for now: proposals live in memory and the audit
 * chain has a single writer, so a separate approval process would see no proposals until a shared store exists.
 */
async function main(): Promise<void> {
  let approver: ApproverSettings;
  let settings;
  let servicenow;
  try {
    settings = loadConfig();
    approver = loadApproverConfig();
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
  const page = createApprover(gateway, {
    oidc: {
      issuer: approver.issuer, clientId: approver.clientId, clientSecret: approver.clientSecret,
      authorizationEndpoint: approver.authorizationEndpoint, tokenEndpoint: approver.tokenEndpoint,
      keys: remoteKeys(approver.jwksUrl), scope: approver.scope,
    },
    publicUrl: approver.publicUrl,
    secureCookies: true,
    reauthSeconds: approver.reauthSeconds,
    idleSeconds: approver.idleSeconds,
    absoluteSeconds: approver.absoluteSeconds,
  });
  const mcp = await gateway.start(settings.port, settings.host);
  const ui = await page.listen(approver.port, approver.host);
  process.stderr.write(`Gateway listening on ${mcp.url}/mcp; approval page listening on ${ui.url} (public address ${approver.publicUrl})\n`);
}

await main();
