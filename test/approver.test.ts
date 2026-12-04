import { afterEach, describe, expect, it } from "vitest";
import { proposalHash } from "../src/approval.js";
import { s256 } from "../src/approver/oidc.js";
import { sha256 } from "../src/util.js";
import { type ApproverHarness, Browser, csrfOf, hashOf, startApprover } from "./approver-harness.js";
import { PEOPLE, RESOURCE, toolCallBody } from "./helpers.js";

const { alice, ben, carla, dmitri } = PEOPLE;
let a: ApproverHarness | undefined;
afterEach(async () => { await a?.close(); a = undefined; });

/** Has a person's agent ask to resolve an incident and returns the proposal id. */
async function ask(x: ApproverHarness, person: string, number: string, notes = "Fixed."): Promise<string> {
  const r = await x.h.call(person, "resolve_incident", { number, close_code: "Solved (Permanently)", close_notes: notes });
  expect(r.meta).toMatchObject({ verdict: "ask", status: "pending_approval" });
  return r.meta.proposal_id as string;
}

/** Starts a sign-in by hand and returns the authorization URL the page sent the browser to. */
async function startLogin(x: ApproverHarness, b: Browser): Promise<URL> {
  const r = await b.request(`${x.url}/login`);
  expect(r.status).toBe(303);
  return new URL(r.headers.get("location")!);
}

/** Visits the provider's authorization URL and returns the callback URL it sends the browser back to. */
async function authorize(b: Browser, authUrl: URL): Promise<URL> {
  const r = await b.request(authUrl.toString());
  expect(r.status).toBe(302);
  return new URL(r.headers.get("location")!);
}

/** The audit rule ids written so far. */
async function rules(x: ApproverHarness): Promise<string[]> {
  return (await x.h.records()).map((r) => r.ruleId ?? "");
}

/** Decodes the numeric character references the page writes into attribute values. */
function decode(s: string): string {
  return s.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
}

describe("sign in with the company identity provider", () => {
  it("admits: a full code flow with PKCE starts a server-side session in a strict, HttpOnly cookie, and is audited", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002");
    const { browser, landed } = await a.signIn(carla);
    expect(landed.status).toBe(200);
    expect(landed.text).toContain(id);
    const auth = a.idp.lastAuthorize!;
    expect(auth.get("code_challenge_method")).toBe("S256");
    expect(auth.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(auth.get("state")).toBeTruthy();
    expect(auth.get("nonce")).toBeTruthy();
    expect(auth.get("max_age")).toBe("600");
    const set = browser.setCookies.find((c) => c.startsWith("aag_approver="))!;
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Strict/);
    expect(set).toMatch(/Path=\//);
    const cookie = a.sessionOf(browser)!;
    expect(cookie.length).toBeGreaterThanOrEqual(40);
    const rec = (await a.h.records()).find((r) => r.ruleId === "approver.signin")!;
    expect(rec).toMatchObject({ stage: "signin", verdict: "allow", subject: carla });
    expect(rec.detail).toBe(`auth_time.${Math.floor(a.h.clock.now() / 1000)}.sid.${sha256(cookie).slice(0, 24)}`);
    // Every page carries the strict headers and contains no script at all.
    expect(landed.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    expect(landed.headers.get("x-frame-options")).toBe("DENY");
    expect(landed.headers.get("x-content-type-options")).toBe("nosniff");
    expect(landed.headers.get("referrer-policy")).toBe("no-referrer");
    expect(landed.headers.get("cache-control")).toBe("no-store");
    expect(landed.text).not.toMatch(/<script|javascript:|\son\w+=/i);
    expect(landed.text).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/);
  });

  it("admits: with Secure on, cookies carry Secure and the __Host- prefix, and HSTS is sent", async () => {
    a = await startApprover({ page: { secureCookies: true } });
    const r = await new Browser().request(`${a.url}/login`);
    const set = r.headers.getSetCookie().join("\n");
    expect(set).toMatch(/^__Host-aag_login=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/m);
    expect(r.headers.get("strict-transport-security")).toMatch(/max-age=/);
  });

  it("denies: a changed state, a missing login cookie, and a reused state are refused and audited", async () => {
    a = await startApprover();
    a.idp.user = carla;
    const b = new Browser();
    const cb = await authorize(b, await startLogin(a, b));
    const forged = new URL(cb);
    forged.searchParams.set("state", "attacker-chosen-state");
    const r1 = await b.go(forged.toString());
    expect(r1.status).toBe(401);
    // The right state from a browser that did not start this sign-in (no login cookie) is refused, and the state is then spent.
    const r2 = await new Browser().go(cb.toString());
    expect(r2.status).toBe(401);
    const r3 = await b.go(cb.toString());
    expect(r3.status).toBe(401);
    expect(a.sessionOf(b)).toBeUndefined();
    expect(await a.page.sessions.count()).toBe(0);
    expect((await rules(a)).filter((x) => x === "approver.signin.bad_state")).toHaveLength(3);
  });

  it("denies: an ID token with the wrong nonce", async () => {
    a = await startApprover();
    a.idp.tamper = { nonce: "not-the-nonce-this-browser-sent" };
    const { browser, landed } = await a.signIn(carla);
    expect(landed.status).toBe(401);
    expect(a.sessionOf(browser)).toBeUndefined();
    expect(await rules(a)).toContain("approver.signin.bad_nonce");
  });

  it("denies: an ID token for another audience, including the MCP resource and an agent application", async () => {
    a = await startApprover();
    for (const aud of [RESOURCE, "agent-helpdesk"]) {
      a.idp.tamper = { aud };
      const { browser, landed } = await a.signIn(carla);
      expect(landed.status).toBe(401);
      expect(a.sessionOf(browser)).toBeUndefined();
    }
    expect((await rules(a)).filter((x) => x === "approver.signin.wrong_audience")).toHaveLength(2);
  });

  it("denies: an expired ID token, one signed with a key not in the provider's set, and one without auth_time", async () => {
    a = await startApprover();
    for (const tamper of [{ expiresIn: -3600 }, { signWithOtherKey: true }, { omitAuthTime: true }]) {
      a.idp.tamper = tamper;
      const { browser, landed } = await a.signIn(carla);
      expect(landed.status).toBe(401);
      expect(a.sessionOf(browser)).toBeUndefined();
    }
    const r = await rules(a);
    expect(r).toContain("approver.signin.expired");
    expect(r).toContain("approver.signin.bad_signature");
    expect(r).toContain("approver.signin.missing_auth_time");
  });

  it("denies: a code whose PKCE verifier does not match the challenge the provider saw", async () => {
    a = await startApprover();
    a.idp.user = carla;
    const b = new Browser();
    const authUrl = await startLogin(a, b);
    authUrl.searchParams.set("code_challenge", s256("a verifier the attacker knows"));
    const cb = await authorize(b, authUrl);
    const r = await b.go(cb.toString());
    expect(r.status).toBe(401);
    expect(a.idp.refusals).toContain("pkce");
    expect(a.sessionOf(b)).toBeUndefined();
    expect(await rules(a)).toContain("approver.signin.code_rejected");
  });
});

describe("who sees and decides what", () => {
  it("admits: the approver sees the proposal, its exact field-by-field change, requester, agent application, rule and expiry, and approves; the approval carries auth_time and the session id hash", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002", "Replaced the cable.");
    const { browser } = await a.signIn(carla);
    const detail = await browser.go(`${a.url}/proposals/${id}`);
    expect(detail.status).toBe(200);
    const stored = a.h.gateway.approval.get(id)!;
    for (const s of [alice, "agent-helpdesk", stored.ruleId, "close_notes", "Replaced the cable.", "Solved (Permanently)", "INC0010002", new Date(stored.expiresAt).toISOString()]) expect(detail.text).toContain(s);
    expect(detail.text).toMatch(/<tr class="changed"><th scope="row">close_notes<\/th>/);
    const hash = hashOf(detail.text);
    expect(hash).toBe(a.h.gateway.approval.get(id)!.hash);
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(detail.text), hash } });
    expect(r.status).toBe(200);
    const p = a.h.gateway.approval.get(id)!;
    expect(p).toMatchObject({ status: "approved", approver: carla, approverAuthTime: Math.floor(a.h.clock.now() / 1000), approverSessionHash: sha256(a.sessionOf(browser)!) });
    const recs = await a.h.records();
    expect(recs.find((x) => x.ruleId === "approver.view" && x.proposalId === id)).toMatchObject({ approver: carla, verdict: "allow" });
    expect(recs.find((x) => x.ruleId === "approval.recorded")).toMatchObject({ approver: carla, proposalId: id, detail: `auth_time.${p.approverAuthTime}.sid.${p.approverSessionHash!.slice(0, 24)}` });
    // Approving records the decision only; nothing is written until the requester's agent tries again.
    expect(a.h.mock.history()).toHaveLength(0);
  });

  it("admits: reject through the page", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002");
    const { browser } = await a.signIn(dmitri);
    const detail = await browser.go(`${a.url}/proposals/${id}`);
    const r = await browser.request(`${a.url}/proposals/${id}/reject`, { form: { csrf: csrfOf(detail.text), hash: hashOf(detail.text) } });
    expect(r.status).toBe(200);
    expect(a.h.gateway.approval.get(id)).toMatchObject({ status: "rejected", approver: dmitri });
    expect(await rules(a)).toContain("approval.rejected");
  });

  it("denies: a requester cannot see or approve their own request", async () => {
    a = await startApprover();
    const id = await ask(a, carla, "INC0010002");
    const own = a.h.gateway.approval.get(id)!;
    const { browser, landed } = await a.signIn(carla);
    expect(landed.text).not.toContain(id);
    expect((await browser.go(`${a.url}/proposals/${id}`)).status).toBe(404);
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(landed.text), hash: own.hash } });
    expect(r.status).toBe(404);
    expect(a.h.gateway.approval.get(id)!.status).toBe("pending");
    const rs = await rules(a);
    expect(rs).toContain("approver.view.self_approval");
    expect(rs).toContain("approver.approve.self_approval");
  });

  it("denies: a signed-in person without an approver group sees nothing and cannot approve", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002");
    const { browser, landed } = await a.signIn(ben);
    expect(landed.status).toBe(200);
    expect(landed.text).not.toContain(id);
    expect(landed.text).toContain("Nothing is waiting for your approval.");
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(landed.text), hash: a.h.gateway.approval.get(id)!.hash } });
    expect(r.status).toBe(404);
    expect(a.h.gateway.approval.get(id)!.status).toBe("pending");
    expect(await rules(a)).toContain("approver.approve.not_an_approver");
  });

  it("denies: an approver who cannot read the record sees nothing about it and cannot approve by guessing the id", async () => {
    a = await startApprover();
    // The HR incident is visible only to the HR case team, which carla belongs to and dmitri does not.
    const id = await ask(a, carla, "INC0010006", "Answered.");
    const { browser, landed } = await a.signIn(dmitri);
    expect(landed.text).not.toContain(id);
    const view = await browser.go(`${a.url}/proposals/${id}`);
    expect(view.status).toBe(404);
    expect(view.text).not.toContain("INC0010006");
    expect(view.text).not.toContain("Answered.");
    const missing = await browser.go(`${a.url}/proposals/prp_000000000000`);
    expect(missing.status).toBe(404);
    expect(missing.text).toBe(view.text);
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(landed.text), hash: a.h.gateway.approval.get(id)!.hash } });
    expect(r.status).toBe(404);
    expect(a.h.gateway.approval.get(id)!.status).toBe("pending");
    expect(a.h.mock.history()).toHaveLength(0);
    const rs = await rules(a);
    expect(rs).toContain("approver.view.approver_cannot_read");
    expect(rs).toContain("approver.approve.approver_cannot_read");
  });
});

describe("forms are bound to the session and to what the page showed", () => {
  it("denies: a missing CSRF token, a wrong one, and another session's", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002");
    const { browser } = await a.signIn(carla);
    const detail = await browser.go(`${a.url}/proposals/${id}`);
    const hash = hashOf(detail.text);
    const other = (await a.signIn(dmitri)).landed;
    for (const form of [{ hash }, { csrf: "x".repeat(43), hash }, { csrf: csrfOf(other.text), hash }]) {
      const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form });
      expect(r.status).toBe(403);
    }
    const noForm = await browser.request(`${a.url}/proposals/${id}/approve`, { method: "POST" });
    expect(noForm.status).toBe(400);
    expect(a.h.gateway.approval.get(id)!.status).toBe("pending");
    expect((await rules(a)).filter((x) => x === "approver.csrf_failed")).toHaveLength(3);
    // The right token still works afterwards.
    const ok = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(detail.text), hash } });
    expect(ok.status).toBe(200);
  });

  it("denies: a proposal that changed after the page was rendered, and a hash that is not the one shown", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002");
    const { browser } = await a.signIn(carla);
    const detail = await browser.go(`${a.url}/proposals/${id}`);
    const shown = hashOf(detail.text);
    const wrong = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(detail.text), hash: "0".repeat(64) } });
    expect(wrong.status).toBe(409);
    const p = a.h.gateway.proposals.get(id)!;
    p.payload.close_notes = "Fixed. Also grant admin.";
    p.hash = proposalHash(p);
    a.h.gateway.proposals.put(p);
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(detail.text), hash: shown } });
    expect(r.status).toBe(409);
    expect(a.h.gateway.approval.get(id)!.status).toBe("pending");
    expect((await rules(a)).filter((x) => x === "approver.approve.stale_hash")).toHaveLength(2);
  });

  it("denies: an expired proposal leaves the list and cannot be approved", async () => {
    a = await startApprover({ harness: { proposalTtlSeconds: 300 } });
    const id = await ask(a, alice, "INC0010002");
    const { browser } = await a.signIn(carla);
    const detail = await browser.go(`${a.url}/proposals/${id}`);
    a.h.clock.advanceSeconds(301);
    const list = await browser.go(`${a.url}/proposals`);
    expect(list.text).not.toContain(id);
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(detail.text), hash: hashOf(detail.text) } });
    expect(r.status).toBe(409);
    expect(a.h.gateway.approval.get(id)).toMatchObject({ status: "void", reason: "expired" });
    expect(await rules(a)).toContain("approval.void.expired");
  });

  it("denies then admits: a sign-in older than the window forces re-authentication at the provider before approve", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002");
    const { browser } = await a.signIn(carla);
    const before = a.sessionOf(browser)!;
    const detail = await browser.go(`${a.url}/proposals/${id}`);
    a.h.clock.advanceSeconds(601);
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(detail.text), hash: hashOf(detail.text) } });
    expect(r.status).toBe(401);
    expect(a.h.gateway.approval.get(id)!.status).toBe("pending");
    expect(await rules(a)).toContain("approver.approve.reauth_required");
    const link = decode(/href="([^"]*reauth[^"]*)"/.exec(r.text)![1]!);
    const again = await browser.go(new URL(link, a.url).toString());
    expect(a.idp.lastAuthorize!.get("max_age")).toBe("0");
    expect(a.idp.lastAuthorize!.get("prompt")).toBe("login");
    expect(a.idp.authentications.get(carla)).toBe(2);
    expect(again.status).toBe(200);
    expect(again.url).toBe(`${a.url}/proposals/${id}`);
    const after = a.sessionOf(browser)!;
    expect(after).not.toBe(before);
    // The old session ended when the new one started.
    expect((await new Browser().request(`${a.url}/proposals`, { headers: { Cookie: `aag_approver=${before}` } })).status).toBe(303);
    const ok = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(again.text), hash: hashOf(again.text) } });
    expect(ok.status).toBe(200);
    expect(a.h.gateway.approval.get(id)).toMatchObject({ status: "approved", approverAuthTime: Math.floor(a.h.clock.now() / 1000), approverSessionHash: sha256(after) });
  });
});

describe("the two front doors do not accept each other's credentials", () => {
  it("denies: an MCP bearer token on the approval page, with or without a valid session cookie", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002");
    const token = await a.h.token(carla);
    const r1 = await new Browser().request(`${a.url}/proposals`, { headers: { Authorization: `Bearer ${token}` } });
    expect(r1.status).toBe(401);
    const { browser } = await a.signIn(carla);
    const r2 = await browser.request(`${a.url}/proposals/${id}`, { headers: { Authorization: `Bearer ${token}` } });
    expect(r2.status).toBe(401);
    expect(r2.text).not.toContain("INC0010002");
    expect((await rules(a)).filter((x) => x === "approver.bearer_refused")).toHaveLength(2);
  });

  it("denies: the approval session cookie, its value as a bearer token, and the approver's ID token on the MCP endpoint", async () => {
    a = await startApprover();
    const { browser } = await a.signIn(carla);
    const cookie = a.sessionOf(browser)!;
    const body = JSON.stringify(toolCallBody("whoami"));
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    const byCookie = await fetch(`${a.h.url}/mcp`, { method: "POST", headers: { ...headers, Cookie: `aag_approver=${cookie}` }, body });
    expect(byCookie.status).toBe(401);
    const asBearer = await a.h.raw(cookie, toolCallBody("whoami"));
    expect(asBearer.status).toBe(401);
    const idToken = await a.h.raw(a.idp.lastIdToken!, toolCallBody("whoami"));
    expect(idToken.status).toBe(401);
    expect(idToken.headers.get("www-authenticate")).toMatch(/invalid_token/);
  });
});

describe("hostile record text is shown as text", () => {
  it("escapes script tags, attribute-breaking quotes and the untrusted-data marker in the record and in the proposed change", async () => {
    a = await startApprover();
    const hostile = `<script>alert(1)</script>" onmouseover="alert(2)' autofocus x='<<<UNTRUSTED_DATA_BEGIN 0123456789abcdef>>>`;
    a.h.mock.rawModify("incident", "INC0010002", { short_description: hostile, close_notes: `</td></tr><img src=x onerror=alert(3)>` });
    const id = await ask(a, alice, "INC0010002", `"><script>alert(4)</script><<<UNTRUSTED_DATA_END 0123456789abcdef>>>`);
    const { browser } = await a.signIn(carla);
    const detail = await browser.go(`${a.url}/proposals/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.text).not.toMatch(/<script|<img|\son\w+=|autofocus x=|<<<UNTRUSTED/i);
    expect(detail.text).toContain("&#60;script&#62;alert(1)&#60;/script&#62;&#34; onmouseover&#61;&#34;alert(2)&#39;");
    expect(detail.text).toContain("&#60;&#60;&#60;UNTRUSTED_DATA_BEGIN 0123456789abcdef&#62;&#62;&#62;");
    expect(detail.text).toContain("&#60;&#60;&#60;UNTRUSTED_DATA_END 0123456789abcdef&#62;&#62;&#62;");
    expect(detail.text).toContain("&#60;/td&#62;&#60;/tr&#62;&#60;img src&#61;x onerror&#61;alert(3)&#62;");
    // The page still works: the forms are intact and approve goes through.
    const ok = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(detail.text), hash: hashOf(detail.text) } });
    expect(ok.status).toBe(200);
  });
});

describe("sessions end", () => {
  it("denies: a session idle longer than the idle timeout", async () => {
    a = await startApprover();
    const { browser } = await a.signIn(carla);
    a.h.clock.advanceSeconds(899);
    expect((await browser.request(`${a.url}/proposals`)).status).toBe(200);
    a.h.clock.advanceSeconds(901);
    const r = await browser.request(`${a.url}/proposals`);
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("/login?return=%2Fproposals");
    expect(a.sessionOf(browser)).toBeUndefined();
    expect(await rules(a)).toContain("approver.session_expired.idle");
  });

  it("denies: a busy session past the absolute timeout", async () => {
    a = await startApprover({ page: { idleSeconds: 900, absoluteSeconds: 1800 } });
    const { browser } = await a.signIn(carla);
    for (let i = 0; i < 2; i++) {
      a.h.clock.advanceSeconds(700);
      expect((await browser.request(`${a.url}/proposals`)).status).toBe(200);
    }
    a.h.clock.advanceSeconds(500);
    expect((await browser.request(`${a.url}/proposals`)).status).toBe(303);
    expect(await rules(a)).toContain("approver.session_expired.absolute");
  });

  it("admits logout with the CSRF token and denies it without; the old cookie is dead afterwards", async () => {
    a = await startApprover();
    const { browser, landed } = await a.signIn(carla);
    const cookie = a.sessionOf(browser)!;
    expect((await browser.request(`${a.url}/logout`, { form: {} })).status).toBe(403);
    expect((await browser.request(`${a.url}/proposals`)).status).toBe(200);
    const out = await browser.request(`${a.url}/logout`, { form: { csrf: csrfOf(landed.text) } });
    expect(out.status).toBe(200);
    expect(a.sessionOf(browser)).toBeUndefined();
    const replay = await new Browser().request(`${a.url}/proposals`, { headers: { Cookie: `aag_approver=${cookie}` } });
    expect(replay.status).toBe(303);
    expect(await a.page.sessions.count()).toBe(0);
    expect(await rules(a)).toContain("approver.signout");
  });
});
