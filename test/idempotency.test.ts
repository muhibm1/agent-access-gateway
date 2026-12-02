import { afterEach, describe, expect, it } from "vitest";
import { PEOPLE, startHarness, type Harness } from "./helpers.js";

const { alice, carla } = PEOPLE;
let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

describe("client request ids make allowed writes idempotent", () => {
  it("admits: a repeat with the same id from the same person returns the first result and writes nothing", async () => {
    h = await startHarness();
    const args = { short_description: "Printer broken", client_request_id: "req-1" };
    const first = await h.call(alice, "create_incident", args);
    const again = await h.call(alice, "create_incident", args);
    expect(first.isError).toBe(false);
    expect(again.isError).toBe(false);
    expect(again.meta.number).toBe(first.meta.number);
    expect(again.meta.replayed).toBe(true);
    expect(h.mock.history()).toHaveLength(1);
    const note = { number: "INC0010002", note: "Called the user", client_request_id: "note-1" };
    await h.call(alice, "add_work_note", note);
    await h.call(alice, "add_work_note", note);
    expect(h.mock.history()).toHaveLength(2);
    const replay = (await h.records()).find((r) => r.detail === "idempotent.replay");
    expect(replay).toMatchObject({ stage: "result", subject: alice });
  });

  it("admits: concurrent repeats write once, and calls without an id are unaffected", async () => {
    h = await startHarness();
    const args = { short_description: "Scanner broken", client_request_id: "req-2" };
    const results = await Promise.all([h.call(alice, "create_incident", args), h.call(alice, "create_incident", args), h.call(alice, "create_incident", args)]);
    expect(new Set(results.map((r) => r.meta.number)).size).toBe(1);
    expect(h.mock.history()).toHaveLength(1);
    await h.call(alice, "create_incident", { short_description: "No id one" });
    await h.call(alice, "create_incident", { short_description: "No id one" });
    expect(h.mock.history()).toHaveLength(3);
  });

  it("denies: the same id with different content is refused and writes nothing", async () => {
    h = await startHarness();
    await h.call(alice, "create_incident", { short_description: "First", client_request_id: "req-3" });
    const other = await h.call(alice, "create_incident", { short_description: "Second", client_request_id: "req-3" });
    expect(other.isError).toBe(true);
    expect(other.meta).toMatchObject({ rule: "idempotency.mismatch" });
    expect(h.mock.history()).toHaveLength(1);
  });

  it("denies: another person using the same id gets their own write, never the first person's result", async () => {
    h = await startHarness();
    const a = await h.call(alice, "create_incident", { short_description: "Same text", client_request_id: "shared" });
    const c = await h.call(carla, "create_incident", { short_description: "Same text", client_request_id: "shared" });
    expect(c.meta.replayed).toBeUndefined();
    expect(c.meta.number).not.toBe(a.meta.number);
    expect(h.mock.history()).toHaveLength(2);
  });

  it("denies: a malformed id is refused, and a failed first attempt may be tried again", async () => {
    h = await startHarness();
    const bad = await h.call(alice, "create_incident", { short_description: "x", client_request_id: "bad id!" });
    expect(bad.isError).toBe(true);
    expect(h.mock.history()).toHaveLength(0);
    const missing = await h.call(alice, "add_work_note", { number: "INC0019999", note: "n", client_request_id: "retry-1" });
    expect(missing.isError).toBe(true);
    const ok = await h.call(alice, "add_work_note", { number: "INC0010002", note: "n", client_request_id: "retry-1" });
    expect(ok.isError).toBe(false);
    expect(h.mock.history()).toHaveLength(1);
  });
});
