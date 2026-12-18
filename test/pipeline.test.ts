import { afterEach, describe, expect, it, vi } from "vitest";
import { callWithToken, PEOPLE, startHarness, type Harness } from "./helpers.js";

const { alice, ben, dmitri, hana, tomas } = PEOPLE;
let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

describe("allowed changes run as the person and are audited before and after", () => {
  it("adds a work note, and the system of record names the person, not the agent or the gateway", async () => {
    h = await startHarness();
    const r = await h.call(alice, "add_work_note", { number: "INC0010001", note: "Asked the caller to restart." });
    expect(r).toMatchObject({ isError: false, meta: { verdict: "allow", rule: "R06-add-work-note", status: "done" } });
    expect(h.mock.history()).toHaveLength(1);
    expect(h.mock.history()[0]).toMatchObject({ actor: alice, number: "INC0010001" });
    const recs = (await h.records()).filter((x) => x.tool === "add_work_note");
    expect(recs.map((x) => x.stage)).toEqual(["intent", "result"]);
    expect(recs[1]).toMatchObject({ downstreamStatus: 200, writeSeq: h.mock.history()[0]!.seq, rulebookVersion: h.gateway.rulebook.version, subject: alice, agentApp: "agent-helpdesk" });
  });

  it("creates an incident as the person, and updates listed fields", async () => {
    h = await startHarness();
    const c = await h.call(alice, "create_incident", { short_description: "Printer on floor two jams", category: "hardware", urgency: "2", impact: "3" });
    expect(c.meta.status).toBe("done");
    const number = c.meta.number as string;
    expect(h.mock.rawRecord("incident", number)).toMatchObject({ caller_id: alice, opened_by: alice, priority: "4" });
    const u = await h.call(alice, "update_incident", { number, fields: { short_description: "Printer on floor two jams badly", priority: "3" } });
    expect(u).toMatchObject({ isError: false, meta: { verdict: "allow", rule: "R07-update-listed-fields" } });
    expect(h.mock.rawRecord("incident", number)).toMatchObject({ short_description: "Printer on floor two jams badly", priority: "3" });
  });

  it("admit: starts work and puts an incident on hold; deny: the same state on a resolved incident is a reopen and writes nothing", async () => {
    h = await startHarness();
    const c = await h.call(alice, "create_incident", { short_description: "Scanner will not wake", category: "hardware", urgency: "3", impact: "3" });
    const number = c.meta.number as string;
    const start = await h.call(alice, "update_incident", { number, fields: { state: "2" } });
    expect(start).toMatchObject({ isError: false, meta: { verdict: "allow", rule: "R20-start-work-or-put-on-hold", status: "done" } });
    expect(h.mock.rawRecord("incident", number)).toMatchObject({ state: "2" });
    const hold = await h.call(alice, "update_incident", { number, fields: { state: "3" } });
    expect(hold).toMatchObject({ isError: false, meta: { rule: "R20-start-work-or-put-on-hold", status: "done" } });
    expect(h.mock.rawRecord("incident", number)).toMatchObject({ state: "3" });

    // Resolved outside the gateway. The system itself would accept state 2 again; the rule's condition must not.
    await h.mock.update(await h.mock.forSubject(alice), "incident", number, { state: "6", close_code: "Solved (Permanently)", close_notes: "Replaced the cable." });
    const writes = h.mock.history().length;
    const reopen = await h.call(alice, "update_incident", { number, fields: { state: "2" } });
    expect(reopen).toMatchObject({ isError: true, meta: { verdict: "deny", rule: "R20-start-work-or-put-on-hold", status: "refused" } });
    expect(h.mock.rawRecord("incident", number)).toMatchObject({ state: "6" });
    expect(h.mock.history()).toHaveLength(writes);
    const last = (await h.records()).filter((x) => x.tool === "update_incident").at(-1)!;
    expect(last).toMatchObject({ stage: "result", detail: "condition.refused", action: "transition" });

    // A state next to another field, a state the rule does not list, and a record the person cannot read: nothing is written.
    for (const fields of [{ state: "2", category: "network" }, { state: "6" }, { state: "1" }]) expect((await h.call(alice, "update_incident", { number, fields })).isError).toBe(true);
    expect((await h.call(hana, "update_incident", { number, fields: { state: "2" } })).isError).toBe(true);
    expect(h.mock.history()).toHaveLength(writes);
  });

  it("denies, by the rulebook, a create with critical urgency, and an update of a field no rule lists", async () => {
    h = await startHarness();
    const c = await h.call(alice, "create_incident", { short_description: "x", urgency: "1", impact: "1" });
    expect(c).toMatchObject({ isError: true, meta: { verdict: "deny", rule: "R05-create-incident" } });
    const u = await h.call(alice, "update_incident", { number: "INC0010001", fields: { caller_id: hana } });
    expect(u).toMatchObject({ isError: true, meta: { verdict: "deny" } });
    const u2 = await h.call(alice, "update_incident", { number: "INC0010001", fields: { state: "7" } });
    expect(u2.isError).toBe(true);
    expect(h.mock.history()).toHaveLength(0);
  });

  it("surfaces ServiceNow's own refusal as a refusal, and audits the status", async () => {
    h = await startHarness();
    const r = await h.call(ben, "add_work_note", { number: "INC0010001", note: "I am in another team" });
    expect(r).toMatchObject({ isError: true, meta: { status: "refused_by_servicenow", downstream_status: 403 } });
    expect(h.mock.history()).toHaveLength(0);
    expect((await h.records()).at(-1)).toMatchObject({ stage: "result", downstreamStatus: 403, detail: "downstream.error" });
  });

  it("a read-only agent application is refused every write by the rulebook, but can read", async () => {
    h = await startHarness();
    const tok = await h.token(alice, { azp: "agent-readonly" });
    const w = await callWithToken(h, tok, "add_work_note", { number: "INC0010001", note: "x" });
    expect(w.meta).toMatchObject({ verdict: "deny", rule: "D04-read-only-agent-apps" });
    const rd = await callWithToken(h, tok, "get_incident", { number: "INC0010001" });
    expect(rd.isError).toBe(false);
    expect(h.mock.history()).toHaveLength(0);
  });
});

describe("limits", () => {
  it("refuses over the person's rate, says when to retry, and admits again after the wait", async () => {
    h = await startHarness({ limits: { person: { capacity: 3, refillPerSecond: 0.5 } } });
    for (let i = 0; i < 3; i++) expect((await h.call(alice, "whoami")).isError).toBe(false);
    const r = await h.call(alice, "whoami");
    expect(r).toMatchObject({ isError: true, meta: { rule: "limit.person", retry_after_seconds: 2 } });
    expect((await h.call(ben, "whoami")).isError).toBe(false);
    h.clock.advanceSeconds(2);
    expect((await h.call(alice, "whoami")).isError).toBe(false);
    expect((await h.records()).some((x) => x.ruleId === "limit.person")).toBe(true);
  });

  it("caps changes per person per day, refusing with the time to midnight, while reads still work", async () => {
    h = await startHarness({ limits: { dailyChangesPerPerson: 2 } });
    for (let i = 0; i < 2; i++) expect((await h.call(alice, "add_work_note", { number: "INC0010001", note: `n${i}` })).isError).toBe(false);
    const r = await h.call(alice, "add_work_note", { number: "INC0010001", note: "third" });
    expect(r).toMatchObject({ isError: true, meta: { rule: "limit.daily_changes", retry_after_seconds: 14 * 3600 } });
    expect(h.mock.history()).toHaveLength(2);
    expect((await h.call(alice, "get_incident", { number: "INC0010001" })).isError).toBe(false);
    expect((await h.call(ben, "add_work_note", { number: "INC0010007", note: "own cap" })).isError).toBe(false);
    h.clock.advanceSeconds(14 * 3600);
    expect((await h.call(alice, "add_work_note", { number: "INC0010001", note: "next day" })).isError).toBe(false);
  });

  it("applies the per-agent-application and per-tool buckets across people", async () => {
    h = await startHarness({ limits: { app: { capacity: 2, refillPerSecond: 0.1 } } });
    expect((await h.call(alice, "whoami")).isError).toBe(false);
    expect((await h.call(ben, "whoami")).isError).toBe(false);
    expect(await h.call(hana, "whoami")).toMatchObject({ isError: true, meta: { rule: "limit.app" } });
    await h.close();
    h = await startHarness({ limits: { tool: { capacity: 1, refillPerSecond: 0.1 } } });
    expect((await h.call(alice, "whoami")).isError).toBe(false);
    expect(await h.call(ben, "whoami")).toMatchObject({ isError: true, meta: { rule: "limit.tool" } });
    expect((await h.call(ben, "list_my_incidents")).isError).toBe(false);
  });
});

describe("fail closed", () => {
  it("does not act, and does not even read, when the audit log cannot be written", async () => {
    const failAudit = { value: false };
    h = await startHarness({ failAudit });
    expect((await h.call(alice, "whoami")).isError).toBe(false);
    failAudit.value = true;
    const update = vi.spyOn(h.mock, "update");
    const get = vi.spyOn(h.mock, "get");
    const query = vi.spyOn(h.mock, "query");
    const forSubject = vi.spyOn(h.mock, "forSubject");
    const w = await h.call(alice, "add_work_note", { number: "INC0010001", note: "x" });
    const r = await h.call(alice, "get_incident", { number: "INC0010001" });
    const s = await h.call(alice, "search_incidents", { query: "laptop" });
    for (const x of [w, r, s]) expect(x).toMatchObject({ isError: true, meta: { rule: "audit.unavailable" } });
    expect(update).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(forSubject).not.toHaveBeenCalled();
    expect(h.mock.history()).toHaveLength(0);
  });

  it("does not apply an approved change when the audit log cannot be written, and keeps it approved for a retry", async () => {
    const failAudit = { value: false };
    h = await startHarness({ failAudit });
    const ask = await h.call(alice, "resolve_incident", { number: "INC0010002", close_code: "x", close_notes: "y" });
    const id = ask.meta.proposal_id as string;
    await h.gateway.approval.recordApproval(id, { subject: dmitri, groups: ["change-managers"] }, "r");
    failAudit.value = true;
    expect(await h.gateway.approval.applyApproved(id, "r")).toMatchObject({ ok: false, code: "audit_unavailable" });
    expect(h.mock.history()).toHaveLength(0);
    failAudit.value = false;
    expect((await h.gateway.approval.applyApproved(id, "r2")).ok).toBe(true);
    expect(h.mock.history()).toHaveLength(1);
  });

  it("a downstream user that no longer exists stops the call and is recorded", async () => {
    h = await startHarness();
    const tok = await h.token("ghost.user", { groups: [] });
    const r = await callWithToken(h, tok, "get_incident", { number: "INC0010001" });
    expect(r).toMatchObject({ isError: true, meta: { status: "refused_by_servicenow", downstream_status: 401 } });
    expect((await h.records()).at(-1)).toMatchObject({ subject: "ghost.user", downstreamStatus: 401 });
  });
});

describe("read tools", () => {
  it("search_incidents: team scope returns only the team's, company scope returns a trimmed field set", async () => {
    h = await startHarness();
    const team = (await h.call(alice, "search_incidents", { scope: "team", state: "all", limit: 25 })).data as { incidents: Array<Record<string, string>> };
    expect(team.incidents.length).toBeGreaterThan(0);
    expect(team.incidents.every((i) => i.assignment_group === "service-desk-alpha")).toBe(true);
    const company = (await h.call(alice, "search_incidents", { scope: "company", state: "all", limit: 25 })).data as { incidents: Array<Record<string, string>> };
    for (const i of company.incidents) expect(Object.keys(i).sort()).toEqual(["assignment_group", "category", "number", "priority", "short_description", "state"]);
    expect(company.incidents.some((i) => i.assignment_group !== "service-desk-alpha")).toBe(true);
  });

  it("search_knowledge trims fields; list_my_incidents covers incidents the person opened or is caller on", async () => {
    h = await startHarness();
    const kb = (await h.call(hana, "search_knowledge", { query: "password" })).data as { articles: Array<Record<string, string>> };
    expect(kb.articles.length).toBeGreaterThan(0);
    expect(Object.keys(kb.articles[0]!).sort()).toEqual(["category", "number", "short_description", "text"]);
    const mine = (await h.call(hana, "list_my_incidents", { state: "all" })).data as { incidents: Array<Record<string, string>> };
    expect(mine.incidents.every((i) => i.caller_id === hana || i.opened_by === hana)).toBe(true);
    expect(mine.incidents.length).toBeGreaterThan(2);
  });

  it("get_change_request follows the mock's rules: a change manager reads any, a contractor none of someone else's", async () => {
    h = await startHarness();
    expect((await h.call(dmitri, "get_change_request", { number: "CHG0030003" })).isError).toBe(false);
    expect(await h.call(tomas, "get_change_request", { number: "CHG0030003" })).toMatchObject({ isError: true, meta: { downstream_status: 404 } });
  });
});
