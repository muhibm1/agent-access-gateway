import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadApproverConfig } from "../../src/approver/config.js";
import { ConfigError } from "../../src/config.js";

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

/** The approval page's environment, as it runs next to the gateway's own settings (compose and Kubernetes share them). */
function env(gatewayIssuer: string, approverIssuer: string): NodeJS.ProcessEnv {
  dir = mkdtempSync(join(tmpdir(), "aag-approver-"));
  const secret = join(dir, "client.secret");
  writeFileSync(secret, "approval-client-secret\n");
  chmodSync(secret, 0o600);
  return {
    GATEWAY_ISSUER: gatewayIssuer,
    APPROVER_OIDC_ISSUER: approverIssuer,
    APPROVER_CLIENT_ID: "approval-page",
    APPROVER_CLIENT_SECRET_FILE: secret,
    APPROVER_AUTHORIZATION_ENDPOINT: "https://login.example.test/authorize",
    APPROVER_TOKEN_ENDPOINT: "https://login.example.test/token",
    APPROVER_USERINFO_ENDPOINT: "https://login.example.test/userinfo",
    APPROVER_JWKS_URL: "https://login.example.test/jwks",
    APPROVER_PUBLIC_URL: "https://approvals.example.test",
  };
}

/**
 * The page tells "a different person" by comparing the approver's subject with the requester's. Subjects from two
 * issuers (two providers, or two realms of one) are unrelated names: the same person has a different subject in each,
 * so they could approve their own change. The page must refuse to start unless both are named by the same issuer.
 */
describe("attack round 2: approver and requester named by different identity providers", () => {
  it("the page refuses to start when its issuer is not the gateway's", () => {
    let error: unknown;
    try { loadApproverConfig(env("https://login.example.test/realms/agents", "https://login.example.test/realms/staff")); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("APPROVER_OIDC_ISSUER must be the same as GATEWAY_ISSUER");
  });

  it("the page starts when both name the same issuer", () => {
    expect(loadApproverConfig(env("https://login.example.test/realms/aag", "https://login.example.test/realms/aag")).issuer).toBe("https://login.example.test/realms/aag");
  });
});
