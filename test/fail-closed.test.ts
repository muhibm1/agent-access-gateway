import { describe, expect, it } from "vitest";
import { errorKind } from "../src/pipeline.js";
import type { LimitStore } from "../src/limits.js";
import { PEOPLE, startHarness } from "./helpers.js";

/** An error shaped like the one node-postgres gives when the database's host name does not resolve. */
function lookupFailure(): Error {
  return Object.assign(new Error("getaddrinfo ENOTFOUND gateway-db"), { code: "ENOTFOUND", hostname: "gateway-db" });
}

/** A limit store that fails like a database that cannot be reached. */
const unreachable: LimitStore = {
  takeAll() { throw lookupFailure(); },
  incrementDaily() { throw lookupFailure(); },
};

const INTERNALS = /ENOTFOUND|gateway-db|getaddrinfo|pool|stack/i;

describe("a service the gateway depends on is down", () => {
  it("refuses in plain words with a reference, audits the refusal and echoes nothing internal", async () => {
    const h = await startHarness({ store: "memory", limitStore: unreachable });
    try {
      const r = await h.call(PEOPLE.alice, "list_my_incidents", {});
      expect(r.isError).toBe(true);
      expect(r.meta).toMatchObject({ verdict: "deny", rule: "gateway.unavailable" });
      expect(String(r.meta.message)).toMatch(/service it depends on is unavailable.*reference [0-9a-f]{16}/);
      expect(r.allText).not.toMatch(INTERNALS);
      const recs = await h.records();
      const refusal = recs.find((x) => x.ruleId === "gateway.unavailable");
      expect(refusal).toMatchObject({ stage: "decision", verdict: "deny", subject: PEOPLE.alice, tool: "list_my_incidents", detail: "error.ENOTFOUND" });
      expect(String(r.meta.message)).toContain(refusal!.requestId);
      const log = h.logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "fail_closed" || l.msg === "fail_closed" || JSON.stringify(l).includes("fail_closed"));
      expect(log).toBeDefined();
      expect(JSON.stringify(log)).toContain("\"audited\":true");
      expect(h.mock.history()).toHaveLength(0);
    } finally { await h.close(); }
  });

  it("logs a structured fail_closed event when the audit store is down too, and still refuses", async () => {
    const failAudit = { value: true };
    const h = await startHarness({ store: "memory", limitStore: unreachable, failAudit });
    try {
      const r = await h.call(PEOPLE.alice, "list_my_incidents", {});
      expect(r.meta).toMatchObject({ verdict: "deny", rule: "gateway.unavailable" });
      expect(r.allText).not.toMatch(INTERNALS);
      const line = h.logs.find((l) => l.includes("fail_closed"));
      expect(line).toBeDefined();
      expect(line).toContain("\"audited\":false");
      expect(line).toContain("error.ENOTFOUND");
    } finally { await h.close(); }
  });

  it("answers normally when nothing is down", async () => {
    const h = await startHarness({ store: "memory" });
    try {
      const r = await h.call(PEOPLE.alice, "list_my_incidents", {});
      expect(r.isError).toBe(false);
      expect(h.logs.some((l) => l.includes("fail_closed"))).toBe(false);
    } finally { await h.close(); }
  });

  it("fails closed when the shared database stops answering, for reads and writes alike", async () => {
    const h = await startHarness({ store: "postgres" });
    const pool = h.database!.db.pool;
    const { connect, query } = { connect: pool.connect.bind(pool), query: pool.query.bind(pool) };
    try {
      const before = h.mock.history().length;
      (pool as unknown as { connect: () => Promise<never> }).connect = () => Promise.reject(lookupFailure());
      (pool as unknown as { query: () => Promise<never> }).query = () => Promise.reject(lookupFailure());
      const read = await h.call(PEOPLE.alice, "list_my_incidents", {});
      const write = await h.call(PEOPLE.alice, "create_incident", { short_description: "Printer on fire", client_request_id: "fc-1" });
      for (const r of [read, write]) {
        expect(r.isError).toBe(true);
        expect(r.meta).toMatchObject({ verdict: "deny" });
        expect(["gateway.unavailable", "audit.unavailable"]).toContain(r.meta.rule);
        expect(r.allText).not.toMatch(INTERNALS);
      }
      expect(h.mock.history()).toHaveLength(before);
      expect(h.logs.some((l) => l.includes("fail_closed") || l.includes("audit_unavailable"))).toBe(true);
    } finally {
      (pool as unknown as { connect: typeof connect }).connect = connect;
      (pool as unknown as { query: typeof query }).query = query;
      await h.close();
    }
  });
});

describe("error kinds", () => {
  it("keeps only a code or a type name, never the message", () => {
    expect(errorKind(lookupFailure())).toBe("error.ENOTFOUND");
    expect(errorKind(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }))).toBe("error.57014");
    expect(errorKind(new TypeError("secret text"))).toBe("error.TypeError");
    expect(errorKind(Object.assign(new Error("x"), { code: "has spaces and secrets" }))).toBe("error.Error");
    expect(errorKind("a string")).toBe("error.unknown");
  });
});
