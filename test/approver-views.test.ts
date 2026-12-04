import { createLocalJWKSet } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { createApprover } from "../src/approver/server.js";
import { FileAuditSink } from "../src/audit.js";
import { createGateway } from "../src/gateway.js";
import { Logger } from "../src/log.js";
import { openDatabase } from "../src/store/db.js";
import { sharedStores } from "../src/store/postgres.js";
import { APPROVER_CLIENT, type ApproverHarness, Browser, startApprover } from "./approver-harness.js";
import { ALLOWED_APPS, ISSUER, PEOPLE, RESOURCE, testKeys } from "./helpers.js";

const { alice, carla } = PEOPLE;
let a: ApproverHarness | undefined;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  await a?.close();
  a = undefined;
});

/** Has alice's agent ask to resolve an incident and returns the proposal id. */
async function ask(x: ApproverHarness): Promise<string> {
  const r = await x.h.call(alice, "resolve_incident", { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." });
  return r.meta.proposal_id as string;
}

/** The audit rule ids written so far. */
async function rules(x: ApproverHarness): Promise<string[]> {
  return (await x.h.records()).map((r) => r.ruleId ?? "");
}

describe("the list and proposal pages re-check the approver's groups with the provider", () => {
  it("admits: within the re-check window after sign-in the page uses the groups just confirmed, without asking again", async () => {
    a = await startApprover();
    const id = await ask(a);
    const { browser, landed } = await a.signIn(carla);
    expect(landed.text).toContain(id);
    expect((await browser.go(`${a.url}/proposals/${id}`)).status).toBe(200);
    expect(a.idp.userinfoCalls).toHaveLength(0);
  });

  it("admits: after the window the provider is asked again and an approver who still holds the group sees the proposal", async () => {
    a = await startApprover();
    const id = await ask(a);
    const { browser } = await a.signIn(carla);
    a.h.clock.advanceSeconds(61);
    const list = await browser.go(`${a.url}/proposals`);
    expect(list.text).toContain(id);
    expect(a.idp.userinfoCalls).toEqual([a.idp.lastAccessToken]);
    // The answer is kept: the next view inside the window does not ask again.
    expect((await browser.go(`${a.url}/proposals/${id}`)).status).toBe(200);
    expect(a.idp.userinfoCalls).toHaveLength(1);
  });

  it("denies: an approver removed from the group after signing in stops seeing the proposal on the list and on its own page", async () => {
    a = await startApprover();
    const id = await ask(a);
    const { browser } = await a.signIn(carla);
    a.idp.groups[carla] = ["service-desk-alpha"];
    a.h.clock.advanceSeconds(61);
    const list = await browser.go(`${a.url}/proposals`);
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(id);
    a.h.clock.advanceSeconds(61);
    const detail = await browser.go(`${a.url}/proposals/${id}`);
    expect(detail.status).toBe(404);
    expect(await rules(a)).toContain("approver.view.not_an_approver");
  });

  it("denies: when the provider cannot answer after the window, no proposal is shown and the approver is sent to sign in again", async () => {
    a = await startApprover();
    const id = await ask(a);
    const { browser } = await a.signIn(carla);
    a.idp.userinfoDown = true;
    a.h.clock.advanceSeconds(61);
    const list = await browser.request(`${a.url}/proposals`);
    expect(list.status).toBe(401);
    expect(list.text).not.toContain(id);
    expect(list.text).toMatch(/reauth(=|&#61;)1/);
    const detail = await browser.request(`${a.url}/proposals/${id}`);
    expect(detail.status).toBe(401);
    expect(detail.text).not.toContain("INC0010002");
    expect((await rules(a)).filter((r) => r === "approver.view.groups_unverified")).toHaveLength(2);
  });
});

describe("sign-ins in progress are kept in Postgres, once only, with a short expiry", () => {
  /** Starts a second page process on the same database that answers at the same public address as the first. */
  async function secondPage(x: ApproverHarness): Promise<string> {
    const keys = await testKeys();
    const db = await openDatabase({ connectionString: x.h.database!.test.url, max: 4 });
    cleanup.push(() => db.close());
    const gw = createGateway({
      issuer: ISSUER, resource: RESOURCE, allowedAgentApps: ALLOWED_APPS, keys: createLocalJWKSet(keys.jwks),
      auditSink: new FileAuditSink(x.h.auditPath), servicenow: x.h.mock, clock: x.h.clock, logger: new Logger(() => undefined),
      shared: sharedStores(db, x.h.clock),
    });
    const page = createApprover(gw, {
      oidc: { issuer: x.idp.issuer, ...APPROVER_CLIENT, authorizationEndpoint: x.idp.authorizationEndpoint, tokenEndpoint: x.idp.tokenEndpoint, userinfoEndpoint: x.idp.userinfoEndpoint, keys: x.idp.keys },
      secureCookies: false, publicUrl: x.url,
    });
    const { url } = await page.listen(0);
    cleanup.push(() => page.close());
    return url;
  }

  /** Starts a sign-in at the first page and returns the callback address the provider sends the browser to. */
  async function startSignIn(x: ApproverHarness, b: Browser): Promise<URL> {
    x.idp.user = carla;
    const start = await b.request(`${x.url}/login`);
    const back = await b.request(start.headers.get("location")!);
    return new URL(back.headers.get("location")!);
  }

  it("admits: a sign-in started at one page process finishes at another, and the stored row holds neither the state nor the nonce", async () => {
    a = await startApprover({ harness: { store: "postgres" } });
    const id = await ask(a);
    const other = await secondPage(a);
    const b = new Browser();
    const cb = await startSignIn(a, b);
    const db = a.h.database!.db;
    const stored = (await db.pool.query<{ state_hash: string; sealed: string }>("SELECT state_hash, sealed FROM pending_logins")).rows;
    expect(stored).toHaveLength(1);
    const state = cb.searchParams.get("state")!;
    const nonce = a.idp.lastAuthorize!.get("nonce")!;
    for (const v of [stored[0]!.state_hash, stored[0]!.sealed]) { expect(v).not.toContain(state); expect(v).not.toContain(nonce); }
    // The browser's login cookie was set for the first page's address; send it to the second process explicitly.
    const loginCookie = b.cookie(a.url, "aag_login")!;
    const done = await b.request(`${other}/callback${cb.search}`, { headers: { Cookie: `aag_login=${loginCookie}` } });
    expect(done.status).toBe(200);
    const session = done.headers.getSetCookie().find((c) => c.startsWith("aag_approver="))!.split(";")[0]!;
    const list = await b.request(`${other}/proposals`, { headers: { Cookie: session } });
    expect(list.text).toContain(id);
    expect((await db.pool.query("SELECT 1 FROM pending_logins")).rowCount).toBe(0);
  });

  it("denies: the same callback used twice, at either process, and a sign-in that waited past its expiry", async () => {
    a = await startApprover({ harness: { store: "postgres" } });
    const other = await secondPage(a);
    const b = new Browser();
    const cb = await startSignIn(a, b);
    const cookie = { Cookie: `aag_login=${b.cookie(a.url, "aag_login")!}` };
    expect((await b.request(`${other}/callback${cb.search}`, { headers: cookie })).status).toBe(200);
    expect((await b.request(`${other}/callback${cb.search}`, { headers: cookie })).status).toBe(401);
    expect((await b.request(`${a.url}/callback${cb.search}`, { headers: cookie })).status).toBe(401);

    const b2 = new Browser();
    const late = await startSignIn(a, b2);
    a.h.clock.advanceSeconds(601);
    expect((await b2.request(late.toString())).status).toBe(401);
    const r = await rules(a);
    expect(r.filter((x) => x === "approver.signin.bad_state")).toHaveLength(2);
    expect(r).toContain("approver.signin.login_expired");
  });
});
