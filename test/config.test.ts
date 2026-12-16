import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A folder of secret files, each written with the given mode. */
function secrets(files: Record<string, [string, number]>): { path: (name: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), "aag-cfg-"));
  dirs.push(dir);
  for (const [name, [content, mode]] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
    chmodSync(join(dir, name), mode);
  }
  return { path: (name) => join(dir, name) };
}

const AUDIT = randomBytes(32).toString("hex");
const CLIENT_SECRET = "idp-client-secret-do-not-print";
const LINK = randomBytes(32).toString("base64");

/** A complete set of settings for the mock backend, plus any overrides. */
function mockEnv(s: ReturnType<typeof secrets>, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    GATEWAY_ISSUER: "https://login.example.test/", GATEWAY_RESOURCE: "https://gateway.example.test/mcp", GATEWAY_JWKS_URL: "https://login.example.test/jwks",
    GATEWAY_ALLOWED_APPS: "agent-helpdesk, agent-readonly", GATEWAY_AUDIT_KEY_FILE: s.path("audit.key"), ...extra,
  };
}

/** A complete set of settings for the REST backend with the given identity source. */
function restEnv(s: ReturnType<typeof secrets>, kind: "token-exchange" | "linked-account", extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return mockEnv(s, {
    SERVICENOW_MODE: "rest", SERVICENOW_INSTANCE_URL: "https://example.service-now.com", SERVICENOW_IDENTITY: kind,
    IDP_TOKEN_ENDPOINT: "https://login.example.test/token", IDP_CLIENT_ID: "agent-access-gateway", IDP_CLIENT_SECRET_FILE: s.path("idp.secret"),
    ...(kind === "token-exchange" ? { SERVICENOW_AUDIENCE: "https://example.service-now.com/" } : { LINK_KEY_FILE: s.path("link.key"), LINK_STORE_FILE: "/var/lib/gateway/links.json", IDP_REVOCATION_ENDPOINT: "https://login.example.test/revoke" }),
    ...extra,
  });
}

const GOOD: Record<string, [string, number]> = { "audit.key": [`${AUDIT}\n`, 0o600], "idp.secret": [`${CLIENT_SECRET}\n`, 0o640], "link.key": [LINK, 0o400] };

/** Runs the loader and returns the error it throws, or fails. */
function refusal(env: NodeJS.ProcessEnv): ConfigError {
  try { loadConfig(env); } catch (e) { expect(e).toBeInstanceOf(ConfigError); return e as ConfigError; }
  throw new Error("expected the loader to refuse");
}

describe("configuration loader", () => {
  it("reads plain settings from the environment and the audit key from a file, with defaults for the rest", () => {
    const s = secrets(GOOD);
    const c = loadConfig(mockEnv(s));
    expect(c).toMatchObject({
      issuer: "https://login.example.test/", resource: "https://gateway.example.test/mcp", jwksUrl: "https://login.example.test/jwks",
      allowedApps: ["agent-helpdesk", "agent-readonly"], port: 8787, host: "127.0.0.1", auditFile: "audit/audit.jsonl", servicenow: { mode: "mock" },
    });
    expect(c.auditKey.toString("hex")).toBe(AUDIT);
    expect(loadConfig(mockEnv(s, { PORT: "9000", HOST: "0.0.0.0", GATEWAY_AUDIT_FILE: "/var/log/a.jsonl", GATEWAY_PUBLIC_URL: "https://gw.example.test" }))).toMatchObject({ port: 9000, host: "0.0.0.0", auditFile: "/var/log/a.jsonl", publicUrl: "https://gw.example.test" });
  });

  it("turns on the memory deletion feed only with memory on, the REST client and a private credential file", () => {
    const s = secrets({ ...GOOD, "feed.auth": ["Bearer deletion-reader-token-do-not-print\n", 0o600], "open.auth": ["Bearer x", 0o644] });
    const feed = { GATEWAY_MEMORY: "on", GATEWAY_MEMORY_DELETION_FEED_AUTH_FILE: s.path("feed.auth") };
    expect(loadConfig(restEnv(s, "token-exchange", { ...feed, GATEWAY_MEMORY_DELETION_SWEEP_SECONDS: "120" })).memoryDeletionFeed).toEqual({ authFile: s.path("feed.auth"), intervalSeconds: 120 });
    expect(loadConfig(restEnv(s, "token-exchange", { GATEWAY_MEMORY: "on" })).memoryDeletionFeed).toBeUndefined();
    expect(refusal(restEnv(s, "token-exchange", { GATEWAY_MEMORY_DELETION_FEED_AUTH_FILE: s.path("feed.auth") })).message).toContain("needs GATEWAY_MEMORY=on");
    expect(refusal(mockEnv(s, feed)).message).toContain("needs SERVICENOW_MODE=rest");
    const open = refusal(restEnv(s, "token-exchange", { GATEWAY_MEMORY: "on", GATEWAY_MEMORY_DELETION_FEED_AUTH_FILE: s.path("open.auth") }));
    expect(open.message).toContain("accessible to other users");
    expect(open.message).not.toContain("deletion-reader-token");
  });

  it("turns on preloaded knowledge only when asked, with its limits", () => {
    const s = secrets(GOOD);
    expect(loadConfig(mockEnv(s)).knowledge).toBeUndefined();
    expect(loadConfig(mockEnv(s, { GATEWAY_KNOWLEDGE_PRELOAD: "on" })).knowledge).toEqual({ maxTokens: 30_000, stableSeconds: 3600, refreshSeconds: 900 });
    expect(loadConfig(mockEnv(s, { GATEWAY_KNOWLEDGE_PRELOAD: "on", GATEWAY_KNOWLEDGE_PRELOAD_MAX_TOKENS: "8000", GATEWAY_KNOWLEDGE_PRELOAD_STABLE_SECONDS: "0" })).knowledge).toMatchObject({ maxTokens: 8000, stableSeconds: 0 });
    expect(refusal(mockEnv(s, { GATEWAY_KNOWLEDGE_PRELOAD: "yes" })).message).toContain("GATEWAY_KNOWLEDGE_PRELOAD must be on or off");
  });

  it("reports every missing setting at once", () => {
    const e = refusal({});
    for (const name of ["GATEWAY_ISSUER", "GATEWAY_RESOURCE", "GATEWAY_JWKS_URL", "GATEWAY_ALLOWED_APPS", "GATEWAY_AUDIT_KEY_FILE"]) expect(e.message).toContain(name);
  });

  it("refuses to start when a secret file is missing, empty or too short, naming the setting and never the content", () => {
    const tooShort = randomBytes(8).toString("hex");
    const s = secrets({ ...GOOD, "empty.key": ["\n", 0o600], "short.key": [tooShort, 0o600] });
    expect(refusal(mockEnv(s, { GATEWAY_AUDIT_KEY_FILE: join("/nonexistent", "audit.key") })).message).toMatch(/GATEWAY_AUDIT_KEY_FILE.*does not exist/);
    expect(refusal(mockEnv(s, { GATEWAY_AUDIT_KEY_FILE: s.path("empty.key") })).message).toMatch(/empty/);
    const short = refusal(mockEnv(s, { GATEWAY_AUDIT_KEY_FILE: s.path("short.key") }));
    expect(short.message).toMatch(/at least 32 bytes/);
    expect(short.message).not.toContain(tooShort);
    const unset = refusal(mockEnv(s, { GATEWAY_AUDIT_KEY_FILE: undefined }));
    expect(unset.message).toMatch(/GATEWAY_AUDIT_KEY_FILE is required/);
  });

  it("refuses to start when a secret file can be accessed by other users, whatever else is right", () => {
    for (const mode of [0o644, 0o604, 0o602, 0o601, 0o666, 0o777]) {
      const s = secrets({ "audit.key": [AUDIT, mode] });
      const e = refusal(mockEnv(s));
      expect(e.message, mode.toString(8)).toMatch(/GATEWAY_AUDIT_KEY_FILE: the secret file .* is accessible to other users/);
      expect(e.message).not.toContain(AUDIT);
    }
    for (const mode of [0o600, 0o400, 0o640, 0o440]) expect(() => loadConfig(mockEnv(secrets({ "audit.key": [AUDIT, mode] }))), mode.toString(8)).not.toThrow();
    const s = secrets(GOOD);
    chmodSync(s.path("idp.secret"), 0o644);
    expect(refusal(restEnv(s, "token-exchange")).message).toMatch(/IDP_CLIENT_SECRET_FILE: the secret file .* is accessible to other users/);
    const t = secrets(GOOD);
    chmodSync(t.path("link.key"), 0o604);
    expect(refusal(restEnv(t, "linked-account")).message).toMatch(/LINK_KEY_FILE: the secret file .* is accessible to other users/);
  });

  it("refuses a secret given directly in the environment, and says to use a file", () => {
    const s = secrets(GOOD);
    for (const name of ["GATEWAY_AUDIT_KEY", "IDP_CLIENT_SECRET", "LINK_KEY", "SERVICENOW_ADMIN_TOKEN"]) {
      const e = refusal(mockEnv(s, { [name]: "inline-value-xyz" }));
      expect(e.message).toContain(`${name} is set in the environment`);
      expect(e.message).toContain(`${name}_FILE`);
      expect(e.message).not.toContain("inline-value-xyz");
    }
  });

  it("validates ports, addresses and the backend choice", () => {
    const s = secrets(GOOD);
    expect(refusal(mockEnv(s, { PORT: "0" })).message).toMatch(/PORT must be a whole number from 1 to 65535/);
    expect(refusal(mockEnv(s, { PORT: "eighty" })).message).toMatch(/PORT must be/);
    expect(refusal(mockEnv(s, { GATEWAY_ISSUER: "http://login.example.test/" })).message).toMatch(/GATEWAY_ISSUER must be an https address/);
    expect(refusal(mockEnv(s, { GATEWAY_JWKS_URL: "not a url" })).message).toMatch(/GATEWAY_JWKS_URL is not a valid address/);
    expect(refusal(mockEnv(s, { SERVICENOW_MODE: "live" })).message).toMatch(/SERVICENOW_MODE must be mock or rest/);
  });

  it("loads the REST backend with token exchange: the client secret comes from its file", () => {
    const s = secrets(GOOD);
    const c = loadConfig(restEnv(s, "token-exchange", { IDP_SCOPE: "servicenow", SERVICENOW_TIMEOUT_MS: "2500", SERVICENOW_HISTORY_TABLE: "sys_audit" }));
    expect(c.servicenow).toEqual({
      mode: "rest", instanceUrl: "https://example.service-now.com", timeoutMs: 2500, writeTimeoutMs: 15000, historyTable: "sys_audit",
      identity: { kind: "token-exchange", tokenEndpoint: "https://login.example.test/token", clientId: "agent-access-gateway", clientSecret: CLIENT_SECRET, clientAuth: "basic", audience: "https://example.service-now.com/", scope: "servicenow" },
    });
  });

  it("loads the REST backend with linked accounts: a 32 byte link key from its file, and the store path", () => {
    const s = secrets(GOOD);
    const c = loadConfig(restEnv(s, "linked-account"));
    if (c.servicenow.mode !== "rest" || c.servicenow.identity.kind !== "linked-account") throw new Error("wrong shape");
    expect(c.servicenow.identity.linkKey.toString("base64")).toBe(LINK);
    expect(c.servicenow.identity).toMatchObject({ linkStoreFile: "/var/lib/gateway/links.json", revocationEndpoint: "https://login.example.test/revoke", clientSecret: CLIENT_SECRET });
    const wrong = secrets({ ...GOOD, "link.key": [randomBytes(16).toString("hex"), 0o600] });
    expect(refusal(restEnv(wrong, "linked-account")).message).toMatch(/exactly 32 bytes/);
  });

  it("refuses incomplete or unsafe REST settings, all reported together", () => {
    const s = secrets(GOOD);
    const e = refusal(mockEnv(s, { SERVICENOW_MODE: "rest", SERVICENOW_INSTANCE_URL: "http://example.service-now.com" }));
    for (const part of ["SERVICENOW_INSTANCE_URL must be an https address", "SERVICENOW_IDENTITY is required", "IDP_TOKEN_ENDPOINT is required", "IDP_CLIENT_ID is required", "IDP_CLIENT_SECRET_FILE is required"]) expect(e.message).toContain(part);
    expect(refusal(restEnv(s, "token-exchange", { SERVICENOW_AUDIENCE: undefined })).message).toMatch(/SERVICENOW_AUDIENCE is required/);
    expect(refusal(restEnv(s, "linked-account", { LINK_STORE_FILE: undefined })).message).toMatch(/LINK_STORE_FILE is required/);
    expect(refusal(restEnv(s, "token-exchange", { SERVICENOW_IDENTITY: "password" })).message).toMatch(/SERVICENOW_IDENTITY must be token-exchange or linked-account/);
    expect(refusal(restEnv(s, "token-exchange", { IDP_TOKEN_ENDPOINT: "http://login.example.test/token" })).message).toMatch(/IDP_TOKEN_ENDPOINT must be an https address/);
    expect(refusal(restEnv(s, "token-exchange", { IDP_TOKEN_ENDPOINT: "https://user:pw@login.example.test/token" })).message).toMatch(/must not carry credentials/);
    expect(refusal(restEnv(s, "token-exchange", { IDP_CLIENT_AUTH: "digest" })).message).toMatch(/IDP_CLIENT_AUTH must be basic or post/);
    expect(refusal(restEnv(s, "token-exchange", { SERVICENOW_HISTORY_TABLE: "bad name" })).message).toMatch(/SERVICENOW_HISTORY_TABLE is not a valid table name/);
  });

  it("no error message ever contains a secret's value", () => {
    const s = secrets({ ...GOOD, "audit.key": [AUDIT, 0o644], "idp.secret": [CLIENT_SECRET, 0o666] });
    const e = refusal(restEnv(s, "token-exchange", { GATEWAY_AUDIT_KEY: AUDIT, IDP_CLIENT_SECRET: CLIENT_SECRET }));
    expect(e.message).not.toContain(AUDIT);
    expect(e.message).not.toContain(CLIENT_SECRET);
    expect(e.message.split("\n").length).toBeGreaterThan(3);
  });
});
