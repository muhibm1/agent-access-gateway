import type { GatewaySettings } from "./config.js";
import { JiraIdentity, loadJiraAccounts } from "./jira/identity.js";
import { RestJiraClient } from "./jira/rest.js";
import { RoutedBackend } from "./jira/router.js";
import { EncryptedFileLinkStore } from "./identity/linkstore.js";
import { LinkedAccountProvider } from "./identity/linked-account.js";
import { TokenExchangeProvider } from "./identity/token-exchange.js";
import { composeServiceNow, ProviderIdentity } from "./identity/types.js";
import type { DownstreamIdentity, ServiceNowClient } from "./servicenow/client.js";
import { MockServiceNow } from "./servicenow/mock/instance.js";
import { RestServiceNowClient } from "./servicenow/rest.js";

/**
 * Builds the backend the settings ask for: ServiceNow (the mock, or the REST client with the chosen identity source),
 * and, when Jira is turned on, Jira beside it on the `jira_issue` table, each person acting with their own account.
 */
export function buildServiceNow(s: GatewaySettings): ServiceNowClient & DownstreamIdentity {
  const servicenow = buildServiceNowOnly(s);
  const j = s.jira;
  if (j?.mode !== "rest") return servicenow;
  return new RoutedBackend(servicenow, new RestJiraClient({ baseUrl: j.siteUrl, timeoutMs: j.timeoutMs, writeTimeoutMs: j.writeTimeoutMs }), new JiraIdentity(loadJiraAccounts(j.accountsFile)));
}

/** Builds the ServiceNow side alone. */
function buildServiceNowOnly(s: GatewaySettings): ServiceNowClient & DownstreamIdentity {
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
