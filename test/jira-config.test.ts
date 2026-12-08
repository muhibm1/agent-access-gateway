import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildServiceNow } from "../src/backend.js";
import { loadConfig } from "../src/config.js";
import { RoutedBackend } from "../src/jira/router.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const TOKEN = "jira-api-token-do-not-print";

/** Writes the audit key and a Jira accounts file with the given mode, and returns settings that use them. */
function env(accountsMode: number, accounts: unknown, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "aag-jira-cfg-"));
  dirs.push(dir);
  writeFileSync(join(dir, "audit.key"), randomBytes(32).toString("hex"));
  chmodSync(join(dir, "audit.key"), 0o600);
  writeFileSync(join(dir, "jira.json"), JSON.stringify(accounts));
  chmodSync(join(dir, "jira.json"), accountsMode);
  return {
    GATEWAY_ISSUER: "https://login.example.test/", GATEWAY_RESOURCE: "https://gateway.example.test/mcp", GATEWAY_JWKS_URL: "https://login.example.test/jwks",
    GATEWAY_ALLOWED_APPS: "agent-helpdesk", GATEWAY_AUDIT_KEY_FILE: join(dir, "audit.key"),
    JIRA_MODE: "rest", JIRA_SITE_URL: "https://example.atlassian.net", JIRA_ACCOUNTS_FILE: join(dir, "jira.json"), ...extra,
  };
}

describe("Jira settings", () => {
  it("are off by default, and with JIRA_MODE=rest put Jira beside ServiceNow", () => {
    const off = loadConfig({ ...env(0o600, {}), JIRA_MODE: undefined });
    expect(buildServiceNow(off)).not.toBeInstanceOf(RoutedBackend);
    const on = loadConfig(env(0o600, { "alice.okafor": { email: "alice@example.test", apiToken: TOKEN } }));
    expect(on.jira).toMatchObject({ mode: "rest", siteUrl: "https://example.atlassian.net" });
    expect(buildServiceNow(on)).toBeInstanceOf(RoutedBackend);
  });

  it("refuse an accounts file other users can read, a bad shape, or a site that is not https, without printing the token", () => {
    const cases: Array<[number, unknown, Record<string, string>]> = [
      [0o604, { "alice.okafor": { email: "alice@example.test", apiToken: TOKEN } }, {}],
      [0o600, { "alice.okafor": { apiToken: TOKEN } }, {}],
      [0o600, { "alice.okafor": { email: "alice@example.test", apiToken: TOKEN } }, { JIRA_SITE_URL: "http://example.atlassian.net" }],
    ];
    for (const [mode, accounts, extra] of cases) {
      let message = "";
      try { loadConfig(env(mode, accounts, extra)); } catch (e) { message = (e as Error).message; }
      expect(message).toContain("cannot start");
      expect(message).not.toContain(TOKEN);
    }
  });
});
