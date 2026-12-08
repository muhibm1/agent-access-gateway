import { z } from "zod";
import { ConfigError, readSecretFile } from "../secretfile.js";
import { type ActingIdentity, type DownstreamIdentity, ServiceNowError } from "../servicenow/client.js";
import { type JiraCredential, makeJiraCredential } from "./rest.js";

/**
 * Each person's own Jira login: their Atlassian account email and an API token they made for this purpose. Jira Cloud
 * has no token exchange for API calls, so each person links their account once, the same way the linked-account
 * ServiceNow option works. No shared or admin account is ever used: a person with no entry cannot reach Jira at all.
 */
export interface JiraAccounts {
  /** Returns the person's credential, or undefined when they have not linked an account. */
  credentialFor(subject: string): JiraCredential | undefined;
}

const AccountsFile = z.record(
  z.string().min(1).max(200),
  z.object({ email: z.string().email().max(320), apiToken: z.string().min(10).max(1000) }).strict(),
);

/** Keeps the linked accounts in memory. Used by tests and by the file loader below. */
export class StaticJiraAccounts implements JiraAccounts {
  private readonly byPerson = new Map<string, JiraCredential>();

  /** Takes subject → { email, apiToken } and hides every token from JSON and enumeration at once. */
  constructor(accounts: Record<string, { email: string; apiToken: string }>) {
    for (const [subject, a] of Object.entries(accounts)) this.byPerson.set(subject, makeJiraCredential(subject, a.email, a.apiToken));
  }

  /** Returns the person's credential, or undefined. */
  credentialFor(subject: string): JiraCredential | undefined {
    return this.byPerson.get(subject);
  }
}

/**
 * Reads the linked accounts from a secret JSON file (mode without world access, like every other secret here).
 * The error names the setting and never the content.
 */
export function loadJiraAccounts(path: string, setting = "JIRA_ACCOUNTS_FILE"): JiraAccounts {
  const text = readSecretFile(path, setting);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new ConfigError(`${setting}: the file is not JSON.`); }
  const r = AccountsFile.safeParse(parsed);
  if (!r.success) throw new ConfigError(`${setting}: the file must map each person to { "email", "apiToken" }.`);
  return new StaticJiraAccounts(r.data);
}

/** The Jira side of DownstreamIdentity: the person's own linked account, or a 401 when they have none. */
export class JiraIdentity implements DownstreamIdentity {
  constructor(private readonly accounts: JiraAccounts) {}

  /** Returns the person's Jira credential or throws a 401 with a fixed message. */
  async forSubject(subject: string): Promise<ActingIdentity> {
    const c = this.accounts.credentialFor(subject);
    if (!c) throw new ServiceNowError(401, "This person has not linked a Jira account");
    return c;
  }
}
