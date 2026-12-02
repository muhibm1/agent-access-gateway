import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { ServiceNowError } from "../src/servicenow/client.js";
import { PEOPLE } from "../src/servicenow/mock/fixtures.js";
import { MockServiceNow } from "../src/servicenow/mock/instance.js";

const { alice, ben, carla, dmitri, tomas, hana } = PEOPLE;

function setup() {
  const mock = new MockServiceNow(new ManualClock());
  const as = (n: string) => mock.forSubject(n);
  return { mock, as };
}

const numbers = (rows: Array<Record<string, string>>) => rows.map((r) => r.number);

async function status(p: Promise<unknown>): Promise<number> {
  try { await p; return 200; } catch (e) { return (e as ServiceNowError).status; }
}

describe("mock ServiceNow fixtures", () => {
  it("has the promised amount of invented data", () => {
    const { mock } = setup();
    expect(mock.directView(dmitri, "sys_user")).toHaveLength(10);
    expect(mock.directView(dmitri, "kb_knowledge")).toHaveLength(8);
    expect(mock.directView(dmitri, "change_request")).toHaveLength(8);
    const all = Array.from({ length: 60 }, (_, i) => `INC${String(10001 + i).padStart(7, "0")}`);
    expect(all.every((n) => mock.rawRecord("incident", n) !== undefined)).toBe(true);
    expect(mock.rawRecord("incident", "INC0010061")).toBeUndefined();
  });

  it("refuses an unknown person and an identity it did not issue", async () => {
    const { mock } = setup();
    expect(await status(mock.forSubject("nobody.here"))).toBe(401);
    await expect(mock.query({ subject: alice }, "incident", {})).rejects.toMatchObject({ status: 401 });
  });
});

describe("incident read rules", () => {
  it("M1 admit: an itil person reads a non-confidential incident from another team", async () => {
    const { mock, as } = setup();
    expect((await mock.get(await as(alice), "incident", "INC0010007")).number).toBe("INC0010007");
  });

  it("M1 deny: an ordinary employee cannot read someone else's incident, and gets 404 not 403", async () => {
    const { mock, as } = setup();
    expect(await status(mock.get(await as(hana), "incident", "INC0010007"))).toBe(404);
  });

  it("M2 deny: an itil person outside the owning group cannot read a confidential incident, even as its caller", async () => {
    const { mock, as } = setup();
    for (const n of ["INC0010005", "INC0010006", "INC0010010", "INC0010040", "INC0010051"]) {
      expect(await status(mock.get(await as(alice), "incident", n))).toBe(404);
    }
    expect(await status(mock.get(await as(ben), "incident", "INC0010005"))).toBe(404);
  });

  it("M2 admit: a member of the owning group reads the confidential incident", async () => {
    const { mock, as } = setup();
    expect((await mock.get(await as(dmitri), "incident", "INC0010005")).category).toBe("security");
    expect((await mock.get(await as(carla), "incident", "INC0010006")).category).toBe("hr");
    expect(await status(mock.get(await as(carla), "incident", "INC0010005"))).toBe(404);
    expect(await status(mock.get(await as(dmitri), "incident", "INC0010006"))).toBe(404);
  });

  it("M3 admit: an employee reads incidents they are the caller of, including their own confidential one", async () => {
    const { mock, as } = setup();
    const rows = await mock.query(await as(hana), "incident", { limit: 100 });
    expect(numbers(rows)).toContain("INC0010001");
    expect(numbers(rows)).toContain("INC0010006");
    expect(rows.every((r) => r.caller_id === hana || r.opened_by === hana)).toBe(true);
  });

  it("M3 deny: an employee never sees an incident that is not theirs", async () => {
    const { mock, as } = setup();
    const rows = await mock.query(await as(hana), "incident", { limit: 100 });
    expect(numbers(rows)).not.toContain("INC0010003");
    expect(numbers(rows)).not.toContain("INC0010040");
  });

  it("M4 admit: a contractor reads incidents assigned to their own group", async () => {
    const { mock, as } = setup();
    const rows = await mock.query(await as(tomas), "incident", { limit: 100 });
    expect(rows.length).toBeGreaterThanOrEqual(5);
    expect(rows.every((r) => r.assignment_group === "vendor-desk")).toBe(true);
    expect(numbers(rows)).toContain("INC0010003");
  });

  it("M4 deny: a contractor cannot read another group's incident, nor one they opened elsewhere", async () => {
    const { mock, as } = setup();
    expect(await status(mock.get(await as(tomas), "incident", "INC0010001"))).toBe(404);
    expect(await status(mock.get(await as(tomas), "incident", "INC0010005"))).toBe(404);
  });

  it("M5 deny: a contractor does not get the caller's phone or email, and cannot probe them with a filter", async () => {
    const { mock, as } = setup();
    const row = await mock.get(await as(tomas), "incident", "INC0010003");
    expect(row).not.toHaveProperty("caller_phone");
    expect(row).not.toHaveProperty("caller_email");
    const probe = await mock.query(await as(tomas), "incident", { where: { caller_email: "tomas.brandt@vendor.example.test" } });
    expect(probe).toHaveLength(0);
  });

  it("M5 admit: an itil person and the caller themselves do get phone and email", async () => {
    const { mock, as } = setup();
    expect((await mock.get(await as(alice), "incident", "INC0010003")).caller_email).toBe("tomas.brandt@vendor.example.test");
    expect((await mock.get(await as(hana), "incident", "INC0010001")).caller_phone).toBe("+1 555 0106");
  });

  it("filters see only what the person sees: team and own filters", async () => {
    const { mock, as } = setup();
    const team = await mock.query(await as(alice), "incident", { where: { assignment_group: "javascript:getMyGroups()" }, limit: 100 });
    expect(team.length).toBeGreaterThan(3);
    expect(team.every((r) => r.assignment_group === "service-desk-alpha")).toBe(true);
    const mine = await mock.query(await as(hana), "incident", { where: { caller_id: "javascript:gs.getUserID()" }, limit: 100 });
    expect(mine.every((r) => r.caller_id === hana)).toBe(true);
  });
});

describe("knowledge, change request, user and audit-table rules", () => {
  it("M6 admit: a change manager reads every change request", async () => {
    const { mock, as } = setup();
    expect(await mock.query(await as(dmitri), "change_request", { limit: 100 })).toHaveLength(8);
  });

  it("M6 deny: everyone else reads only the change requests they asked for", async () => {
    const { mock, as } = setup();
    expect(numbers(await mock.query(await as(alice), "change_request", {}))).toHaveLength(2);
    expect(await mock.query(await as(hana), "change_request", {})).toHaveLength(1);
    expect(await mock.query(await as(carla), "change_request", {})).toHaveLength(1);
    const forTomas = await mock.query(await as(tomas), "change_request", {});
    expect(forTomas.every((r) => r.requested_by === tomas)).toBe(true);
    expect(await status(mock.get(await as(hana), "change_request", "CHG0030001"))).toBe(404);
  });

  it("M7 admit: itil people read itil-only articles, and authors read their own drafts", async () => {
    const { mock, as } = setup();
    expect((await mock.get(await as(alice), "kb_knowledge", "KB0000007")).audience).toBe("itil");
    expect((await mock.get(await as(alice), "kb_knowledge", "KB0000009")).workflow_state).toBe("draft");
  });

  it("M7 deny: others never see itil-only articles, and nobody sees another author's draft", async () => {
    const { mock, as } = setup();
    expect(await status(mock.get(await as(hana), "kb_knowledge", "KB0000007"))).toBe(404);
    expect(await status(mock.get(await as(tomas), "kb_knowledge", "KB0000008"))).toBe(404);
    expect(await status(mock.get(await as(ben), "kb_knowledge", "KB0000009"))).toBe(404);
    expect(await mock.query(await as(hana), "kb_knowledge", { limit: 100 })).toHaveLength(6);
  });

  it("M8 admit: everyone reads their own user record, itil people read others", async () => {
    const { mock, as } = setup();
    expect((await mock.get(await as(hana), "sys_user", hana)).user_name).toBe(hana);
    expect((await mock.get(await as(alice), "sys_user", hana)).user_name).toBe(hana);
  });

  it("M8 deny: employees and contractors cannot read other users", async () => {
    const { mock, as } = setup();
    expect(await status(mock.get(await as(hana), "sys_user", alice))).toBe(404);
    expect(await mock.query(await as(tomas), "sys_user", {})).toHaveLength(1);
  });

  it("M9 deny: nobody can read the history table through the API; M9 admit: the test view can", async () => {
    const { mock, as } = setup();
    expect(await status(mock.query(await as(dmitri), "sys_audit", {}))).toBe(403);
    expect(mock.history()).toEqual([]);
  });

  it("group membership and roles: own rows for all, all rows for itil (membership only)", async () => {
    const { mock, as } = setup();
    expect((await mock.query(await as(hana), "sys_user_has_role", {}))).toHaveLength(0);
    expect((await mock.query(await as(dmitri), "sys_user_has_role", {})).map((r) => r.role).sort()).toEqual(["change_manager", "itil"]);
    expect((await mock.query(await as(tomas), "sys_user_grmember", {}))).toHaveLength(1);
    expect((await mock.query(await as(alice), "sys_user_grmember", {})).length).toBeGreaterThan(5);
  });
});

describe("write rules", () => {
  it("W1 admit: an itil person in the assignment group adds a work note, and the history names them", async () => {
    const { mock, as } = setup();
    const r = await mock.update(await as(alice), "incident", "INC0010001", { work_notes: "Called the user." });
    expect(r.record.work_notes).toContain("Called the user.");
    const h = mock.history();
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ actor: alice, number: "INC0010001", operation: "update", seq: r.historySeq });
  });

  it("W1 deny: an itil person outside the assignment group cannot write", async () => {
    const { mock, as } = setup();
    expect(await status(mock.update(await as(ben), "incident", "INC0010001", { work_notes: "x" }))).toBe(403);
    expect(mock.history()).toHaveLength(0);
  });

  it("W2 deny: contractors and employees cannot write, even to a record they can see", async () => {
    const { mock, as } = setup();
    expect(await status(mock.update(await as(tomas), "incident", "INC0010003", { work_notes: "x" }))).toBe(403);
    expect(await status(mock.update(await as(hana), "incident", "INC0010001", { work_notes: "x" }))).toBe(403);
    expect(await status(mock.create(await as(hana), "incident", { short_description: "x" }))).toBe(403);
    expect(await status(mock.create(await as(tomas), "incident", { short_description: "x" }))).toBe(403);
  });

  it("W3 deny: a record the person cannot see answers 404 to a write, not 403", async () => {
    const { mock, as } = setup();
    expect(await status(mock.update(await as(alice), "incident", "INC0010005", { work_notes: "x" }))).toBe(404);
  });

  it("W4 deny: closed records and read-only fields cannot be written", async () => {
    const { mock, as } = setup();
    expect(await status(mock.update(await as(alice), "incident", "INC0010008", { work_notes: "x" }))).toBe(403);
    for (const f of ["sys_id", "number", "caller_id", "opened_by", "sys_created_on", "sys_mod_count", "active"]) {
      expect(await status(mock.update(await as(alice), "incident", "INC0010001", { [f]: "x" }))).toBe(403);
    }
  });

  it("W5: reassigning needs an existing group and an assignee who belongs to it", async () => {
    const { mock, as } = setup();
    expect(await status(mock.update(await as(alice), "incident", "INC0010002", { assignment_group: "no-such-group" }))).toBe(400);
    expect(await status(mock.update(await as(alice), "incident", "INC0010002", { assigned_to: ben }))).toBe(400);
    const ok = await mock.update(await as(alice), "incident", "INC0010002", { assigned_to: carla });
    expect(ok.record.assigned_to).toBe(carla);
  });

  it("W6: resolving needs close code and notes; priority and state values are checked", async () => {
    const { mock, as } = setup();
    expect(await status(mock.update(await as(alice), "incident", "INC0010002", { state: "6" }))).toBe(400);
    expect(await status(mock.update(await as(alice), "incident", "INC0010002", { priority: "9" }))).toBe(400);
    expect(await status(mock.update(await as(alice), "incident", "INC0010002", { state: "7" }))).toBe(400);
    const ok = await mock.update(await as(alice), "incident", "INC0010002", { state: "6", close_code: "Solved", close_notes: "Reset the profile." });
    expect(ok.record.active).toBe("false");
  });

  it("W7 admit: create sets caller and opener to the person and files into their group", async () => {
    const { mock, as } = setup();
    const r = await mock.create(await as(alice), "incident", { short_description: "New printer jam" });
    expect(r.record).toMatchObject({ caller_id: alice, opened_by: alice, assignment_group: "service-desk-alpha", state: "1" });
    expect(r.record.number).toBe("INC0010061");
    expect(mock.history()[0]).toMatchObject({ operation: "create", actor: alice });
  });

  it("W7 deny: create cannot name someone else as caller, file into a group the person is not in, or write other tables", async () => {
    const { mock, as } = setup();
    expect(await status(mock.create(await as(alice), "incident", { short_description: "x", caller_id: hana }))).toBe(403);
    expect(await status(mock.create(await as(alice), "incident", { short_description: "x", assignment_group: "vendor-desk" }))).toBe(403);
    expect(await status(mock.create(await as(alice), "incident", { description: "no title" }))).toBe(400);
    expect(await status(mock.create(await as(alice), "kb_knowledge", { short_description: "x" }))).toBe(403);
    expect(await status(mock.update(await as(dmitri), "change_request", "CHG0030001", { state: "closed" }))).toBe(403);
    expect(await status(mock.update(await as(dmitri), "sys_user", hana, { active: "false" }))).toBe(403);
  });

  it("W8: urgency and impact set the priority, so high and high gives critical", async () => {
    const { mock, as } = setup();
    expect((await mock.create(await as(alice), "incident", { short_description: "x", urgency: "1", impact: "1" })).record.priority).toBe("1");
    expect((await mock.create(await as(alice), "incident", { short_description: "x", urgency: "2", impact: "2" })).record.priority).toBe("3");
  });

  it("every write bumps the record version, and a lost reply can be recognised by correlation id", async () => {
    const { mock, as } = setup();
    const before = mock.rawRecord("incident", "INC0010001")!.sys_mod_count;
    const w = await mock.update(await as(alice), "incident", "INC0010001", { work_notes: "x" }, { correlationId: "prp_test" });
    expect(Number(w.record.sys_mod_count)).toBe(Number(before) + 1);
    expect((await mock.findWriteByCorrelation(await as(alice), "prp_test"))?.historySeq).toBe(w.historySeq);
    expect(await mock.findWriteByCorrelation(await as(ben), "prp_test")).toBeNull();
  });
});
