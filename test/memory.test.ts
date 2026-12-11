import { afterEach, describe, expect, it } from "vitest";
import { APP, callWithToken, GROUPS, PEOPLE, startHarness, type Harness, type HarnessOptions } from "./helpers.js";
import type { DownstreamIdentity, ServiceNowClient } from "../src/servicenow/client.js";
import { buildTools } from "../src/tools.js";
import type { NoteStore } from "../src/memory/store.js";
import { PgNoteStore } from "../src/memory/store.js";
import { tokens } from "../src/memory/lineage.js";
import type { CallerIdentity } from "../src/types.js";

const { alice, ben, carla, tomas, hana } = PEOPLE;
const ALPHA = "group:service-desk-alpha";
let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

/** A gateway with memory turned on. */
async function withMemory(opts: HarnessOptions = {}): Promise<Harness> {
  return startHarness({ ...opts, gateway: { memory: {}, ...opts.gateway } });
}

/** What a person's agent gets back from recall: note name to visible lines. */
async function recall(hh: Harness, person: string, note?: string): Promise<Record<string, string[]>> {
  const r = await hh.call(person, "recall", note ? { note } : {});
  expect(r.isError).toBe(false);
  const notes = (r.data as { notes: Array<{ name: string; lines: string[] }> }).notes;
  return Object.fromEntries(notes.map((n) => [n.name, n.lines]));
}

/** The caller the gateway builds from a harness token, for calling the memory service directly. */
function callerOf(subject: string, groups = GROUPS[subject] ?? []): CallerIdentity {
  return { subject, groups, agentApp: APP, scopes: ["servicenow.read", "servicenow.write"] };
}

describe("memory is an opt-in extension", () => {
  it("with memory off the tool list is exactly the list without memory; with it on, five tools are added", async () => {
    h = await startHarness();
    const names = h.gateway.tools.map((t) => t.name);
    expect(names).toEqual(buildTools({ jira: false }).map((t) => t.name));
    expect(names.filter((n) => ["remember", "recall", "revise_note", "forget_note", "erase_person"].includes(n))).toEqual([]);
    expect(h.gateway.memory).toBeUndefined();
    await h.close();
    h = await withMemory();
    expect(h.gateway.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["remember", "recall", "revise_note", "forget_note", "erase_person"]));
  });

  it("a read only agent application may recall but not remember, and only the privacy office may erase", async () => {
    h = await withMemory();
    const ro = await h.token(alice, { azp: "agent-readonly" });
    const w = await callWithToken(h, ro, "remember", { note: "x", lines: ["something"] });
    expect(w.meta).toMatchObject({ verdict: "deny", rule: "D04-read-only-agent-apps" });
    const r = await callWithToken(h, ro, "recall", {});
    expect(r.isError).toBe(false);
    const e = await h.call(carla, "erase_person", { names: ["Hana Petrova"] });
    expect(e.meta).toMatchObject({ verdict: "deny" });
  });
});

describe("a note line follows the records it came from", () => {
  it("a line built from a confidential incident is shown only to group members who can read that incident", async () => {
    h = await withMemory();
    await h.call(carla, "get_incident", { number: "INC0010006" });
    const w = await h.call(carla, "remember", { note: "handover", audience: ALPHA, lines: ["Payslip discrepancy from last month is with HR", "Back on Thursday morning"] });
    expect(w.meta).toMatchObject({ verdict: "allow", note: "handover", added: 2 });
    expect(await recall(h, carla)).toEqual({ handover: ["Payslip discrepancy from last month is with HR", "Back on Thursday morning"] });
    // Alice is in the group but may not read HR incidents: she sees the line that rests on nothing she cannot read.
    expect(await recall(h, alice)).toEqual({ handover: ["Back on Thursday morning"] });
    // Ben is not in the group, so the note is not there for him at all.
    expect(await recall(h, ben)).toEqual({});
  });

  it("a record restricted after the note was written hides the line, and access coming back shows it again", async () => {
    h = await withMemory();
    await h.call(alice, "get_incident", { number: "INC0010002" });
    await h.call(alice, "remember", { note: "network", lines: ["VPN disconnects whenever a video call starts"] });
    expect(await recall(h, alice)).toEqual({ network: ["VPN disconnects whenever a video call starts"] });
    h.mock.rawModify("incident", "INC0010002", { category: "security", assignment_group: "security-operations" });
    expect(await recall(h, alice)).toEqual({});
    h.mock.rawModify("incident", "INC0010002", { category: "network", assignment_group: "service-desk-alpha" });
    expect(await recall(h, alice)).toEqual({ network: ["VPN disconnects whenever a video call starts"] });
  });

  it("a deleted record hides every line that rests on it, and only those", async () => {
    h = await withMemory();
    await h.call(alice, "get_incident", { number: "INC0010002" });
    await h.call(alice, "get_incident", { number: "INC0010007" });
    await h.call(alice, "remember", { note: "desk", lines: ["VPN disconnects whenever a video call starts", "Monitor flickers when the blinds are open"] });
    h.mock.rawDelete("incident", "INC0010002");
    expect(await recall(h, alice)).toEqual({ desk: ["Monitor flickers when the blinds are open"] });
  });

  it("a changed record removes the line that states the old value and keeps the rest", async () => {
    h = await withMemory();
    await h.call(alice, "get_incident", { number: "INC0010001" });
    await h.call(alice, "remember", { note: "laptop", lines: ["INC0010001 laptop shows a black screen", "INC0010001 is assigned to alice.okafor"] });
    const before = h.mock.rawRecord("incident", "INC0010001")!.description!;
    h.mock.rawModify("incident", "INC0010001", { description: "The laptop boots now but the fan is loud." });
    expect(await recall(h, alice)).toEqual({ laptop: ["INC0010001 is assigned to alice.okafor"] });
    // Changing it back does not bring the removed line back: it stated a value the record no longer held.
    h.mock.rawModify("incident", "INC0010001", { description: before });
    expect(await recall(h, alice)).toEqual({ laptop: ["INC0010001 is assigned to alice.okafor"] });
  });

  it("an old value that only the changed record held cannot be written back from the agent's context", async () => {
    h = await withMemory();
    h.mock.rawModify("incident", "INC0010002", { description: "Error code 40213 when the VPN drops." });
    await h.call(alice, "get_incident", { number: "INC0010002" });
    await h.call(alice, "remember", { note: "vpn", lines: ["VPN error 40213 on INC0010002"] });
    h.mock.rawModify("incident", "INC0010002", { description: "The VPN drops during calls." });
    expect(await recall(h, alice)).toEqual({});
    const again = await h.call(alice, "remember", { note: "vpn", lines: ["The old error was 40213"] });
    expect(again.meta).toMatchObject({ status: "refused" });
    expect(String(again.meta.message)).toMatch(/only a deleted or changed record held/);
  });

  it("a field hidden from contractors hides the line that rests on it, for them only", async () => {
    h = await withMemory();
    await h.call(alice, "get_incident", { number: "INC0010003" });
    // Alice keeps a vendor desk note (as if she were in that group); Tomas, a contractor in it, cannot see caller emails.
    await h.gateway.memory!.remember(callerOf(alice, ["service-desk-alpha", "vendor-desk"]), "group:vendor-desk", "vendor", ["Reach the caller at tomas.brandt@example.test", "Vendor portal login fails after the password change"]);
    expect(await recall(h, tomas)).toEqual({ vendor: ["Vendor portal login fails after the password change"] });
  });

  it("a line copied from one note into another keeps its sources, even after the agent's session has ended", async () => {
    h = await withMemory();
    await h.call(carla, "get_incident", { number: "INC0010006" });
    await h.call(carla, "remember", { note: "mine", lines: ["Payslip discrepancy from last month"] });
    h.clock.advanceSeconds(3 * 3600);
    expect(await recall(h, carla, "mine")).toEqual({ mine: ["Payslip discrepancy from last month"] });
    await h.call(carla, "remember", { note: "shared", audience: ALPHA, lines: ["Payslip discrepancy from last month", "Printer on floor two is fixed"] });
    expect(await recall(h, alice)).toEqual({ shared: ["Printer on floor two is fixed"] });
  });

  it("revising a group note keeps the lines the reviser cannot see", async () => {
    h = await withMemory();
    await h.call(carla, "get_incident", { number: "INC0010006" });
    await h.call(carla, "remember", { note: "handover", audience: ALPHA, lines: ["Payslip discrepancy from last month is with HR", "Printer on floor two jams"] });
    const r = await h.call(alice, "revise_note", { note: "handover", audience: ALPHA, lines: ["Printer on floor two is fixed"] });
    expect(r.meta).toMatchObject({ verdict: "allow", lines: 1 });
    expect(await recall(h, carla)).toEqual({ handover: ["Payslip discrepancy from last month is with HR", "Printer on floor two is fixed"] });
    await h.call(alice, "forget_note", { note: "handover", audience: ALPHA });
    expect(await recall(h, alice)).toEqual({});
    expect(await recall(h, carla)).toEqual({ handover: ["Payslip discrepancy from last month is with HR"] });
  });

  it("notes are kept only for the person or a group they belong to", async () => {
    h = await withMemory();
    const r = await h.call(alice, "remember", { note: "x", audience: "group:hr-case-team", lines: ["anything at all"] });
    expect(r.meta).toMatchObject({ status: "refused" });
    expect(await recall(h, carla)).toEqual({});
  });
});

describe("erasure", () => {
  it("removes what rests on a person's records, keeps the rest, blocks them from being written again and certifies it", async () => {
    h = await withMemory();
    await h.call(alice, "get_incident", { number: "INC0010001" });
    await h.call(alice, "remember", { note: "laptop", lines: ["Hana Petrova reported it, reach her on +1 555 0106", "Laptop shows a black screen after the update"] });
    const officer = await h.token(carla, { groups: ["privacy-office"] });
    const e = await callWithToken(h, officer, "erase_person", { names: ["Hana Petrova"], emails: ["hana.petrova@example.test"], phones: ["+1 555 0106"] });
    expect(e.meta).toMatchObject({ verdict: "allow", rule: "R19-privacy-office-erases-a-person", erased: true, certificate: { id: "ER-0001", complete: true, left: 0 } });
    expect(JSON.stringify(e.meta).toLowerCase()).not.toMatch(/hana|petrova|0106/);
    expect(await recall(h, alice)).toEqual({ laptop: ["Laptop shows a black screen after the update"] });
    for (const line of ["Hana Petrova called again", "Petrova's laptop is back", "Mail hana.petrova@example.test", "Call 555-0106"]) {
      const w = await h.call(alice, "remember", { note: "again", lines: [line] });
      expect(w.meta, line).toMatchObject({ status: "refused" });
    }
    // Reading her record again does not undo the block.
    await h.call(alice, "get_incident", { number: "INC0010001" });
    expect((await h.call(alice, "remember", { note: "again", lines: ["Caller is hana.petrova"] })).meta).toMatchObject({ status: "refused" });
    const state = await (h.gateway.memory as unknown as { deps: { store: NoteStore } }).deps.store.read();
    expect(JSON.stringify(state.notes).toLowerCase()).not.toMatch(/hana|petrova/);
    expect(JSON.stringify(state.blocked).toLowerCase()).not.toMatch(/hana|petrova/);
  });
});

describe("memory fails closed", () => {
  const broken: NoteStore = { read: async () => { throw new Error("db down"); }, update: async () => { throw new Error("db down"); } };

  it("a read is refused when what it shows cannot be noted, and a write reports done without the record text", async () => {
    h = await withMemory({ gateway: { memory: { store: broken } } });
    const r = await h.call(alice, "get_incident", { number: "INC0010001" });
    expect(r.meta).toMatchObject({ status: "failed" });
    expect(r.data).toBeUndefined();
    const w = await h.call(alice, "add_work_note", { number: "INC0010001", note: "Asked the caller to restart." });
    expect(w.meta).toMatchObject({ status: "done" });
    expect(w.data).toBeUndefined();
    expect(h.logs.some((l) => l.includes("memory_observe_failed"))).toBe(true);
  });

  it("recall is refused when the records behind a note cannot be checked", async () => {
    let down = false;
    h = await withMemory({
      wrapBackend: (sn) => new Proxy(sn, {
        get(target, prop) {
          if (prop === "get") return async (...a: Parameters<ServiceNowClient["get"]>) => { if (down) throw new Error("connection reset"); return target.get(...a); };
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(target) : v;
        },
      }) as ServiceNowClient & DownstreamIdentity,
    });
    await h.call(alice, "get_incident", { number: "INC0010002" });
    await h.call(alice, "remember", { note: "network", lines: ["VPN disconnects whenever a video call starts"] });
    down = true;
    const r = await h.call(alice, "recall", {});
    expect(r.meta).toMatchObject({ status: "failed" });
    expect(r.allText).not.toContain("VPN disconnects");
  });
});

describe("memory in the shared database", () => {
  it("keeps notes in gateway_memory, so another process sees them", async () => {
    h = await withMemory({ store: "postgres" });
    // Record text may hold characters the database cannot store; memory keeps it without them.
    h.mock.rawModify("incident", "INC0010002", { description: "The VPN disconnects whenever a video call starts.\u0000" });
    expect((await h.call(alice, "get_incident", { number: "INC0010002" })).isError).toBe(false);
    await h.call(alice, "remember", { note: "network", lines: ["VPN disconnects whenever a video call starts"] });
    const other = await new PgNoteStore(h.database!.db).read();
    expect(Object.values(other.notes).map((n) => n.lines.map((l) => l.text))).toEqual([["VPN disconnects whenever a video call starts"]]);
    expect(await recall(h, alice)).toEqual({ network: ["VPN disconnects whenever a video call starts"] });
  });
});

describe("tokens", () => {
  it("ties lines to records by dates, numbers, emails, ids and uncommon words, never by common ones", () => {
    expect([...tokens("Hana's payslip for INC0010006 on 2026-11-30, call +1 555 0106, OPS-12, still open")].sort()).toEqual(
      ["d1130", "inc0010006", "n0106", "n555", "ops-12", "whana", "wpayslip"].sort());
    expect(tokens(`Payroll discrepancy ${hana}`).has("wpetrova")).toBe(true);
  });
});
