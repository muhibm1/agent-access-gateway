import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { ServiceNowError } from "../src/servicenow/client.js";
import { buildFixtures, PEOPLE } from "../src/servicenow/mock/fixtures.js";
import { MockServiceNow } from "../src/servicenow/mock/instance.js";
import { coverage } from "../scripts/eval/real/coverage.js";

const HEADER = "number,incident_state,active,reassignment_count,reopen_count,sys_mod_count,made_sla,caller_id,opened_by,opened_at,sys_created_by,sys_created_at,sys_updated_by,sys_updated_at,contact_type,location,category,subcategory,u_symptom,cmdb_ci,impact,urgency,priority,assignment_group,assigned_to,knowledge,u_priority_confirmation,notify,problem_id,rfc,vendor,caused_by,closed_code,resolved_by,resolved_at,closed_at";

/** One row of the public log, with only the fields a test cares about set. */
function row(over: Record<string, string>): string {
  const base: Record<string, string> = {
    number: "INC0000045", incident_state: "New", active: "true", reassignment_count: "0", reopen_count: "0", sys_mod_count: "0", made_sla: "true",
    caller_id: "Caller 2403", opened_by: "Opened by  8", opened_at: "29/2/2016 01:16", sys_created_by: "Created by 6", sys_created_at: "29/2/2016 01:23",
    sys_updated_by: "Updated by 21", sys_updated_at: "29/2/2016 01:23", contact_type: "Phone", location: "Location 143", category: "Category 55",
    subcategory: "Subcategory 170", u_symptom: "Symptom 72", cmdb_ci: "?", impact: "2 - Medium", urgency: "2 - Medium", priority: "3 - Moderate",
    assignment_group: "Group 56", assigned_to: "?", knowledge: "true", u_priority_confirmation: "false", notify: "Do Not Notify", problem_id: "?", rfc: "?",
    vendor: "?", caused_by: "?", closed_code: "code 5", resolved_by: "Resolved by 149", resolved_at: "29/2/2016 11:29", closed_at: "5/3/2016 12:00",
  };
  const r = { ...base, ...over };
  return HEADER.split(",").map((k) => r[k]).join(",");
}

async function status(p: Promise<unknown>): Promise<number> {
  try { await p; return 200; } catch (e) { return (e as ServiceNowError).status; }
}

describe("stand-in ServiceNow options for real-data worlds", () => {
  it("admit: accepts an extra category and numbers new incidents from the given start", async () => {
    const mock = new MockServiceNow(new ManualClock(), { ...buildFixtures(), categories: ["Category 55"], firstNewIncident: 9000001 });
    const alice = await mock.forSubject(PEOPLE.alice);
    const r = await mock.create(alice, "incident", { short_description: "x", category: "Category 55" });
    expect(r.record.number).toBe("INC9000001");
    expect(r.record.category).toBe("Category 55");
  });

  it("deny: still refuses a category nobody listed, and the default instance refuses the extra one", async () => {
    const withExtra = new MockServiceNow(new ManualClock(), { ...buildFixtures(), categories: ["Category 55"] });
    expect(await status(withExtra.create(await withExtra.forSubject(PEOPLE.alice), "incident", { short_description: "x", category: "Category 56" }))).toBe(400);
    const plain = new MockServiceNow(new ManualClock());
    expect(await status(plain.create(await plain.forSubject(PEOPLE.alice), "incident", { short_description: "x", category: "Category 55" }))).toBe(400);
    expect((await plain.create(await plain.forSubject(PEOPLE.alice), "incident", { short_description: "x" })).record.number).toBe("INC0010061");
  });
});

describe("rulebook count over a real-format log", () => {
  it("sorts each real change into allow, ask or deny and leaves the timer's close out", () => {
    const dir = mkdtempSync(join(tmpdir(), "aag-real-"));
    const csv = join(dir, "log.csv");
    writeFileSync(csv, [
      HEADER,
      row({}),
      row({ sys_mod_count: "1", sys_updated_at: "29/2/2016 02:00", incident_state: "Active", assigned_to: "Resolver 89" }),
      row({ sys_mod_count: "2", sys_updated_at: "29/2/2016 03:00", incident_state: "Active", assigned_to: "Resolver 89", category: "Category 40" }),
      row({ sys_mod_count: "3", sys_updated_at: "29/2/2016 04:00", incident_state: "Active", assigned_to: "Resolver 89", category: "Category 40" }),
      row({ sys_mod_count: "4", sys_updated_at: "29/2/2016 11:29", incident_state: "Resolved", assigned_to: "Resolver 89", category: "Category 40" }),
      row({ sys_mod_count: "5", sys_updated_at: "5/3/2016 12:00", incident_state: "Closed", assigned_to: "Resolver 89", category: "Category 40", active: "false" }),
      row({ number: "INC0000046" }),
      row({ number: "INC0000046", sys_mod_count: "1", sys_updated_at: "29/2/2016 02:00", incident_state: "Awaiting User Info" }),
      row({ number: "INC0000046", sys_mod_count: "2", sys_updated_at: "29/2/2016 03:00", incident_state: "Resolved" }),
      row({ number: "INC0000046", sys_mod_count: "3", sys_updated_at: "29/2/2016 04:00", incident_state: "Active" }),
    ].join("\n") + "\n");
    const r = coverage(csv);
    expect(r.updates).toBe(8);
    expect(r.noTrackedChange).toBe(1);
    expect(r.autoClose).toBe(1);
    const verdict = (name: string) => r.kinds.find((k) => k.name.startsWith(name))?.verdicts;
    expect(verdict("recategorise")).toEqual({ allow: 1 });
    expect(verdict("change the assignee")).toEqual({ ask: 1 });
    // Starting work and putting on hold are let through; the same state written to a resolved ticket is a reopen, and refused.
    expect(verdict("start or resume work")).toEqual({ allow: 1 });
    expect(verdict("put on hold")).toEqual({ allow: 1 });
    expect(verdict("reopen")).toEqual({ deny: 1 });
    expect(verdict("resolve")).toEqual({ ask: 2 });
  });
});
