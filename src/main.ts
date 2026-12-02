import { FileAuditSink } from "./audit.js";
import { ConfigError, loadConfig, type GatewaySettings } from "./config.js";
import { createGateway } from "./gateway.js";
import { EncryptedFileLinkStore } from "./identity/linkstore.js";
import { LinkedAccountProvider } from "./identity/linked-account.js";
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
  if (id.kind === "token-exchange") {
    // The token exchange provider needs the person's inbound token, and the pipeline does not hand it over yet.
    // Refusing here is deliberate: starting without it would fail on every call.
    throw new ConfigError("SERVICENOW_IDENTITY=token-exchange is built and tested but not wired into the request path yet, because the inbound token is not passed to the provider. Use linked-account, or see the README.");
  }
  const provider = new LinkedAccountProvider({
    tokenEndpoint: id.tokenEndpoint, clientId: id.clientId, clientSecret: id.clientSecret, clientAuth: id.clientAuth,
    store: new EncryptedFileLinkStore(id.linkStoreFile, id.linkKey),
    ...(id.revocationEndpoint ? { revocationEndpoint: id.revocationEndpoint } : {}),
    ...(id.scope ? { scope: id.scope } : {}),
  });
  const client = new RestServiceNowClient({ baseUrl: sn.instanceUrl, timeoutMs: sn.timeoutMs, writeTimeoutMs: sn.writeTimeoutMs, ...(sn.historyTable ? { historyTable: sn.historyTable } : {}) });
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
