import { createLocalJWKSet, type JSONWebKeySet } from "jose";
import { parseAuditKey } from "../../src/auditkey.js";
import type { ApproverSettings } from "../../src/approver/config.js";
import type { GatewaySettings } from "../../src/config.js";
import { composeServiceNow, makeCredential } from "../../src/identity/types.js";
import { runApprover, runMcp } from "../../src/run.js";
import { RestServiceNowClient } from "../../src/servicenow/rest.js";
import { DEFAULT_RETENTION } from "../../src/store/retention.js";

/**
 * A test-only entry point that starts one gateway process, the MCP endpoint ("mcp") or the approval page ("approver"),
 * through the same runMcp and runApprover the real entry points use. Settings that the real loader insists be https
 * (the test fakes speak plain http on localhost) come from AAG_PROC_* variables instead. Prints one JSON line with the
 * listening address once ready, and stops on SIGTERM.
 */
async function main(): Promise<void> {
  const role = process.argv[2];
  const env = (name: string): string => {
    const v = process.env[name];
    if (!v) throw new Error(`${name} is required`);
    return v;
  };
  const snTokens = JSON.parse(env("AAG_PROC_SN_TOKENS")) as Record<string, string>;
  // ServiceNow is the HTTP fake in the test process, shared by every process; each person has a token it issued.
  const servicenow = composeServiceNow(new RestServiceNowClient({ baseUrl: env("AAG_PROC_SN_URL"), allowInsecureHttp: true, historyTable: "sys_audit" }), {
    async forSubject(subject) {
      const t = snTokens[subject];
      if (!t) throw new Error("unknown person");
      return makeCredential(subject, t, null);
    },
  });
  const settings: GatewaySettings = {
    issuer: env("AAG_PROC_ISSUER"), resource: env("AAG_PROC_RESOURCE"), jwksUrl: "https://unused.invalid/jwks",
    allowedApps: env("AAG_PROC_APPS").split(","), port: 0, host: "127.0.0.1",
    auditFile: env("AAG_PROC_AUDIT_FILE"), auditKey: parseAuditKey(env("GATEWAY_AUDIT_KEY")),
    servicenow: { mode: "mock" }, database: { url: env("AAG_PROC_DB_URL"), connectTimeoutMs: 5000, statementTimeoutMs: 10000 },
    auditExport: "file", retention: { ...DEFAULT_RETENTION, intervalSeconds: 3600 },
  };
  const keys = createLocalJWKSet(JSON.parse(env("AAG_PROC_JWKS")) as JSONWebKeySet);
  let started: { url: string; stop(): Promise<void> };
  if (role === "mcp") {
    started = await runMcp(settings, { keys, servicenow });
  } else if (role === "approver") {
    const oidc = JSON.parse(env("AAG_PROC_OIDC")) as { issuer: string; authorizationEndpoint: string; tokenEndpoint: string; userinfoEndpoint: string; jwks: JSONWebKeySet; clientId: string; clientSecret: string };
    const port = Number(env("AAG_PROC_PAGE_PORT"));
    const approver: ApproverSettings = {
      issuer: oidc.issuer, clientId: oidc.clientId, clientSecret: oidc.clientSecret,
      authorizationEndpoint: oidc.authorizationEndpoint, tokenEndpoint: oidc.tokenEndpoint, userinfoEndpoint: oidc.userinfoEndpoint,
      jwksUrl: "https://unused.invalid/jwks", publicUrl: `http://127.0.0.1:${port}`, scope: "openid", port, host: "127.0.0.1",
      reauthSeconds: 600, idleSeconds: 900, absoluteSeconds: 28_800, groupsRecheckSeconds: 60,
    };
    started = await runApprover(settings, approver, { keys, servicenow, oidcKeys: createLocalJWKSet(oidc.jwks), secureCookies: false });
  } else {
    throw new Error("role must be mcp or approver");
  }
  process.on("SIGTERM", () => { void started.stop().finally(() => process.exit(0)); });
  process.stdout.write(`${JSON.stringify({ ready: true, url: started.url })}\n`);
}

await main();
