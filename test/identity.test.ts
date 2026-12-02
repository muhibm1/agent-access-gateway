import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createLocalJWKSet, decodeJwt, SignJWT } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { EncryptedFileLinkStore, loadLinkKey } from "../src/identity/linkstore.js";
import { LinkedAccountProvider } from "../src/identity/linked-account.js";
import { TokenExchangeProvider } from "../src/identity/token-exchange.js";
import { IdentityError, ProviderIdentity } from "../src/identity/types.js";
import { ConfigError } from "../src/secretfile.js";
import { RestServiceNowClient } from "../src/servicenow/rest.js";
import { ServiceNowError } from "../src/servicenow/client.js";
import { MockServiceNow } from "../src/servicenow/mock/instance.js";
import { FakeServiceNowHttp } from "./fakes/servicenow-http.js";
import { FakeTokenEndpoint } from "./fakes/token-endpoint.js";
import { ISSUER, PEOPLE, RESOURCE, signToken, startHarness, testKeys, type Harness } from "./helpers.js";

const { alice, ben, tomas } = PEOPLE;
const SN_RESOURCE = "https://servicenow.example.test/";
const CLIENT = { clientId: "agent-access-gateway", clientSecret: "client-secret-value" };

const cleanups: Array<() => Promise<void> | void> = [];
let h: Harness | undefined;
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  await h?.close();
  h = undefined;
});

/** A fake identity provider that trusts the test sign-in keys, with a manual clock. */
async function idp(clock: ManualClock, extra: { rotate?: boolean; ttl?: number } = {}): Promise<FakeTokenEndpoint> {
  const keys = await testKeys();
  const f = await FakeTokenEndpoint.start({
    clock, ...CLIENT, resource: SN_RESOURCE, inbound: { keys: createLocalJWKSet(keys.jwks), issuer: ISSUER, audience: RESOURCE },
    ...(extra.rotate !== undefined ? { rotate: extra.rotate } : {}), ...(extra.ttl ? { accessTtlSeconds: extra.ttl } : {}),
  });
  cleanups.push(() => f.close());
  return f;
}

/** Runs a promise that should fail and returns the error. */
async function failure(p: Promise<unknown>): Promise<Error> {
  try { await p; } catch (e) { return e as Error; }
  throw new Error("expected a failure");
}

describe("token exchange (RFC 8693)", () => {
  it("sends the inbound token to the token endpoint as subject_token, for the ServiceNow audience, and returns that person's token", async () => {
    const clock = new ManualClock();
    const f = await idp(clock);
    const p = new TokenExchangeProvider({ tokenEndpoint: f.tokenEndpoint, ...CLIENT, audience: SN_RESOURCE, allowInsecureHttp: true, clock });
    const inbound = await signToken(clock, { sub: alice });
    const cred = await p.credentialFor({ subject: alice, inboundToken: inbound });
    expect(f.requests).toHaveLength(1);
    const r = f.requests[0]!;
    expect(r.form).toMatchObject({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: inbound,
      subject_token_type: "urn:ietf:params:oauth:token-type:access_token", audience: SN_RESOURCE,
    });
    expect(r.authorization).toMatch(/^Basic /);
    const claims = decodeJwt(cred.bearerToken);
    expect(claims).toMatchObject({ sub: alice, aud: SN_RESOURCE });
    expect(cred).toMatchObject({ subject: alice, expiresAt: clock.now() + 300_000 });
    expect(cred.bearerToken).not.toBe(inbound);
  });

  it("can authenticate in the form body instead of a header", async () => {
    const clock = new ManualClock();
    const f = await idp(clock);
    const p = new TokenExchangeProvider({ tokenEndpoint: f.tokenEndpoint, ...CLIENT, clientAuth: "post", audience: SN_RESOURCE, allowInsecureHttp: true, clock });
    await p.credentialFor({ subject: alice, inboundToken: await signToken(clock, { sub: alice }) });
    expect(f.requests[0]!.authorization).toBeUndefined();
    expect(f.requests[0]!.form).toMatchObject({ client_id: CLIENT.clientId, client_secret: CLIENT.clientSecret });
  });

  it("caches per person until shortly before expiry, and then needs the inbound token again", async () => {
    const clock = new ManualClock();
    const f = await idp(clock);
    const p = new TokenExchangeProvider({ tokenEndpoint: f.tokenEndpoint, ...CLIENT, audience: SN_RESOURCE, allowInsecureHttp: true, clock, earlyExpirySeconds: 30 });
    const inbound = await signToken(clock, { sub: alice });
    const first = await p.credentialFor({ subject: alice, inboundToken: inbound });
    clock.advanceSeconds(269);
    expect(await p.credentialFor({ subject: alice })).toBe(first);
    expect(f.requests).toHaveLength(1);
    clock.advanceSeconds(2);
    expect(await failure(p.credentialFor({ subject: alice }))).toMatchObject({ code: "no_inbound_token" });
    const second = await p.credentialFor({ subject: alice, inboundToken: inbound });
    expect(f.requests).toHaveLength(2);
    expect(second.bearerToken).not.toBe(first.bearerToken);
    p.forget(alice);
    expect(await failure(p.credentialFor({ subject: alice }))).toMatchObject({ code: "no_inbound_token" });
  });

  it("never shares a credential across people", async () => {
    const clock = new ManualClock();
    const f = await idp(clock);
    const p = new TokenExchangeProvider({ tokenEndpoint: f.tokenEndpoint, ...CLIENT, audience: SN_RESOURCE, allowInsecureHttp: true, clock });
    const a = await signToken(clock, { sub: alice });
    const b = await signToken(clock, { sub: ben });
    const [ca, cb] = await Promise.all([p.credentialFor({ subject: alice, inboundToken: a }), p.credentialFor({ subject: ben, inboundToken: b })]);
    expect(decodeJwt(ca.bearerToken).sub).toBe(alice);
    expect(decodeJwt(cb.bearerToken).sub).toBe(ben);
    expect(f.requests).toHaveLength(2);
    // Alice being cached gives Tomas nothing, and Ben's cached credential cannot be had by asking as Alice.
    expect(await failure(p.credentialFor({ subject: tomas }))).toMatchObject({ code: "no_inbound_token" });
    expect((await p.credentialFor({ subject: ben })).bearerToken).toBe(cb.bearerToken);
    expect((await p.credentialFor({ subject: alice })).bearerToken).toBe(ca.bearerToken);
    // Same person at the same moment: one exchange, not two.
    const t = await signToken(clock, { sub: tomas });
    const same = await Promise.all([p.credentialFor({ subject: tomas, inboundToken: t }), p.credentialFor({ subject: tomas, inboundToken: t }), p.credentialFor({ subject: tomas, inboundToken: t })]);
    expect(new Set(same.map((c) => c.bearerToken)).size).toBe(1);
    expect(f.requests).toHaveLength(3);
  });

  it("refuses a token that names a different person than the one asked for, and does not cache it", async () => {
    const clock = new ManualClock();
    const keys = await testKeys();
    const wrong = await new SignJWT({}).setProtectedHeader({ alg: "ES256" }).setSubject(ben).sign(keys.privateKey);
    let calls = 0;
    const stub: typeof fetch = async () => { calls++; return Response.json({ access_token: wrong, token_type: "Bearer", expires_in: 300 }); };
    const p = new TokenExchangeProvider({ tokenEndpoint: "https://idp.example.test/token", ...CLIENT, audience: SN_RESOURCE, clock, fetch: stub });
    const e = await failure(p.credentialFor({ subject: alice, inboundToken: "inbound" }));
    expect(e).toMatchObject({ code: "subject_mismatch" });
    expect(e.message).not.toContain(wrong);
    await failure(p.credentialFor({ subject: alice, inboundToken: "inbound" }));
    expect(calls).toBe(2);
  });

  it("maps refusals, outages, timeouts and odd replies to identity errors that echo nothing", async () => {
    const clock = new ManualClock();
    const f = await idp(clock);
    const p = new TokenExchangeProvider({ tokenEndpoint: f.tokenEndpoint, ...CLIENT, audience: SN_RESOURCE, allowInsecureHttp: true, clock });
    const bad = await signToken(clock, { sub: alice, signWithOtherKey: true });
    const refused = await failure(p.credentialFor({ subject: alice, inboundToken: bad }));
    expect(refused).toBeInstanceOf(IdentityError);
    expect(refused).toMatchObject({ code: "refused" });
    expect(refused.message).not.toContain(bad);
    f.failNext.push(503);
    expect(await failure(p.credentialFor({ subject: alice, inboundToken: await signToken(clock, { sub: alice }) }))).toMatchObject({ code: "unavailable" });

    const stubs: Array<[string, typeof fetch, string]> = [
      ["not JSON", async () => new Response("<html>", { status: 200 }), "invalid_response"],
      ["no token", async () => Response.json({ token_type: "Bearer" }), "invalid_response"],
      ["not bearer", async () => Response.json({ access_token: "x", token_type: "DPoP", expires_in: 5 }), "invalid_response"],
      ["slow", (_u, init) => new Promise((_res, rej) => { init?.signal?.addEventListener("abort", () => rej(init.signal!.reason)); }), "unavailable"],
    ];
    for (const [label, stub, code] of stubs) {
      const q = new TokenExchangeProvider({ tokenEndpoint: "https://idp.example.test/token", ...CLIENT, audience: SN_RESOURCE, clock, fetch: stub, timeoutMs: 30 });
      expect(await failure(q.credentialFor({ subject: alice, inboundToken: "t" })), label).toMatchObject({ code });
    }
  });

  it("refuses an http token endpoint unless allowed, and one that carries credentials", () => {
    expect(() => new TokenExchangeProvider({ tokenEndpoint: "http://idp.example.test/token", ...CLIENT, audience: SN_RESOURCE })).toThrow(/https/);
    expect(() => new TokenExchangeProvider({ tokenEndpoint: "https://a:b@idp.example.test/token", ...CLIENT, audience: SN_RESOURCE })).toThrow(/credentials/);
  });

  it("a ProviderIdentity turns an identity failure into a 401 for the gateway", async () => {
    const clock = new ManualClock();
    const f = await idp(clock);
    const p = new TokenExchangeProvider({ tokenEndpoint: f.tokenEndpoint, ...CLIENT, audience: SN_RESOURCE, allowInsecureHttp: true, clock });
    const e = await failure(new ProviderIdentity(p).forSubject(alice));
    expect(e).toBeInstanceOf(ServiceNowError);
    expect(e).toMatchObject({ status: 401 });
  });
});

describe("the inbound token goes only to the identity provider's token endpoint", () => {
  it("across a whole run through the gateway, every outbound request is inspected: ServiceNow only ever gets tokens the identity provider issued", async () => {
    const clock = new ManualClock();
    const f = await idp(clock);
    const sent: Array<{ url: string; method: string; headers: string; body: string }> = [];
    const recording: typeof fetch = async (input, init) => {
      sent.push({ url: String(input), method: init?.method ?? "GET", headers: JSON.stringify(init?.headers ?? {}), body: typeof init?.body === "string" ? init.body : "" });
      return fetch(input, init);
    };
    const provider = new TokenExchangeProvider({ tokenEndpoint: f.tokenEndpoint, ...CLIENT, audience: SN_RESOURCE, allowInsecureHttp: true, clock, fetch: recording });
    h = await startHarness({
      backend: "rest",
      rest: {
        fetch: recording,
        fakeOptions: { resolveToken: (t) => f.personOf(t) },
        // Stands in for the plumbing that will hand the inbound token to the provider for the person making the call.
        identity: (_fake, issued) => new ProviderIdentity(provider, (subject) => [...issued].reverse().find((t) => decodeJwt(t).sub === subject)),
      },
    });
    await h.call(alice, "search_incidents", { scope: "company" });
    await h.call(alice, "add_work_note", { number: "INC0010001", note: "hello" });
    const ask = await h.call(alice, "resolve_incident", { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." });
    await h.token("carla.mendes");
    expect((await h.gateway.approval.approve(ask.meta.proposal_id as string, { subject: "carla.mendes", groups: ["team-managers"] }, "r")).ok).toBe(true);
    await h.call(tomas, "get_incident", { number: "INC0010003" });
    await h.call(tomas, "search_knowledge", { query: "vpn" });

    expect(h.mock.history().map((e) => e.actor).sort()).toEqual([alice, alice]);
    const sn = sent.filter((r) => r.url.startsWith(h!.fake!.url));
    const tokenEndpoint = sent.filter((r) => r.url === f.tokenEndpoint);
    expect(sn.length).toBeGreaterThan(6);
    expect(sent.length).toBe(sn.length + tokenEndpoint.length);
    // Three people were involved (Alice, Carla for the approval read, Tomas), each exchanged once and cached after that.
    expect(tokenEndpoint.length).toBe(new Set(tokenEndpoint.map((r) => new URLSearchParams(r.body).get("subject_token"))).size);
    expect(tokenEndpoint.length).toBeLessThanOrEqual(3);
    expect(tokenEndpoint.length).toBeGreaterThanOrEqual(2);

    const inboundOf = (t: string) => [t, ...t.split(".")];
    for (const tok of h.issued) {
      for (const part of inboundOf(tok)) {
        expect(JSON.stringify(sn), `a ServiceNow request carries part of an inbound token`).not.toContain(part);
        expect(JSON.stringify(h.fake!.requests)).not.toContain(part);
      }
    }
    // Where an inbound token does appear, it is the subject_token of a request to the token endpoint, and nowhere else in it.
    for (const r of tokenEndpoint) {
      const form = new URLSearchParams(r.body);
      expect(h.issued).toContain(form.get("subject_token"));
      form.delete("subject_token");
      for (const tok of h.issued) {
        expect(form.toString()).not.toContain(tok);
        expect(r.headers).not.toContain(tok);
        expect(r.url).not.toContain(tok);
      }
    }
    // What ServiceNow got were access tokens signed by the identity provider for the ServiceNow audience.
    for (const r of h.fake!.requests) {
      const bearer = /^Bearer (\S+)$/.exec(r.authorization ?? "")![1]!;
      expect(decodeJwt(bearer)).toMatchObject({ iss: "https://idp.example.test/", aud: SN_RESOURCE });
    }
    // And ServiceNow would not take an inbound token if one were ever sent to it.
    const direct = await fetch(`${h.fake!.url}/api/now/table/incident`, { headers: { Authorization: `Bearer ${h.issued[0]!}` } });
    expect(direct.status).toBe(401);
  });
});

describe("linked accounts", () => {
  /** A linked account provider over a fresh encrypted store in a temporary folder. */
  async function linked(clock: ManualClock, opts: { rotate?: boolean; ttl?: number; revocation?: boolean; key?: Buffer } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "aag-link-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const f = await idp(clock, { ...(opts.rotate !== undefined ? { rotate: opts.rotate } : {}), ...(opts.ttl ? { ttl: opts.ttl } : {}) });
    const key = opts.key ?? randomBytes(32);
    const path = join(dir, "links.json");
    const make = (k: Buffer = key) => new LinkedAccountProvider({
      tokenEndpoint: f.tokenEndpoint, ...(opts.revocation === false ? {} : { revocationEndpoint: f.revocationEndpoint }), ...CLIENT,
      store: new EncryptedFileLinkStore(path, k), allowInsecureHttp: true, clock,
    });
    return { f, dir, path, key, make, provider: make() };
  }

  it("keeps the refresh token encrypted, and trades it for a short lived access token for that person", async () => {
    const clock = new ManualClock();
    const w = await linked(clock);
    const refresh = w.f.enrol(alice);
    await w.provider.link(alice, refresh);
    const text = readFileSync(w.path, "utf8");
    expect(text).not.toContain(refresh);
    expect(text).not.toMatch(/rt_/);
    expect(statSync(w.path).mode & 0o777).toBe(0o600);
    const cred = await w.provider.credentialFor({ subject: alice });
    expect(w.f.requests[0]!.form).toMatchObject({ grant_type: "refresh_token", refresh_token: refresh });
    expect(decodeJwt(cred.bearerToken)).toMatchObject({ sub: alice, aud: SN_RESOURCE });
    expect(await w.provider.credentialFor({ subject: alice })).toBe(cred);
    expect(w.f.requests).toHaveLength(1);
    expect(await w.provider.isLinked(alice)).toBe(true);
    expect(await w.provider.isLinked(ben)).toBe(false);
  });

  it("stores a rotated refresh token before using the new access token, so a restart still works", async () => {
    const clock = new ManualClock();
    const w = await linked(clock, { ttl: 60 });
    const first = w.f.enrol(alice);
    await w.provider.link(alice, first);
    await w.provider.credentialFor({ subject: alice });
    expect(w.f.refreshTokenValid(first)).toBe(false);
    clock.advanceSeconds(40);
    const restarted = w.make();
    const cred = await restarted.credentialFor({ subject: alice });
    expect(decodeJwt(cred.bearerToken).sub).toBe(alice);
    expect(w.f.requests).toHaveLength(2);
    expect(w.f.requests[1]!.form.refresh_token).not.toBe(first);
    expect(readFileSync(w.path, "utf8")).not.toContain(w.f.requests[1]!.form.refresh_token!);
  });

  it("refreshes a person once even when many calls arrive at the same moment, and never mixes people up", async () => {
    const clock = new ManualClock();
    const w = await linked(clock);
    await w.provider.link(alice, w.f.enrol(alice));
    await w.provider.link(ben, w.f.enrol(ben));
    const results = await Promise.all([...Array.from({ length: 10 }, () => w.provider.credentialFor({ subject: alice })), ...Array.from({ length: 10 }, () => w.provider.credentialFor({ subject: ben }))]);
    expect(w.f.requests).toHaveLength(2);
    expect(results.slice(0, 10).every((c) => decodeJwt(c.bearerToken).sub === alice)).toBe(true);
    expect(results.slice(10).every((c) => decodeJwt(c.bearerToken).sub === ben)).toBe(true);
  });

  it("a person with no link gets nothing, and an entry copied under another person's name does not decrypt", async () => {
    const clock = new ManualClock();
    const w = await linked(clock);
    await w.provider.link(alice, w.f.enrol(alice));
    expect(await failure(w.provider.credentialFor({ subject: ben }))).toMatchObject({ code: "not_linked" });
    const file = JSON.parse(readFileSync(w.path, "utf8")) as { v: number; links: Record<string, unknown> };
    file.links[ben] = file.links[alice];
    writeFileSync(w.path, JSON.stringify(file), { mode: 0o600 });
    const e = await failure(w.make().credentialFor({ subject: ben }));
    expect(e).toMatchObject({ code: "store_unreadable" });
    expect(w.f.requests).toHaveLength(0);
  });

  it("a wrong key, a damaged entry and a damaged file are refused without revealing anything", async () => {
    const clock = new ManualClock();
    const w = await linked(clock);
    const refresh = w.f.enrol(alice);
    await w.provider.link(alice, refresh);
    expect(await failure(w.make(randomBytes(32)).credentialFor({ subject: alice }))).toMatchObject({ code: "store_unreadable" });
    const file = JSON.parse(readFileSync(w.path, "utf8")) as { links: Record<string, { ct: string }> };
    file.links[alice]!.ct = Buffer.from("tampered tampered tampered").toString("base64");
    writeFileSync(w.path, JSON.stringify(file), { mode: 0o600 });
    const e1 = await failure(w.make().credentialFor({ subject: alice }));
    expect(e1).toMatchObject({ code: "store_unreadable" });
    writeFileSync(w.path, "not json", { mode: 0o600 });
    const e2 = await failure(w.make().credentialFor({ subject: alice }));
    expect(e2).toMatchObject({ code: "store_unreadable" });
    for (const e of [e1, e2]) expect(e.message).not.toContain(refresh);
    expect(w.f.requests).toHaveLength(0);
  });

  it("a refused or unreachable identity provider is an identity error that echoes nothing", async () => {
    const clock = new ManualClock();
    const w = await linked(clock);
    await w.provider.link(alice, "rt_unknown_to_the_provider");
    const e = await failure(w.provider.credentialFor({ subject: alice }));
    expect(e).toMatchObject({ code: "refused" });
    expect(e.message).not.toContain("rt_unknown");
    await w.provider.link(ben, w.f.enrol(ben));
    w.f.failNext.push(502);
    expect(await failure(w.provider.credentialFor({ subject: ben }))).toMatchObject({ code: "unavailable" });
  });

  it("revoke removes the link and the cached token here first, then has the identity provider revoke the refresh token", async () => {
    const clock = new ManualClock();
    const w = await linked(clock, { rotate: false });
    const refresh = w.f.enrol(alice);
    await w.provider.link(alice, refresh);
    await w.provider.credentialFor({ subject: alice });
    expect(await w.provider.revoke(alice)).toBe(true);
    const call = w.f.requests.at(-1)!;
    expect(call).toMatchObject({ path: "/revoke", form: { token: refresh, token_type_hint: "refresh_token" } });
    expect(w.f.refreshTokenValid(refresh)).toBe(false);
    expect(await w.provider.isLinked(alice)).toBe(false);
    expect(readFileSync(w.path, "utf8")).not.toContain(alice);
    expect(await failure(w.provider.credentialFor({ subject: alice }))).toMatchObject({ code: "not_linked" });
    expect(await w.provider.revoke(alice)).toBe(false);
  });

  it("if the identity provider cannot confirm a revocation, the local link is still gone and the error says what to do", async () => {
    const clock = new ManualClock();
    const w = await linked(clock);
    const refresh = w.f.enrol(alice);
    await w.provider.link(alice, refresh);
    w.f.failRevocation = true;
    const e = await failure(w.provider.revoke(alice));
    expect(e).toMatchObject({ code: "revoke_incomplete" });
    expect(e.message).not.toContain(refresh);
    expect(await w.provider.isLinked(alice)).toBe(false);
    expect(await failure(w.provider.credentialFor({ subject: alice }))).toMatchObject({ code: "not_linked" });
  });

  it("a linked person reads exactly what ServiceNow shows them, with the access token the identity provider issued", async () => {
    const clock = new ManualClock();
    const w = await linked(clock);
    const mock = new MockServiceNow(clock);
    const sn = await FakeServiceNowHttp.start(mock, { resolveToken: (t) => w.f.personOf(t) });
    cleanups.push(() => sn.close());
    await w.provider.link(tomas, w.f.enrol(tomas));
    const client = new RestServiceNowClient({ baseUrl: sn.url, allowInsecureHttp: true, clock });
    const who = await new ProviderIdentity(w.provider).forSubject(tomas);
    const rows = await client.query(who, "incident", { limit: 100 });
    expect(rows.map((r) => r.number)).toEqual(mock.directView(tomas, "incident").map((r) => r.number));
    expect(JSON.stringify(rows)).not.toMatch(/caller_(phone|email)/);
    const bearer = /^Bearer (\S+)$/.exec(sn.requests[0]!.authorization ?? "")![1]!;
    expect(decodeJwt(bearer).sub).toBe(tomas);
  });
});

describe("the link key file", () => {
  /** Writes a key file with the given mode and returns its path. */
  function keyFile(content: string, mode: number): string {
    const dir = mkdtempSync(join(tmpdir(), "aag-key-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const p = join(dir, "link.key");
    writeFileSync(p, content);
    chmodSync(p, mode);
    return p;
  }

  it("loads a 32 byte key written as hex or base64 from a file that others cannot access", () => {
    const k = randomBytes(32);
    expect(loadLinkKey(keyFile(`${k.toString("hex")}\n`, 0o600)).equals(k)).toBe(true);
    expect(loadLinkKey(keyFile(k.toString("base64"), 0o640)).equals(k)).toBe(true);
  });

  it("refuses a missing file, a world accessible file, an empty file and a key of the wrong length", () => {
    expect(() => loadLinkKey("/nonexistent/link.key")).toThrow(ConfigError);
    const hex = randomBytes(32).toString("hex");
    for (const mode of [0o644, 0o604, 0o601, 0o666]) expect(() => loadLinkKey(keyFile(hex, mode)), mode.toString(8)).toThrow(/accessible to other users/);
    expect(() => loadLinkKey(keyFile("\n", 0o600))).toThrow(/empty/);
    expect(() => loadLinkKey(keyFile(randomBytes(16).toString("hex"), 0o600))).toThrow(/exactly 32 bytes/);
    try { loadLinkKey(keyFile(hex, 0o644)); } catch (e) { expect((e as Error).message).not.toContain(hex); }
  });
});
