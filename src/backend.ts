import type { GatewaySettings } from "./config.js";
import { EncryptedFileLinkStore } from "./identity/linkstore.js";
import { LinkedAccountProvider } from "./identity/linked-account.js";
import { TokenExchangeProvider } from "./identity/token-exchange.js";
import { composeServiceNow, ProviderIdentity } from "./identity/types.js";
import type { DownstreamIdentity, ServiceNowClient } from "./servicenow/client.js";
import { MockServiceNow } from "./servicenow/mock/instance.js";
import { RestServiceNowClient } from "./servicenow/rest.js";

/** Builds the ServiceNow backend the settings ask for: the mock, or the REST client with the chosen identity source. */
export function buildServiceNow(s: GatewaySettings): ServiceNowClient & DownstreamIdentity {
  const sn = s.servicenow;
  if (sn.mode === "mock") return new MockServiceNow();
  const id = sn.identity;
  const client = new RestServiceNowClient({ baseUrl: sn.instanceUrl, timeoutMs: sn.timeoutMs, writeTimeoutMs: sn.writeTimeoutMs, ...(sn.historyTable ? { historyTable: sn.historyTable } : {}), ...(sn.writeCheckPath ? { writeCheckPath: sn.writeCheckPath } : {}) });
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
