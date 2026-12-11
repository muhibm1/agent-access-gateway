import { afterEach, describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { makeCredential } from "../src/identity/types.js";
import { ServiceNowError } from "../src/servicenow/client.js";
import { MockServiceNow } from "../src/servicenow/mock/instance.js";
import {
  RestServiceNowClient,
  ServiceNowForbiddenError,
  ServiceNowNotFoundError,
  ServiceNowNotKeptError,
  impactUrgencyFor,
  SHIPPED_PRIORITY_LOOKUP,
  ServiceNowRateLimitedError,
  ServiceNowUnauthorizedError,
  ServiceNowUnavailableError,
} from "../src/servicenow/rest.js";
import { FakeServiceNowHttp } from "./fakes/servicenow-http.js";
import { PEOPLE, startHarness, type Harness } from "./helpers.js";

const { alice, ben, tomas } = PEOPLE;

interface World { clock: ManualClock; mock: MockServiceNow; fake: FakeServiceNowHttp; client: RestServiceNowClient; as(user: string): ReturnType<typeof makeCredential> }
const open: Array<() => Promise<void>> = [];
let h: Harness | undefined;
afterEach(async () => {
  for (const c of open.splice(0)) await c();
  await h?.close();
  h = undefined;
});

/** A fake backed by a fresh mock, with a client pointed at it. */
async function world(opts: { timeoutMs?: number; writeTimeoutMs?: number; maxRetryAfterSeconds?: number; history?: boolean } = {}): Promise<World> {
  const clock = new ManualClock();
  const mock = new MockServiceNow(clock);
  const fake = await FakeServiceNowHttp.start(mock);
  open.push(() => fake.close());
  const client = new RestServiceNowClient({
    baseUrl: fake.url, allowInsecureHttp: true, clock,
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.writeTimeoutMs ? { writeTimeoutMs: opts.writeTimeoutMs } : {}),
    ...(opts.maxRetryAfterSeconds ? { maxRetryAfterSeconds: opts.maxRetryAfterSeconds } : {}),
    ...(opts.history === false ? {} : { historyTable: "sys_audit" }),
  });
  return { clock, mock, fake, client, as: (u) => makeCredential(u, fake.issueToken(u), null) };
}

/** Runs a promise that is expected to fail and returns the error. */
async function failure(p: Promise<unknown>): Promise<Error> {
  try { await p; } catch (e) { return e as Error; }
  throw new Error("expected a failure");
}

describe("REST client: the person's own token, and nothing else", () => {
  it("each person reads exactly what the mock shows that person, as that person's own token", async () => {
    const w = await world();
    for (const p of [alice, tomas]) {
      const got = await w.client.query(w.as(p), "incident", { limit: 100 });
      expect(got.map((r) => r.number)).toEqual(w.mock.directView(p, "incident").map((r) => r.number));
    }
    expect(w.fake.requests.every((r) => /^Bearer snow_[A-Za-z0-9_-]+$/.test(r.authorization ?? ""))).toBe(true);
    expect(new Set(w.fake.requests.map((r) => r.authorization)).size).toBe(2);
  });

  it("an identity with no bearer token is refused before any request is made", async () => {
    const w = await world();
    const err = await failure(w.client.query({ subject: alice }, "incident", {}));
    expect(err).toBeInstanceOf(ServiceNowUnauthorizedError);
    expect(w.fake.requests).toHaveLength(0);
  });

  it("the gateway never sends the signed-in token to ServiceNow: every request carries only a ServiceNow token", async () => {
    h = await startHarness({ backend: "rest" });
    await h.call(alice, "search_incidents", { scope: "company" });
    await h.call(alice, "add_work_note", { number: "INC0010001", note: "hello" });
    await h.call(alice, "resolve_incident", { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." });
    await h.call(tomas, "get_incident", { number: "INC0010003" });
    expect(h.issued.length).toBeGreaterThan(1);
    const sent = h.fake!.requests;
    expect(sent.length).toBeGreaterThan(4);
    const wire = JSON.stringify(sent);
    for (const tok of h.issued) for (const part of [tok, ...tok.split(".")]) expect(wire.includes(part)).toBe(false);
    expect(wire).not.toMatch(/eyJ/);
    expect(sent.every((r) => /^Bearer snow_/.test(r.authorization ?? ""))).toBe(true);
  });

  it("a credential hides its token from JSON, enumeration and string conversion", () => {
    const c = makeCredential(alice, "snow_secret_value", 123);
    expect(JSON.stringify(c)).not.toContain("secret");
    expect(Object.keys(c)).not.toContain("bearerToken");
    expect(`${JSON.stringify({ c })}${String(c)}`).not.toContain("snow_secret_value");
    expect(c.bearerToken).toBe("snow_secret_value");
  });
});

describe("REST client: the Table API shape", () => {
  it("lists with sysparm_query, sysparm_fields, sysparm_limit, sysparm_offset and display_value=false", async () => {
    const w = await world();
    await w.client.query(w.as(alice), "incident", { where: { active: "true", assignment_group: "javascript:getMyGroups()" }, textContains: "vpn", limit: 3, offset: 1, fields: ["number", "state"] });
    const r = w.fake.requests[0]!;
    expect(r).toMatchObject({ method: "GET", path: "/api/now/table/incident" });
    expect(r.query).toMatchObject({
      sysparm_query: "active=true^assignment_group=javascript:getMyGroups()^short_descriptionLIKEvpn^ORdescriptionLIKEvpn",
      sysparm_limit: "3", sysparm_offset: "1", sysparm_fields: "number,state", sysparm_display_value: "false",
    });
  });

  it("sorts by sys_id when asked, so offset paging on a live instance neither skips nor repeats rows", async () => {
    const w = await world();
    await w.client.query(w.as(alice), "incident", { where: { active: "true" }, limit: 2, offset: 2, orderBySysId: true });
    expect(w.fake.requests[0]!.query).toMatchObject({ sysparm_query: "active=true^ORDERBYsys_id", sysparm_offset: "2" });
  });

  it("an update whose value the instance quietly replaced is an error naming the field, not a success", async () => {
    const w = await world();
    const real = globalThis.fetch;
    // Stands in for a business rule that works priority out from impact and urgency and ignores a priority sent directly.
    const ignoring: typeof fetch = async (input, init) => {
      const r = await real(input, init);
      if (init?.method !== "PATCH") return r;
      const body = (await r.json()) as { result: Record<string, string> };
      return new Response(JSON.stringify({ result: { ...body.result, priority: "4" } }), { status: r.status, headers: { "Content-Type": "application/json" } });
    };
    const client = new RestServiceNowClient({ baseUrl: w.fake.url, allowInsecureHttp: true, clock: w.clock, fetch: ignoring });
    const e = await failure(client.update(w.as(alice), "incident", "INC0010002", { priority: "2" }));
    expect(e).toBeInstanceOf(ServiceNowNotKeptError);
    expect((e as ServiceNowNotKeptError).fields).toEqual(["priority"]);
    expect((e as ServiceNowNotKeptError).status).toBe(422);
    // A work note is never echoed back and a group sent by name comes back as an id: neither counts as not kept.
    await expect(client.update(w.as(alice), "incident", "INC0010002", { work_notes: "Checked.", priority: "4" })).resolves.toBeDefined();
  });

  it("a priority change is sent as the impact and urgency that give it, keeping the impact where it can", async () => {
    const w = await world();
    const before = await w.client.get(w.as(alice), "incident", "INC0010002");
    const result = await w.client.update(w.as(alice), "incident", "INC0010002", { priority: "2" });
    const patch = w.fake.requests.find((r) => r.method === "PATCH")!;
    const body = JSON.parse(patch.body ?? "{}") as Record<string, string>;
    expect(body.priority).toBeUndefined();
    expect(Number(body.impact) + Number(body.urgency) - 1).toBe(2);
    expect(result.record.priority).toBe("2");
    expect(before.impact).toBe("3");
    expect(body).toMatchObject({ impact: "2", urgency: "1" });
  });

  it("works out impact and urgency from the instance's lookup, keeping the impact where it can", () => {
    for (const current of [undefined, "1", "2", "3", "9"]) {
      for (const p of ["1", "2", "3", "4"]) {
        const pair = impactUrgencyFor(p, current)!;
        expect(SHIPPED_PRIORITY_LOOKUP.find((r) => r.impact === pair.impact && r.urgency === pair.urgency)!.priority).toBe(p);
      }
      // The shipped lookup has no row for priority 5, so it cannot be set through impact and urgency.
      expect(impactUrgencyFor("5", current)).toBeNull();
    }
    expect(impactUrgencyFor("3", "1")).toEqual({ impact: "1", urgency: "3" });
    expect(impactUrgencyFor("3", "3")).toEqual({ impact: "3", urgency: "1" });
    expect(impactUrgencyFor("4", "3")).toEqual({ impact: "3", urgency: "2" });
    expect(impactUrgencyFor("1", "3")).toEqual({ impact: "1", urgency: "1" });
    expect(impactUrgencyFor("0")).toBeNull();
    // A customised lookup is followed.
    const custom = [{ impact: "3", urgency: "3", priority: "5" }];
    expect(impactUrgencyFor("5", "1", custom)).toEqual({ impact: "3", urgency: "3" });
  });

  it("a get by sys_id is a GET on the record path, and a get by number is a one-row query", async () => {
    const w = await world();
    const row = w.mock.directView(alice, "incident")[0]!;
    expect(await w.client.get(w.as(alice), "incident", row.sys_id!)).toEqual(row);
    expect(await w.client.get(w.as(alice), "incident", row.number!)).toEqual(row);
    expect(w.fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual([`GET /api/now/table/incident/${row.sys_id}`, "GET /api/now/table/incident"]);
    expect(w.fake.requests[1]!.query).toMatchObject({ sysparm_query: `number=${row.number}`, sysparm_limit: "1" });
  });

  it("create is a POST and update is a PATCH on the sys_id, with the correlation id in the correlation_id field", async () => {
    const w = await world();
    const made = await w.client.create(w.as(alice), "incident", { short_description: "Second monitor not detected" }, { correlationId: "req_1" });
    expect(made.record.number).toMatch(/^INC/);
    const upd = await w.client.update(w.as(alice), "incident", "INC0010001", { work_notes: "hello" }, { correlationId: "req_2" });
    const [post, lookup, patch] = w.fake.requests.filter((r) => r.path.startsWith("/api/now/table/incident"));
    expect(post).toMatchObject({ method: "POST", path: "/api/now/table/incident" });
    expect(JSON.parse(post!.body)).toEqual({ short_description: "Second monitor not detected", correlation_id: "req_1" });
    expect(lookup).toMatchObject({ method: "GET" });
    expect(patch).toMatchObject({ method: "PATCH", path: `/api/now/table/incident/${w.mock.rawRecord("incident", "INC0010001")!.sys_id}` });
    expect(JSON.parse(patch!.body)).toEqual({ work_notes: "hello", correlation_id: "req_2" });
    // The mock records the same id on the row and in its history, which is how the two sides line up.
    expect(w.mock.history().map((e) => [e.actor, e.correlationId, e.seq])).toEqual([[alice, "req_1", 1], [alice, "req_2", 2]]);
    expect(w.mock.rawRecord("incident", "INC0010001")!.correlation_id).toBe("req_2");
    expect([made.historySeq, upd.historySeq]).toEqual([1, 2]);
  });

  it("a lost write is found again by its correlation id, only for the person who made it", async () => {
    const w = await world();
    const made = await w.client.update(w.as(alice), "incident", "INC0010001", { work_notes: "x" }, { correlationId: "req_lost" });
    expect(await w.client.findWriteByCorrelation(w.as(alice), "req_lost")).toMatchObject({ record: { number: "INC0010001" }, historySeq: made.historySeq });
    expect(await w.client.findWriteByCorrelation(w.as(ben), "req_lost")).toBeNull();
    expect(await w.client.findWriteByCorrelation(w.as(alice), "req_never")).toBeNull();
    expect(await w.client.findWriteByCorrelation(w.as(alice), "bad id with spaces")).toBeNull();
  });

  it("without a history table the position is null and the write is found through the record's correlation_id", async () => {
    const w = await world({ history: false });
    const made = await w.client.update(w.as(alice), "incident", "INC0010001", { work_notes: "x" }, { correlationId: "req_plain" });
    expect(made.historySeq).toBeNull();
    expect(await w.client.findWriteByCorrelation(w.as(alice), "req_plain")).toMatchObject({ record: { number: "INC0010001" }, historySeq: null });
  });

  it("a caret in a search is escaped and still answered", async () => {
    const w = await world();
    expect(await w.client.query(w.as(alice), "incident", { textContains: "a^b^^c" })).toEqual([]);
    expect(w.fake.requests[0]!.query.sysparm_query).toBe("short_descriptionLIKEa^^b^^^^c^ORdescriptionLIKEa^^b^^^^c");
  });

  it("refuses a plain http or credentialed address unless told otherwise", () => {
    expect(() => new RestServiceNowClient({ baseUrl: "http://example.test" })).toThrow(/https/);
    expect(() => new RestServiceNowClient({ baseUrl: "https://user:pw@example.test" })).toThrow(/credentials/);
    expect(() => new RestServiceNowClient({ baseUrl: "https://example.test", historyTable: "bad name" })).toThrow(/history/);
  });
});

describe("REST client: errors are typed and never echo response bodies", () => {
  it("maps 401, 403 and 404 to typed errors with fixed messages", async () => {
    const w = await world();
    const bad = makeCredential(alice, "snow_not_issued", null);
    const e401 = await failure(w.client.query(bad, "incident", {}));
    expect(e401).toBeInstanceOf(ServiceNowUnauthorizedError);
    expect(e401).toMatchObject({ status: 401 });
    const e403 = await failure(w.client.create(w.as(tomas), "incident", { short_description: "x" }));
    expect(e403).toBeInstanceOf(ServiceNowForbiddenError);
    expect(e403).toMatchObject({ status: 403 });
    const e404 = await failure(w.client.get(w.as(alice), "incident", "INC0010005"));
    expect(e404).toBeInstanceOf(ServiceNowNotFoundError);
    expect(e404).toMatchObject({ status: 404 });
    const e404b = await failure(w.client.get(w.as(alice), "incident", "0".repeat(32)));
    expect(e404b).toBeInstanceOf(ServiceNowNotFoundError);
    for (const e of [e401, e403, e404, e404b]) {
      expect(e).toBeInstanceOf(ServiceNowError);
      expect(e.message).not.toMatch(/Authenticated|itil|No Record|fake|detail/i);
    }
  });

  it("a body full of record text and a token is not echoed for any 4xx", async () => {
    const w = await world();
    for (const status of [400, 401, 403, 404, 409, 422]) {
      w.fake.addFault({ when: () => true, respond: { status, body: { error: { message: "LEAK-TEXT Bearer abc.def.ghi", detail: "LEAK-DETAIL" } } } });
      const e = await failure(w.client.query(w.as(alice), "incident", {}));
      expect(e).toBeInstanceOf(ServiceNowError);
      expect((e as ServiceNowError).status).toBe(status);
      expect(`${e.name} ${e.message} ${JSON.stringify(e)}`).not.toMatch(/LEAK|Bearer|abc\.def/);
    }
  });

  it("a 5xx is an unavailable error whose message is scrubbed of tokens", async () => {
    const w = await world();
    w.fake.addFault({ when: () => true, respond: { status: 503, body: { error: { message: "down while using eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl now" } } } });
    const e = await failure(w.client.query(w.as(alice), "incident", {}));
    expect(e).toBeInstanceOf(ServiceNowUnavailableError);
    expect(e).not.toBeInstanceOf(ServiceNowError);
    expect(e.message).toContain("503");
    expect(e.message).not.toMatch(/eyJ/);
  });

  it("a redirect is not followed, so the person's token cannot be sent to another host", async () => {
    const w = await world();
    const other = await world();
    w.fake.addFault({ when: () => true, respond: { status: 302, headers: { Location: `${other.fake.url}/api/now/table/incident` }, body: {} } });
    const e = await failure(w.client.query(w.as(alice), "incident", {}));
    expect(e).toBeInstanceOf(ServiceNowUnavailableError);
    expect(other.fake.requests).toHaveLength(0);
  });
});

describe("REST client: timeouts, no blind retry of writes, and 429", () => {
  it("a slow read times out as unavailable", async () => {
    const w = await world({ timeoutMs: 60 });
    w.fake.addFault({ when: () => true, delayMs: 400 });
    const e = await failure(w.client.query(w.as(alice), "incident", {}));
    expect(e).toBeInstanceOf(ServiceNowUnavailableError);
    expect(e).toMatchObject({ writeMayHaveLanded: false });
    expect(e.message).toMatch(/in time/);
  });

  it("a slow write times out once, says the write may have landed, and is not sent again", async () => {
    const w = await world({ writeTimeoutMs: 60 });
    w.fake.addFault({ when: (r) => r.method === "PATCH", delayMs: 400 });
    const e = await failure(w.client.update(w.as(alice), "incident", "INC0010001", { work_notes: "x" }, { correlationId: "req_t" }));
    expect(e).toBeInstanceOf(ServiceNowUnavailableError);
    expect(e).toMatchObject({ writeMayHaveLanded: true });
    expect(w.fake.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
    // The write did land on the other side, and the correlation id finds it.
    await new Promise((r) => setTimeout(r, 500));
    expect(w.mock.history()).toHaveLength(1);
    expect(await w.client.findWriteByCorrelation(w.as(alice), "req_t")).toMatchObject({ historySeq: 1 });
  });

  it("a dropped connection and a failing write are never retried", async () => {
    const w = await world();
    w.fake.addFault({ when: (r) => r.method === "POST", destroy: true });
    const e1 = await failure(w.client.create(w.as(alice), "incident", { short_description: "x" }, { correlationId: "req_d" }));
    expect(e1).toBeInstanceOf(ServiceNowUnavailableError);
    expect(e1).toMatchObject({ writeMayHaveLanded: true });
    w.fake.addFault({ when: (r) => r.method === "POST", respond: { status: 500, body: { error: { message: "boom" } } } });
    const e2 = await failure(w.client.create(w.as(alice), "incident", { short_description: "x" }));
    expect(e2).toBeInstanceOf(ServiceNowUnavailableError);
    expect(w.fake.requests.filter((r) => r.method === "POST")).toHaveLength(2);
    expect(w.mock.history()).toHaveLength(0);
  });

  it("a 429 refuses the call, remembers Retry-After, refuses that person again without a request, and then resumes", async () => {
    const w = await world();
    w.fake.addFault({ when: () => true, respond: { status: 429, headers: { "Retry-After": "7" }, body: {} } });
    const first = await failure(w.client.query(w.as(alice), "incident", {}));
    expect(first).toBeInstanceOf(ServiceNowRateLimitedError);
    expect(first).toMatchObject({ retryAfterSeconds: 7 });
    const count = w.fake.requests.length;
    const again = await failure(w.client.query(w.as(alice), "incident", {}));
    expect(again).toMatchObject({ retryAfterSeconds: 7 });
    expect(w.fake.requests).toHaveLength(count);
    // Another person is not held back by Alice's wait.
    expect((await w.client.query(w.as(ben), "incident", { limit: 1 })).length).toBe(1);
    w.clock.advanceSeconds(3);
    expect(await failure(w.client.query(w.as(alice), "incident", {}))).toMatchObject({ retryAfterSeconds: 4 });
    w.clock.advanceSeconds(5);
    expect((await w.client.query(w.as(alice), "incident", { limit: 1 })).length).toBe(1);
  });

  it("a 429 on a write is refused and not retried; a missing, odd or huge Retry-After is bounded", async () => {
    const w = await world({ maxRetryAfterSeconds: 60 });
    w.fake.addFault({ when: (r) => r.method === "POST", respond: { status: 429, headers: { "Retry-After": "99999" }, body: {} } });
    const e = await failure(w.client.create(w.as(alice), "incident", { short_description: "x" }));
    expect(e).toMatchObject({ retryAfterSeconds: 60 });
    expect(w.fake.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    for (const [who, header] of [[ben, undefined], [tomas, "soon"]] as const) {
      w.fake.addFault({ when: () => true, respond: { status: 429, ...(header ? { headers: { "Retry-After": header } } : {}), body: {} } });
      expect(await failure(w.client.query(w.as(who), "incident", {}))).toMatchObject({ retryAfterSeconds: 5 });
    }
    const date = new Date(w.clock.now() + 30_000).toUTCString();
    w.fake.addFault({ when: () => true, respond: { status: 429, headers: { "Retry-After": date }, body: {} } });
    expect(await failure(w.client.query(w.as("dmitri.volkov"), "incident", {}))).toMatchObject({ retryAfterSeconds: 30 });
  });
});
