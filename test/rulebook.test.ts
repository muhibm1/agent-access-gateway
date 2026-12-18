import { describe, expect, it } from "vitest";
import { defaultRulebookPath } from "../src/gateway.js";
import { isCriticalPriority, loadRulebook, parseRulebook, Rulebook } from "../src/rulebook.js";
import type { RuleRequest } from "../src/types.js";

const rb = loadRulebook(defaultRulebookPath());

function req(action: string, table: string, extra: Partial<RuleRequest["resource"]> = {}, who: Partial<RuleRequest> = {}): RuleRequest {
  return { subject: "alice.okafor", groups: ["service-desk-alpha"], agentApp: "agent-helpdesk", action, resource: { table, ...extra }, ...who };
}

describe("rulebook: reads", () => {
  it("R00 admit: whoami is allowed; deny: without a subject, anything is denied (missing data)", () => {
    expect(rb.check(req("whoami", "gateway"))).toMatchObject({ verdict: "allow", ruleId: "R00-whoami" });
    expect(rb.check(req("whoami", "gateway", {}, { subject: "" }))).toMatchObject({ verdict: "deny", ruleId: "default-deny", reason: "missing-data" });
  });

  it("R01 admit: own, team and record reads of incidents; deny: a scope the rule does not list", () => {
    for (const scope of ["own", "team", "record"]) expect(rb.check(req("search", "incident", { scope })).ruleId).toBe("R01-read-own-or-team-incidents");
    expect(rb.check(req("read", "incident", { scope: "record" })).verdict).toBe("allow");
    expect(rb.check(req("read", "incident", { scope: "galaxy" }))).toMatchObject({ verdict: "deny", ruleId: "default-deny" });
    expect(rb.check(req("read", "incident"))).toMatchObject({ verdict: "deny", ruleId: "default-deny" });
  });

  it("R02 admit: company-wide incident search comes with a trimmed reply field list; deny: reading a whole record company-wide", () => {
    const d = rb.check(req("search", "incident", { scope: "company" }));
    expect(d).toMatchObject({ verdict: "allow", ruleId: "R02-search-company-incidents-trimmed" });
    expect(d.replyFields).toEqual(["number", "short_description", "state", "priority", "category", "assignment_group"]);
    expect(d.replyFields).not.toContain("caller_email");
    expect(rb.check(req("read", "incident", { scope: "company" })).verdict).toBe("deny");
  });

  it("R03 admit: knowledge search with trimmed fields; deny: knowledge cannot be written", () => {
    const d = rb.check(req("search", "kb_knowledge", { scope: "company" }));
    expect(d).toMatchObject({ verdict: "allow", ruleId: "R03-read-knowledge-trimmed" });
    expect(d.replyFields).toContain("text");
    expect(rb.check(req("update", "kb_knowledge", { changes: { text: "x" } })).verdict).toBe("deny");
  });

  it("R04 admit: read one change request; deny: search across change requests, or write one", () => {
    expect(rb.check(req("read", "change_request", { scope: "record" })).ruleId).toBe("R04-read-change-request");
    expect(rb.check(req("search", "change_request", { scope: "company" })).verdict).toBe("deny");
    expect(rb.check(req("update", "change_request", { changes: { state: "closed" } })).verdict).toBe("deny");
  });

  it("reads of tables no rule names are denied by default", () => {
    for (const t of ["sys_user", "sys_user_group", "sys_audit", "sys_user_has_role"]) expect(rb.check(req("read", t, { scope: "record" })).ruleId).toBe("default-deny");
  });
});

describe("rulebook: allowed changes", () => {
  it("R05 admit: create with listed fields, counted against the cap; deny: critical urgency or an unlisted field", () => {
    const ok = rb.check(req("create", "incident", { changes: { short_description: "x", urgency: "2", impact: "3" } }));
    expect(ok).toMatchObject({ verdict: "allow", ruleId: "R05-create-incident", countsAgainstCap: true });
    expect(rb.check(req("create", "incident", { changes: { short_description: "x", urgency: "1", impact: "1" } }))).toMatchObject({ verdict: "deny", ruleId: "R05-create-incident", reason: "value-not-listed" });
    expect(rb.check(req("create", "incident", { changes: { short_description: "x", caller_id: "someone" } }))).toMatchObject({ verdict: "deny", reason: "field-not-listed" });
  });

  it("R06 admit: add a work note, counted against the cap; deny: a work note call that also touches another field", () => {
    expect(rb.check(req("add_work_note", "incident", { changes: { work_notes: "x" } }))).toMatchObject({ verdict: "allow", ruleId: "R06-add-work-note", countsAgainstCap: true });
    expect(rb.check(req("add_work_note", "incident", { changes: { work_notes: "x", state: "6" } })).verdict).toBe("deny");
  });

  it("R07 admit: update listed fields; deny: priority 1, an unlisted field, or a value outside the list", () => {
    expect(rb.check(req("update", "incident", { changes: { short_description: "x", priority: "4" } }))).toMatchObject({ verdict: "allow", ruleId: "R07-update-listed-fields", countsAgainstCap: true });
    expect(rb.check(req("update", "incident", { changes: { priority: "1" } })).verdict).toBe("deny");
    expect(rb.check(req("update", "incident", { changes: { urgency: "1" } }))).toMatchObject({ verdict: "deny", reason: "field-not-listed" });
    expect(rb.check(req("update", "incident", { changes: { description: "x" } })).verdict).toBe("deny");
    expect(rb.check(req("update", "incident", {})).verdict).toBe("allow");
  });

  it("R20 admit: start work (state 2) or put on hold (state 3), only while the record is new, in progress or on hold; deny: any other state, another field, or the read-only app", () => {
    for (const state of ["2", "3"]) {
      const d = rb.check(req("transition", "incident", { changes: { state } }));
      expect(d).toMatchObject({ verdict: "allow", ruleId: "R20-start-work-or-put-on-hold", countsAgainstCap: true });
      expect(d.currentAllow).toEqual({ state: ["1", "2", "3"] });
    }
    for (const state of ["1", "6", "7", "8", "02", " 2", ""]) expect(rb.check(req("transition", "incident", { changes: { state } })), state).toMatchObject({ verdict: "deny", reason: "value-not-listed" });
    expect(rb.check(req("transition", "incident", { changes: { state: "2", close_code: "x" } }))).toMatchObject({ verdict: "deny", reason: "field-not-listed" });
    expect(rb.check(req("transition", "incident", { changes: { state: "2" } }, { agentApp: "agent-readonly" }))).toMatchObject({ verdict: "deny", ruleId: "D04-read-only-agent-apps" });
    // A state sent as a plain update, or next to other fields, is still refused.
    expect(rb.check(req("update", "incident", { changes: { state: "2" } })).verdict).toBe("deny");
    expect(rb.check(req("update", "incident", { changes: { state: "2", category: "network" } })).verdict).toBe("deny");
  });

  it("a rule's condition on the record's current values must list at least one value", () => {
    const rule = { id: "x", effect: "allow", actions: ["transition"], tables: ["incident"], fields: ["state"] };
    expect(() => parseRulebook({ version: "t", approverGroups: [], rules: [{ ...rule, currentAllow: { state: [] } }] })).toThrow();
    expect(new Rulebook(parseRulebook({ version: "t", approverGroups: [], rules: [{ ...rule, currentAllow: { state: ["1"] } }] })).check(req("transition", "incident", { changes: { state: "2" } })).currentAllow).toEqual({ state: ["1"] });
  });
});

describe("rulebook: changes that need a person's approval", () => {
  it("R08 admit (ask): resolve with state 6; deny: resolve that sets another state or field", () => {
    expect(rb.check(req("resolve", "incident", { changes: { state: "6", close_code: "x", close_notes: "y" } }))).toMatchObject({ verdict: "ask", ruleId: "R08-resolve-needs-approval" });
    expect(rb.check(req("resolve", "incident", { changes: { state: "3", close_code: "x", close_notes: "y" } })).verdict).toBe("deny");
    expect(rb.check(req("resolve", "incident", { changes: { state: "6", assigned_to: "me" } })).verdict).toBe("deny");
  });

  it("R09 admit (ask): reassign; deny: reassign mixed with other fields", () => {
    expect(rb.check(req("reassign", "incident", { changes: { assigned_to: "carla.mendes" } }))).toMatchObject({ verdict: "ask", ruleId: "R09-reassign-needs-approval" });
    expect(rb.check(req("reassign", "incident", { changes: { assignment_group: "vendor-desk", short_description: "x" } })).verdict).toBe("deny");
  });

  it("R10 admit (ask): raise priority to critical; deny: any other priority under that action", () => {
    expect(rb.check(req("raise_priority_critical", "incident", { changes: { priority: "1" } }))).toMatchObject({ verdict: "ask", ruleId: "R10-raise-priority-critical-needs-approval" });
    expect(rb.check(req("raise_priority_critical", "incident", { changes: { priority: "3" } })).verdict).toBe("deny");
  });

  it("every spelling of critical is caught by the strict path", () => {
    for (const v of ["1", "01", "P1", "Critical", "CRITICAL", "1 - Critical", "crit​ical", "１"]) expect(isCriticalPriority(v), v).toBe(true);
    for (const v of ["2", "3", "4", "5", "high"]) expect(isCriticalPriority(v), v).toBe(false);
  });
});

describe("rulebook: explicit denies and defaults", () => {
  it("D01 deny: delete, on any table; admit side: the same table can be read", () => {
    for (const t of ["incident", "kb_knowledge", "sys_user"]) expect(rb.check(req("delete", t, { recordId: "x" }))).toMatchObject({ verdict: "deny", ruleId: "D01-never-delete" });
    expect(rb.check(req("read", "incident", { scope: "record" })).verdict).toBe("allow");
  });

  it("D02 deny: user and role changes; D03 deny: bulk updates", () => {
    expect(rb.check(req("user_admin", "sys_user", { changes: { active: "false" } })).ruleId).toBe("D02-never-change-users-or-roles");
    expect(rb.check(req("bulk_update", "incident", { changes: { assigned_to: "me" } })).ruleId).toBe("D03-never-bulk-update");
  });

  it("D04 deny beats a grant: a read-only agent application cannot change anything a person could; admit: it can still read", () => {
    const ro = { agentApp: "agent-readonly" };
    expect(rb.check(req("add_work_note", "incident", { changes: { work_notes: "x" } }, ro))).toMatchObject({ verdict: "deny", ruleId: "D04-read-only-agent-apps" });
    expect(rb.check(req("resolve", "incident", { changes: { state: "6", close_code: "x", close_notes: "y" } }, ro)).verdict).toBe("deny");
    expect(rb.check(req("search", "incident", { scope: "team" }, ro)).verdict).toBe("allow");
    expect(rb.check(req("add_work_note", "incident", { changes: { work_notes: "x" } })).verdict).toBe("allow");
  });

  it("default deny: unknown actions, unknown tables, and made-up verbs", () => {
    for (const a of ["impersonate", "grant_role", "export_all", "READ", "read ", ""]) expect(rb.check(req(a, "incident", { scope: "record" })).verdict, a).toBe("deny");
  });

  it("missing data means deny: no agent app, no table, groups not a list", () => {
    expect(rb.check(req("read", "incident", { scope: "record" }, { agentApp: "" })).reason).toBe("missing-data");
    expect(rb.check(req("read", "", { scope: "record" })).reason).toBe("missing-data");
    expect(rb.check({ ...req("read", "incident", { scope: "record" }), groups: undefined as unknown as string[] }).reason).toBe("missing-data");
  });

  it("an explicit deny beats any grant, even one listed first", () => {
    const tiny = new Rulebook(parseRulebook({
      version: "t", approverGroups: [],
      rules: [
        { id: "grant", effect: "allow", actions: ["read"], tables: ["incident"], scopes: ["record"] },
        { id: "ask", effect: "ask", actions: ["read"], tables: ["incident"], scopes: ["record"] },
        { id: "stop", effect: "deny", actions: ["read"], tables: ["incident"], groups: ["contractors"] },
      ],
    }));
    expect(tiny.check(req("read", "incident", { scope: "record" }, { groups: ["contractors"] }))).toMatchObject({ verdict: "deny", ruleId: "stop" });
    expect(tiny.check(req("read", "incident", { scope: "record" }, { groups: ["x"] }))).toMatchObject({ verdict: "ask", ruleId: "ask" });
  });

  it("the rulebook file is versioned and rejects a malformed shape", () => {
    expect(rb.version).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
    expect(rb.check(req("whoami", "gateway")).rulebookVersion).toBe(rb.version);
    expect(rb.approverGroups).toEqual(["team-managers", "change-managers"]);
    expect(() => parseRulebook({ version: "x", rules: [] })).toThrow();
    expect(() => parseRulebook({ version: "x", approverGroups: [], rules: [{ id: "a", effect: "maybe", actions: ["x"], tables: ["y"] }] })).toThrow();
  });
});
