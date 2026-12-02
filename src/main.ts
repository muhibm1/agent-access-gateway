import { FileAuditSink } from "./audit.js";
import { ConfigError, loadConfig, type GatewaySettings } from "./config.js";
import { createGateway } from "./gateway.js";
import { EncryptedFileLinkStore } from "./identity/linkstore.js";
import { LinkedAccountProvider } from "./identity/linked-account.js";
import { TokenExchangeProvider } from "./identity/token-exchange.js";
import { composeServiceNow, ProviderIdentity } from "./identity/types.js";
import { remoteKeys } from "./passcheck.js";
import type { DownstreamIdentity, ServiceNowClient } from "./servicenow/client.js";
import { MockServiceNow } from "./servicenow/mock/instance.js";
import { RestServiceNowClient } from "./servicenow/rest.js";

/** Builds the ServiceNow backend the settings ask for: the mock, or the REST client with the chosen identity source. */
function buildServiceNow(s: GatewaySettings): ServiceNowClient & DownstreamIdentity {
  const sn = s.servicenow;
  if (sn.mode === "mock") return new MockServiceNow();
  const id = sn.identity;
  const client = new RestServiceNowClient({ baseUrl: sn.instanceUrl, timeoutMs: sn.timeoutMs, writeTimeoutMs: sn.writeTimeoutMs, ...(sn.historyTable ? { historyTable: sn.historyTable } : {}) });
  if (id.kind === "token-exchange") {
    // The inbound token reaches the provider only through the request's opaque context (see src/identity/inbound.ts).
    const exchange = new TokenExchangeProvider({
      tokenEndpoint: id.tokenEndpoint, clientId: id.clientId, clientSecret: id.clientSecret, clientAuth: id.clientAuth, audience: id.audience,
      ...(id.scope ? { scope: id.scope } : {}),
    });
    return composeServiceNow(client, new ProviderIdentity(exchange));
  }
  const provider = new LinkedAccountProvider({
    tokenEndpoint: id.tokenEndpoint, clientId: id.clientId, clientSecret: id.clientSecret, clientAuth: id.clientAuth,
    store: new EncryptedFileLinkStore(id.linkStoreFile, id.linkKey),
    ...(id.revocationEndpoint ? { revocationEndpoint: id.revocationEndpoint } : {}),
    ...(id.scope ? { scope: id.scope } : {}),
  });
  return composeServiceNow(client, new ProviderIdentity(provider));
}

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
