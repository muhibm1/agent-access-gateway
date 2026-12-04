import { createLocalJWKSet } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { createApprover } from "../src/approver/server.js";
import { FileAuditSink } from "../src/audit.js";
import { createGateway } from "../src/gateway.js";
import { Logger } from "../src/log.js";
import { openDatabase } from "../src/store/db.js";
import { sharedStores } from "../src/store/postgres.js";
import { APPROVER_CLIENT, type ApproverHarness, Browser, csrfOf, hashOf, startApprover } from "./approver-harness.js";
import { ALLOWED_APPS, ISSUER, PEOPLE, RESOURCE, signToken, type Store, testKeys } from "./helpers.js";

const { alice, carla, dmitri } = PEOPLE;
let a: ApproverHarness | undefined;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  await a?.close();
  a = undefined;
});

/** Has a person's agent ask to resolve an incident and returns the proposal id. */
async function ask(x: ApproverHarness, person: string, number: string): Promise<string> {
  const r = await x.h.call(person, "resolve_incident", { number, close_code: "Solved (Permanently)", close_notes: "Fixed." });
  expect(r.meta).toMatchObject({ verdict: "ask", status: "pending_approval" });
  return r.meta.proposal_id as string;
}

/** The audit rule ids written so far. */
async function rules(x: ApproverHarness): Promise<string[]> {
  return (await x.h.records()).map((r) => r.ruleId ?? "");
}

/** Signs a person in and opens a proposal, returning the browser and the form fields the page showed. */
async function openProposal(x: ApproverHarness, person: string, id: string): Promise<{ browser: Browser; form: Record<string, string> }> {
  const { browser } = await x.signIn(person);
  const detail = await browser.go(`${x.url}/proposals/${id}`);
  expect(detail.status).toBe(200);
  return { browser, form: { csrf: csrfOf(detail.text), hash: hashOf(detail.text) } };
}

describe("failed sign-ins on the approval page are rate limited", () => {
  for (const store of ["memory", "postgres"] as Store[]) {
    it(`denies (${store} store): past the allowance a source gets 429 with Retry-After, audited once, for bad callbacks and bearer tokens alike`, async () => {
      a = await startApprover({ harness: { store } });
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) statuses.push((await new Browser().request(`${a.url}/callback?state=forged-${i}&code=x`)).status);
      for (let i = 0; i < 4; i++) statuses.push((await new Browser().request(`${a.url}/proposals`, { headers: { Authorization: "Bearer not-for-this-page" } })).status);
      expect(statuses).toEqual(Array(10).fill(401));
      const over = await new Browser().request(`${a.url}/callback?state=forged-x&code=x`);
      expect(over.status).toBe(429);
      expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await new Browser().request(`${a.url}/callback?state=forged-y&code=x`)).status).toBe(429);
      const r = await rules(a);
      expect(r.filter((x) => x === "approver.signin.bad_state")).toHaveLength(6);
      expect(r.filter((x) => x === "approver.bearer_refused")).toHaveLength(4);
      expect(r.filter((x) => x === "approver.signin.rate_limited")).toHaveLength(1);
      // After the window the source may try again.
      a.h.clock.advanceSeconds(61);
      expect((await new Browser().request(`${a.url}/callback?state=forged-z&code=x`)).status).toBe(401);
    });
  }
});

describe("the approver's groups are asked of the provider again at approve time", () => {
  it("denies: an approver removed from the approver group after signing in cannot approve", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002");
    const { browser, form } = await openProposal(a, carla, id);
    a.idp.groups[carla] = ["service-desk-alpha"];
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form });
    expect(r.status).toBe(403);
    expect(a.h.gateway.approval.get(id)!.status).toBe("pending");
    expect(await rules(a)).toContain("approver.approve.not_an_approver");
    // The question went to the provider with the approver's own access token from sign-in.
    expect(a.idp.userinfoCalls.at(-1)).toBe(a.idp.lastAccessToken);
  });

  it("denies: when the provider cannot answer, approve is refused and nothing is recorded as approved", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002");
    const { browser, form } = await openProposal(a, carla, id);
    a.idp.userinfoDown = true;
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form });
    expect(r.status).toBe(401);
    expect(r.text).toMatch(/reauth(=|&#61;)1/);
    expect(a.h.gateway.approval.get(id)!.status).toBe("pending");
    expect(await rules(a)).toContain("approver.approve.groups_unverified");
  });

  it("admits: the groups the provider reports now are the ones the approval is recorded with", async () => {
    a = await startApprover();
    const id = await ask(a, alice, "INC0010002");
    const { browser, form } = await openProposal(a, carla, id);
    a.idp.groups[carla] = ["team-managers"];
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form });
    expect(r.status).toBe(200);
    expect(a.h.gateway.approval.get(id)).toMatchObject({ status: "approved", approver: carla });
    expect(a.idp.userinfoCalls).toHaveLength(1);
  });
});

describe("the approval page with token exchange", () => {
  it("admits and denies by the approver's own exchanged token: the read check uses the token the approver signed in with", async () => {
    a = await startApprover({
      harness: { backend: "exchange", noApprovalContext: true },
      // The company provider issues each approver an access token the token endpoint accepts as a subject token.
      idp: { accessToken: (sub) => signToken(a!.h.clock, { sub, expiresIn: 3600 }) },
    });
    const tokens = a.h.idp!;
    // Admits: alice's request, read and approved by carla through ServiceNow with carla's exchanged token.
    const id = await ask(a, alice, "INC0010002");
    let from = tokens.requests.length;
    const { browser, form } = await openProposal(a, carla, id);
    const carlaToken = a.idp.lastAccessToken!;
    const r = await browser.request(`${a.url}/proposals/${id}/approve`, { form });
    expect(r.status).toBe(200);
    expect(a.h.gateway.approval.get(id)).toMatchObject({ status: "approved", approver: carla });
    const carlaExchanges = tokens.requests.slice(from);
    expect(carlaExchanges.length).toBeGreaterThan(0);
    for (const f of carlaExchanges) expect(f.form.subject_token).toBe(carlaToken);

    // Denies: the HR incident is readable by carla (the requester) but not by dmitri; dmitri's own token says so.
    const hr = await ask(a, carla, "INC0010006");
    from = tokens.requests.length;
    const d = await a.signIn(dmitri);
    const dmitriToken = a.idp.lastAccessToken!;
    expect(d.landed.text).not.toContain(hr);
    const view = await d.browser.go(`${a.url}/proposals/${hr}`);
    expect(view.status).toBe(404);
    const dmitriExchanges = tokens.requests.slice(from);
    expect(dmitriExchanges.length).toBeGreaterThan(0);
    for (const f of dmitriExchanges) expect(f.form.subject_token).toBe(dmitriToken);
    expect(await rules(a)).toContain("approver.view.approver_cannot_read");
  });
});

describe("approval sessions in Postgres", () => {
  it("a signed-in approver keeps their session, and can still approve, after the page process restarts", async () => {
    a = await startApprover({ harness: { store: "postgres" } });
    const id = await ask(a, alice, "INC0010002");
    const { browser, form } = await openProposal(a, carla, id);
    const cookie = a.sessionOf(browser)!;
    await a.page.close();

    // A new page process: its own pool, gateway and listener, on the same database and audit file.
    const keys = await testKeys();
    const db = await openDatabase({ connectionString: a.h.database!.test.url, max: 4 });
    cleanup.push(() => db.close());
    const gw = createGateway({
      issuer: ISSUER, resource: RESOURCE, allowedAgentApps: ALLOWED_APPS, keys: createLocalJWKSet(keys.jwks),
      auditSink: new FileAuditSink(a.h.auditPath), servicenow: a.h.mock, clock: a.h.clock, logger: new Logger(() => undefined),
      shared: sharedStores(db, a.h.clock),
    });
    const page = createApprover(gw, {
      oidc: { issuer: a.idp.issuer, ...APPROVER_CLIENT, authorizationEndpoint: a.idp.authorizationEndpoint, tokenEndpoint: a.idp.tokenEndpoint, userinfoEndpoint: a.idp.userinfoEndpoint, keys: a.idp.keys },
      secureCookies: false,
    });
    const { url } = await page.listen(0);
    cleanup.push(() => page.close());
    const b2 = new Browser();
    const headers = { Cookie: `aag_approver=${cookie}` };
    const detail = await b2.request(`${url}/proposals/${id}`, { headers });
    expect(detail.status).toBe(200);
    expect(csrfOf(detail.text)).toBe(form.csrf);
    // The sealed access token survived too: the groups re-check at approve time works without signing in again.
    const r = await b2.request(`${url}/proposals/${id}/approve`, { form, headers });
    expect(r.status).toBe(200);
    expect((await gw.approval.load(id))).toMatchObject({ status: "approved", approver: carla });
    expect(a.idp.userinfoCalls.at(-1)).toBe(a.idp.lastAccessToken);
  });
});
