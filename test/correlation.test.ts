import { afterEach, describe, expect, it } from "vitest";
import { PEOPLE, startHarness, type Harness } from "./helpers.js";

const { alice } = PEOPLE;
let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

describe("correlation ids on writes", () => {
  it("admits: a create carries the request id into the history row and the intent and result records", async () => {
    h = await startHarness();
    const out = await h.call(alice, "create_incident", { short_description: "Printer broken" });
    expect(out.isError).toBe(false);
    const hist = h.mock.history();
    expect(hist).toHaveLength(1);
    expect(hist[0]!.correlationId).toMatch(/^[0-9a-f]{16}\.\d+$/);
    const recs = (await h.records()).filter((r) => r.tool === "create_incident");
    expect(recs.map((r) => r.stage)).toEqual(["intent", "result"]);
    expect(recs.every((r) => r.correlationId === hist[0]!.correlationId)).toBe(true);
    expect(recs[1]!.writeSeq).toBe(hist[0]!.seq);
  });

  it("denies: when the result record cannot be written the caller gets an error, a log line, and a marker record", async () => {
    h = await startHarness();
    // Let the intent through, then fail every result record.
    const records = h.gateway.audit;
    const original = records.record.bind(records);
    let calls = 0;
    records.record = (input) => { calls++; if (input.stage === "result") return Promise.reject(new Error("disk full")); return original(input); };
    const out = await h.call(alice, "create_incident", { short_description: "Scanner broken" });
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(out.isError).toBe(true);
    expect(out.meta).toMatchObject({ ok: false, rule: "audit.result_unavailable", status: "unrecorded" });
    expect(h.mock.history()).toHaveLength(1);
    expect(h.logs.some((l) => l.includes("audit_result_unavailable") && l.includes(h!.mock.history()[0]!.correlationId!))).toBe(true);
    const marker = (await h.records()).find((r) => r.ruleId === "audit.result_unavailable");
    expect(marker).toMatchObject({ writeSeq: 1, detail: "result_not_recorded" });
  });
});
