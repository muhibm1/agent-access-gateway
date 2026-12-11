import { afterEach, describe, expect, it } from "vitest";
import { PEOPLE, startHarness, type Harness } from "./helpers.js";
import { type Deletion, type DeletionFeed, ServiceNowDeletionFeed, sweepDeletions } from "../src/memory/deletions.js";
import type { NoteStore } from "../src/memory/store.js";

const { alice } = PEOPLE;
let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

/** The note store behind a harness's memory, for reading what the gateway keeps at rest. */
function storeOf(hh: Harness): NoteStore {
  return (hh.gateway.memory as unknown as { deps: { store: NoteStore } }).deps.store;
}

/** A feed that reports a fixed list of deletions, honouring the inclusive cursor and the page size. */
function feedOf(deletions: Deletion[]): DeletionFeed & { reads: Array<string | undefined> } {
  const reads: Array<string | undefined> = [];
  return {
    reads,
    async read(since, limit) {
      reads.push(since);
      return deletions.filter((d) => since === undefined || d.at >= since).slice(0, limit);
    },
  };
}

const VPN = "The VPN disconnects whenever a video call starts.";

/** Alice reads two incidents and keeps a note with a line from each; returns the sys_id of INC0010002. */
async function setUp(): Promise<string> {
  h = await startHarness({ gateway: { memory: {} } });
  await h.call(alice, "get_incident", { number: "INC0010002" });
  await h.call(alice, "get_incident", { number: "INC0010007" });
  await h.call(alice, "remember", { note: "desk", lines: ["VPN disconnects whenever a video call starts", "Monitor flickers when the blinds are open"] });
  const sysId = h.mock.rawRecord("incident", "INC0010002")!.sys_id!;
  return sysId;
}

describe("a deletion feed purges a deleted record's text from memory", () => {
  it("before the sweep the deleted text is still at rest; after it, nothing of it is left and other lines stay", async () => {
    const sysId = await setUp();
    h!.mock.rawDelete("incident", "INC0010002");
    // Recall already hides the line, because recall re-reads the record...
    const r = await h!.call(alice, "recall", {});
    expect((r.data as { notes: Array<{ lines: string[] }> }).notes[0]!.lines).toEqual(["Monitor flickers when the blinds are open"]);
    // ...but the record's words are still stored in the gateway: the gap the feed closes.
    expect(JSON.stringify(await storeOf(h!).read())).toContain("disconnects whenever a video call");

    const result = await sweepDeletions(feedOf([{ table: "incident", record: sysId, at: "2026-12-11 05:00:00" }]), storeOf(h!));
    expect(result).toMatchObject({ read: 1, applied: 1, cursor: "2026-12-11 05:00:00" });
    expect(result.sourcesWiped).toBeGreaterThan(0);
    expect(result.linesRemoved).toBe(1);

    const state = await storeOf(h!).read();
    const atRest = JSON.stringify(state);
    expect(atRest).not.toContain("disconnects whenever a video call");
    expect(atRest).not.toContain(VPN);
    expect(atRest).not.toContain(sysId);
    expect(Object.values(state.notes).flatMap((n) => n.lines.map((l) => l.text))).toEqual(["Monitor flickers when the blinds are open"]);
    const after = await h!.call(alice, "recall", {});
    expect((after.data as { notes: Array<{ lines: string[] }> }).notes[0]!.lines).toEqual(["Monitor flickers when the blinds are open"]);
  });

  it("a second sweep reads from the cursor and changes nothing; deletions of records memory never held are ignored", async () => {
    const sysId = await setUp();
    h!.mock.rawDelete("incident", "INC0010002");
    const feed = feedOf([
      { table: "incident", record: "0".repeat(32), at: "2026-12-11 04:00:00" },
      { table: "incident", record: sysId, at: "2026-12-11 05:00:00" },
    ]);
    const first = await sweepDeletions(feed, storeOf(h!));
    expect(first).toMatchObject({ read: 2, applied: 1 });
    const snapshot = JSON.stringify(await storeOf(h!).read());
    const second = await sweepDeletions(feed, storeOf(h!));
    expect(second).toMatchObject({ read: 1, applied: 0, sourcesWiped: 0, linesRemoved: 0 });
    expect(feed.reads).toEqual([undefined, "2026-12-11 05:00:00"]);
    expect(JSON.stringify(await storeOf(h!).read())).toBe(snapshot);
  });

  it("a line whose words another live record also holds survives the deletion of one of them", async () => {
    h = await startHarness({ gateway: { memory: {} } });
    h.mock.rawModify("incident", "INC0010007", { description: "Same issue as the other desk: VPN disconnects whenever a video call starts." });
    await h.call(alice, "get_incident", { number: "INC0010002" });
    await h.call(alice, "get_incident", { number: "INC0010007" });
    await h.call(alice, "remember", { note: "desk", lines: ["VPN disconnects whenever a video call starts"] });
    const sysId = h.mock.rawRecord("incident", "INC0010002")!.sys_id!;
    h.mock.rawDelete("incident", "INC0010002");
    await sweepDeletions(feedOf([{ table: "incident", record: sysId, at: "2026-12-11 05:00:00" }]), storeOf(h));
    const r = await h.call(alice, "recall", {});
    expect((r.data as { notes: Array<{ lines: string[] }> }).notes[0]!.lines).toEqual(["VPN disconnects whenever a video call starts"]);
    expect(JSON.stringify(await storeOf(h).read())).not.toContain(sysId);
  });

  it("a feed that fails part way keeps nothing from the failed page and moves no cursor", async () => {
    const sysId = await setUp();
    h!.mock.rawDelete("incident", "INC0010002");
    const before = JSON.stringify(await storeOf(h!).read());
    const failing: DeletionFeed = { async read() { throw new Error("feed down"); } };
    await expect(sweepDeletions(failing, storeOf(h!))).rejects.toThrow("feed down");
    expect(JSON.stringify(await storeOf(h!).read())).toBe(before);
    // Once the feed answers again, the deletion is applied.
    const ok = await sweepDeletions(feedOf([{ table: "incident", record: sysId, at: "2026-12-11 05:00:00" }]), storeOf(h!));
    expect(ok.applied).toBe(1);
  });

  it("pages through more deletions than one page holds, and stops when a full page cannot move the cursor", async () => {
    h = await startHarness({ gateway: { memory: {} } });
    const many: Deletion[] = Array.from({ length: 7 }, (_, i) => ({ table: "incident", record: String(i).padStart(32, "a"), at: `2026-12-11 05:00:0${i}` }));
    const feed = feedOf(many);
    const r = await sweepDeletions(feed, storeOf(h), 3);
    expect(r.cursor).toBe("2026-12-11 05:00:06");
    expect(feed.reads).toEqual([undefined, "2026-12-11 05:00:02", "2026-12-11 05:00:04", "2026-12-11 05:00:06"]);
    const sameSecond: Deletion[] = Array.from({ length: 5 }, (_, i) => ({ table: "incident", record: String(i).padStart(32, "b"), at: "2026-12-11 06:00:00" }));
    const stuck = feedOf(sameSecond);
    await sweepDeletions(stuck, storeOf(h), 2);
    // First page moves the cursor to 06:00:00; the second page starts and ends there, so the sweep stops.
    expect(stuck.reads).toEqual(["2026-12-11 05:00:06", "2026-12-11 06:00:00"]);
  });
});

describe("the ServiceNow deletion feed", () => {
  /** A fetch that records the request and answers with the given status and body. */
  function fakeFetch(status: number, body: unknown) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    return { f, calls };
  }

  it("reads sys_audit_delete for the chosen tables from the cursor, oldest first, with its own credential", async () => {
    const good = "a".repeat(32);
    const { f, calls } = fakeFetch(200, { result: [
      { tablename: "incident", documentkey: good, sys_created_on: "2026-12-11 05:00:00" },
      { tablename: "incident", documentkey: "not-a-sys-id", sys_created_on: "2026-12-11 05:00:01" },
      { tablename: "Incident; drop", documentkey: good, sys_created_on: "2026-12-11 05:00:02" },
      { tablename: "incident", documentkey: good },
    ] });
    const feed = new ServiceNowDeletionFeed({ baseUrl: "https://example.service-now.com/login.do?x=1", authorization: async () => "Bearer deletion-reader", tables: ["incident", "kb_knowledge"], fetch: f });
    const out = await feed.read("2026-12-11 04:59:59", 100);
    expect(out).toEqual([{ table: "incident", record: good, at: "2026-12-11 05:00:00" }]);
    const u = new URL(calls[0]!.url);
    expect(u.origin + u.pathname).toBe("https://example.service-now.com/api/now/table/sys_audit_delete");
    expect(u.searchParams.get("sysparm_query")).toBe("tablenameINincident,kb_knowledge^sys_created_on>=2026-12-11 04:59:59^ORDERBYsys_created_on^ORDERBYsys_id");
    expect(u.searchParams.get("sysparm_fields")).toBe("tablename,documentkey,sys_created_on");
    expect(u.searchParams.get("sysparm_limit")).toBe("100");
    expect((calls[0]!.init!.headers as Record<string, string>).Authorization).toBe("Bearer deletion-reader");
    expect(calls[0]!.init!.redirect).toBe("manual");
  });

  it("refuses plain http, bad table names and a cursor that could change the query, and fails on any error status", async () => {
    const auth = async () => "Bearer x";
    expect(() => new ServiceNowDeletionFeed({ baseUrl: "http://example.test", authorization: auth, tables: ["incident"] })).toThrow(/https/);
    expect(() => new ServiceNowDeletionFeed({ baseUrl: "https://example.test", authorization: auth, tables: ["incident^ORtablename=x"] })).toThrow(/table/);
    const { f } = fakeFetch(403, { error: {} });
    const feed = new ServiceNowDeletionFeed({ baseUrl: "https://example.test", authorization: auth, tables: ["incident"], fetch: f });
    await expect(feed.read("2026-12-11^ORtablename=sys_user", 10)).rejects.toThrow(/cursor/);
    await expect(feed.read(undefined, 10)).rejects.toThrow(/403/);
    const bad = fakeFetch(200, { result: "nope" });
    await expect(new ServiceNowDeletionFeed({ baseUrl: "https://example.test", authorization: auth, tables: ["incident"], fetch: bad.f }).read(undefined, 10)).rejects.toThrow(/cannot read/);
  });
});
