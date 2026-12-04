import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadApproverConfig } from "../src/approver/config.js";
import { ConfigError } from "../src/config.js";

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

/** Writes a private secret file and returns a complete, valid environment pointing at it. */
function validEnv(): NodeJS.ProcessEnv {
  dir = mkdtempSync(join(tmpdir(), "aag-approver-"));
  const secret = join(dir, "client.secret");
  writeFileSync(secret, "approval-client-secret\n");
  chmodSync(secret, 0o600);
  return {
    APPROVER_OIDC_ISSUER: "https://login.example.test/",
    APPROVER_CLIENT_ID: "approval-page",
    APPROVER_CLIENT_SECRET_FILE: secret,
    APPROVER_AUTHORIZATION_ENDPOINT: "https://login.example.test/authorize",
    APPROVER_TOKEN_ENDPOINT: "https://login.example.test/token",
    APPROVER_USERINFO_ENDPOINT: "https://login.example.test/userinfo",
    APPROVER_JWKS_URL: "https://login.example.test/jwks",
    APPROVER_PUBLIC_URL: "https://approvals.example.test",
  };
}

describe("approval page configuration", () => {
  it("admits: a complete environment, with the secret from a private file and the defaults filled in", () => {
    const s = loadApproverConfig(validEnv());
    expect(s).toMatchObject({ clientId: "approval-page", clientSecret: "approval-client-secret", scope: "openid", port: 8788, reauthSeconds: 600, idleSeconds: 900, absoluteSeconds: 28_800 });
  });

  it("denies: an inline secret, plain http addresses, a scope without openid, and missing settings, all reported together without values", () => {
    const env: NodeJS.ProcessEnv = { ...validEnv(), APPROVER_CLIENT_SECRET: "leaked-value", APPROVER_TOKEN_ENDPOINT: "http://login.example.test/token", APPROVER_PUBLIC_URL: "http://approvals.example.test", APPROVER_SCOPE: "profile" };
    delete env.APPROVER_CLIENT_ID;
    let error: unknown;
    try { loadApproverConfig(env); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(ConfigError);
    const m = (error as Error).message;
    for (const s of ["APPROVER_CLIENT_SECRET is set in the environment", "APPROVER_TOKEN_ENDPOINT must be an https address", "APPROVER_PUBLIC_URL must be an https address", "APPROVER_SCOPE must include openid", "APPROVER_CLIENT_ID is required"]) expect(m).toContain(s);
    expect(m).not.toContain("leaked-value");
  });
});
