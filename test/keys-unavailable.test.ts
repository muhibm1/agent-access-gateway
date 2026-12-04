import { createServer, type Server } from "node:http";
import { createLocalJWKSet, type JWTVerifyGetKey } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { PassChecker, remoteKeys } from "../src/passcheck.js";
import { OidcClient, SignInError } from "../src/approver/oidc.js";
import { ALLOWED_APPS, ISSUER, RESOURCE, signToken, startHarness, START, testKeys, toolCallBody } from "./helpers.js";

/** A key lookup that fails like an unreachable sign-in server while `down.value` is true. */
function switchable(down: { value: boolean }): (keys: JWTVerifyGetKey) => JWTVerifyGetKey {
  return (keys) => async (h, t) => {
    if (down.value) throw new TypeError("fetch failed");
    return keys(h, t);
  };
}

describe("signing keys that cannot be fetched", () => {
  it("answers 503 with a clear message, does not count toward the sign-in limit, and works again on recovery", async () => {
    const down = { value: true };
    const h = await startHarness({ store: "memory", wrapKeys: switchable(down) });
    try {
      const tok = await h.token("alice.okafor");
      // Well past the failed sign-in allowance of 10 a minute.
      for (let i = 0; i < 15; i++) {
        const r = await h.raw(tok, toolCallBody("list_my_incidents"));
        expect(r.status).toBe(503);
        expect(r.headers.get("retry-after")).toBe("30");
        const body = JSON.parse(r.text) as { error: string; error_description: string };
        expect(body.error).toBe("temporarily_unavailable");
        expect(body.error_description).toMatch(/sign-in server cannot be reached/);
        expect(body.error_description).not.toMatch(/could not be read|fetch failed/);
      }
      down.value = false;
      const ok = await h.raw(tok, toolCallBody("list_my_incidents"));
      expect(ok.status).toBe(200);
      const rules = (await h.records()).map((r) => r.ruleId);
      expect(rules.filter((x) => x === "pass.keys_unavailable")).toHaveLength(15);
      expect(rules).not.toContain("signin.rate_limited");
      expect(rules).not.toContain("pass.malformed_token");
      expect(h.logs.some((l) => l.includes("signin_keys_unavailable"))).toBe(true);
    } finally { await h.close(); }
  });

  it("still counts bad tokens while the keys are fine, and limits them", async () => {
    const h = await startHarness({ store: "memory" });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 12; i++) statuses.push((await h.raw("not-a-token", toolCallBody("list_my_incidents"))).status);
      expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
      expect(statuses.slice(10).every((s) => s === 429)).toBe(true);
      expect((await h.records()).map((r) => r.ruleId)).not.toContain("pass.keys_unavailable");
    } finally { await h.close(); }
  });
});

describe("telling key fetch failures from bad tokens", () => {
  let server: Server;
  let base = "";
  let keys: Awaited<ReturnType<typeof testKeys>>;
  const clock = new ManualClock(START);

  beforeAll(async () => {
    keys = await testKeys();
    server = createServer((req, res) => {
      if (req.url === "/jwks") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(keys.jwks)); }
      if (req.url === "/empty") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ keys: [] })); }
      if (req.url === "/html") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end("<html>maintenance</html>"); }
      res.writeHead(502);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

  /** Verifies a good token against keys fetched from one path of the test server. */
  async function verifyAt(url: string): Promise<unknown> {
    const pass = new PassChecker({ issuer: ISSUER, resource: RESOURCE, keys: remoteKeys(url), allowedAgentApps: ALLOWED_APPS }, clock);
    return pass.verify(await signToken(clock, { sub: "alice.okafor" }));
  }

  it("reports keys_unavailable for no answer, an error status and an answer that is not a key set", async () => {
    for (const url of ["http://127.0.0.1:1/jwks", `${base}/down`, `${base}/html`]) {
      expect(await verifyAt(url), url).toMatchObject({ ok: false, status: 503, failure: "keys_unavailable" });
    }
  });

  it("admits a good token with reachable keys and refuses a token the fetched keys do not match as a bad signature", async () => {
    expect(await verifyAt(`${base}/jwks`)).toMatchObject({ ok: true });
    expect(await verifyAt(`${base}/empty`)).toMatchObject({ ok: false, status: 401, failure: "bad_signature" });
  });

  it("does not let a token that cannot be read pass as a key fetch failure", async () => {
    const pass = new PassChecker({ issuer: ISSUER, resource: RESOURCE, keys: remoteKeys("http://127.0.0.1:1/jwks"), allowedAgentApps: ALLOWED_APPS }, clock);
    expect(await pass.verify("not-a-token")).toMatchObject({ status: 401, failure: "malformed_token" });
  });

  it("makes the approval page's ID token check say the provider is unavailable, not that the token is bad", async () => {
    const oidc = new OidcClient({
      issuer: ISSUER, clientId: "approver", clientSecret: "x", authorizationEndpoint: `${base}/auth`, tokenEndpoint: `${base}/token`,
      userinfoEndpoint: `${base}/userinfo`, keys: remoteKeys("http://127.0.0.1:1/jwks"), redirectUri: `${base}/callback`,
    }, clock);
    const idToken = await signToken(clock, { sub: "carla.mendes", aud: "approver" });
    const err = await oidc.verifyIdToken(idToken, { nonce: "n", maxAgeSeconds: 600 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SignInError);
    expect((err as SignInError).code).toBe("provider_unavailable");
    const local = new OidcClient({
      issuer: ISSUER, clientId: "approver", clientSecret: "x", authorizationEndpoint: `${base}/auth`, tokenEndpoint: `${base}/token`,
      userinfoEndpoint: `${base}/userinfo`, keys: createLocalJWKSet({ keys: [] }), redirectUri: `${base}/callback`,
    }, clock);
    const bad = await local.verifyIdToken(idToken, { nonce: "n", maxAgeSeconds: 600 }).catch((e: unknown) => e);
    expect((bad as SignInError).code).toBe("bad_signature");
  });
});

describe("an identity provider that cannot exchange a token", () => {
  it("says the sign-in server could not be reached, not that ServiceNow does not know the person", async () => {
    const h = await startHarness({ backend: "exchange", store: "memory" });
    try {
      for (let i = 0; i < 20; i++) h.idp!.failNext.push(503);
      const r = await h.call("alice.okafor", "list_my_incidents", {});
      expect(r.meta).toMatchObject({ status: "refused_by_servicenow", reason: "identity_provider_unavailable" });
      expect((await h.records()).some((x) => x.stage === "result" && x.detail === "identity_provider.unavailable")).toBe(true);
      expect(String(r.meta.message)).toMatch(/sign-in server could not be reached/);
      expect(r.allText).not.toContain("does not know you");
      h.idp!.failNext.length = 0;
      const again = await h.call("alice.okafor", "list_my_incidents", {});
      expect(again.isError).toBe(false);
    } finally { await h.close(); }
  });
});
