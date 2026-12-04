import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadApproverConfig } from "../../src/approver/config.js";
import { readRecords } from "../../src/audit.js";
import { type ApproverHarness, Browser, startApprover } from "../approver-harness.js";

let a: ApproverHarness | undefined;
afterEach(async () => { await a?.close(); a = undefined; });

/** Starts a sign-in from a given local address, as a browser at that address would, and returns the status. */
function loginFrom(base: string, localAddress: string): Promise<{ status: number; retryAfter: string | undefined }> {
  const u = new URL(`${base}/login`);
  return new Promise((resolve, reject) => {
    const r = request({ host: u.hostname, port: u.port, path: u.pathname, method: "GET", localAddress }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"] as string | undefined }));
    });
    r.on("error", reject);
    r.end();
  });
}

/** Counts the sign-ins in progress the shared database keeps. */
async function rows(x: ApproverHarness): Promise<number> {
  return Number((await x.h.database!.db.pool.query<{ n: string }>("SELECT count(*) AS n FROM pending_logins")).rows[0]!.n);
}

for (const store of ["memory", "postgres"] as const) {
  describe(`attack round 3: the open /login cannot fill the store of sign-ins in progress (${store})`, () => {
    const harness = store === "postgres" ? { store: "postgres" as const } : {};

    it("denies an address past its allowance of sign-in starts, audits the first refusal once, and admits it again after the window", async () => {
      a = await startApprover({ harness, page: { loginStartLimit: { maxFailures: 3, windowSeconds: 60 } } });
      const b = new Browser();
      for (let i = 0; i < 3; i++) expect((await b.request(`${a.url}/login`)).status).toBe(303);
      const over = await b.request(`${a.url}/login`);
      expect(over.status).toBe(429);
      expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await b.request(`${a.url}/login`)).status).toBe(429);
      const limited = (await readRecords(a.h.gateway.auditStore)).filter((r) => r.ruleId === "approver.login.rate_limited");
      expect(limited).toHaveLength(1);

      // Another address is not held back by the first one's allowance.
      expect((await loginFrom(a.url, "127.0.0.2")).status).toBe(303);

      a.h.clock.advanceSeconds(61);
      expect((await b.request(`${a.url}/login`)).status).toBe(303);
    });

    it("refuses new sign-ins once the cap of live ones is reached, from any address, and admits them once old ones expire", async () => {
      a = await startApprover({ harness, page: { loginStartLimit: { maxFailures: 1000, windowSeconds: 60 }, maxPendingLogins: 4 } });
      const b = new Browser();
      for (let i = 0; i < 3; i++) expect((await b.request(`${a.url}/login`)).status).toBe(303);
      expect((await loginFrom(a.url, "127.0.0.3")).status).toBe(303);
      const full = await b.request(`${a.url}/login`);
      expect(full.status).toBe(503);
      expect(full.headers.get("retry-after")).toBe("60");
      const other = await loginFrom(a.url, "127.0.0.4");
      expect(other.status).toBe(503);
      if (store === "postgres") expect(await rows(a)).toBe(4);
      // The operator hears about it once, not once per refused request.
      expect(a.h.logs.filter((l) => l.includes("pending_logins_full"))).toHaveLength(1);

      // Sign-ins in progress expire after ten minutes; expired ones are removed and stop counting.
      a.h.clock.advanceSeconds(601);
      expect((await b.request(`${a.url}/login`)).status).toBe(303);
      if (store === "postgres") expect(await rows(a)).toBe(1);
    });

    it("admits: a person can still sign in all the way under the limits", async () => {
      a = await startApprover({ harness, page: { loginStartLimit: { maxFailures: 2, windowSeconds: 60 }, maxPendingLogins: 2 } });
      const { landed } = await a.signIn("carla.mendes");
      expect(landed.status).toBe(200);
      expect(landed.text).toContain("carla.mendes");
      if (store === "postgres") expect(await rows(a)).toBe(0);
    });
  });
}

describe("attack round 3: the sign-in limits are settings", () => {
  it("admits the defaults and explicit values, and denies a limit of zero", () => {
    const dir = mkdtempSync(join(tmpdir(), "aag-login-limits-"));
    try {
      const secret = join(dir, "client.secret");
      writeFileSync(secret, "approval-client-secret\n");
      chmodSync(secret, 0o600);
      const base: NodeJS.ProcessEnv = {
        APPROVER_OIDC_ISSUER: "https://login.example.test/", APPROVER_CLIENT_ID: "approval-page", APPROVER_CLIENT_SECRET_FILE: secret,
        APPROVER_AUTHORIZATION_ENDPOINT: "https://login.example.test/authorize", APPROVER_TOKEN_ENDPOINT: "https://login.example.test/token",
        APPROVER_USERINFO_ENDPOINT: "https://login.example.test/userinfo", APPROVER_JWKS_URL: "https://login.example.test/jwks", APPROVER_PUBLIC_URL: "https://approvals.example.test",
      };
      expect(loadApproverConfig(base)).toMatchObject({ loginStartsPerMinute: 30, maxPendingLogins: 10_000 });
      expect(loadApproverConfig({ ...base, APPROVER_LOGIN_STARTS_PER_MINUTE: "5", APPROVER_MAX_PENDING_LOGINS: "200" })).toMatchObject({ loginStartsPerMinute: 5, maxPendingLogins: 200 });
      expect(() => loadApproverConfig({ ...base, APPROVER_LOGIN_STARTS_PER_MINUTE: "0" })).toThrow(/APPROVER_LOGIN_STARTS_PER_MINUTE/);
      expect(() => loadApproverConfig({ ...base, APPROVER_MAX_PENDING_LOGINS: "0" })).toThrow(/APPROVER_MAX_PENDING_LOGINS/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
