import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { Limiter, MemoryLimitStore, type LimitConfig } from "../src/limits.js";

const config: LimitConfig = {
  person: { capacity: 3, refillPerSecond: 1 },
  app: { capacity: 100, refillPerSecond: 100 },
  tool: { capacity: 100, refillPerSecond: 100 },
  global: { capacity: 100, refillPerSecond: 100 },
  dailyChangesPerPerson: 2,
};

function setup(over: Partial<LimitConfig> = {}) {
  const clock = new ManualClock("2026-12-01T10:00:00.000Z");
  return { clock, limiter: new Limiter(new MemoryLimitStore(), clock, { ...config, ...over }) };
}

const call = (subject = "alice", agentApp = "app", tool = "get_incident") => ({ subject, agentApp, tool });

describe("limits", () => {
  it("person bucket: admits up to the burst, then refuses with a retry time, then admits after refill", () => {
    const { limiter, clock } = setup();
    for (let i = 0; i < 3; i++) expect(limiter.checkRequest(call()).ok).toBe(true);
    const r = limiter.checkRequest(call());
    expect(r).toEqual({ ok: false, limit: "person", retryAfterSeconds: 1 });
    clock.advanceSeconds(1);
    expect(limiter.checkRequest(call()).ok).toBe(true);
  });

  it("one person's use does not use up another person's bucket", () => {
    const { limiter } = setup();
    for (let i = 0; i < 3; i++) limiter.checkRequest(call("alice"));
    expect(limiter.checkRequest(call("alice")).ok).toBe(false);
    expect(limiter.checkRequest(call("ben")).ok).toBe(true);
  });

  it("agent application bucket is shared by every person using that application", () => {
    const { limiter } = setup({ app: { capacity: 2, refillPerSecond: 0.5 } });
    expect(limiter.checkRequest(call("a", "bot")).ok).toBe(true);
    expect(limiter.checkRequest(call("b", "bot")).ok).toBe(true);
    expect(limiter.checkRequest(call("c", "bot"))).toEqual({ ok: false, limit: "app", retryAfterSeconds: 2 });
    expect(limiter.checkRequest(call("c", "other-bot")).ok).toBe(true);
  });

  it("tool bucket and global bucket", () => {
    const t = setup({ tool: { capacity: 1, refillPerSecond: 1 } });
    expect(t.limiter.checkRequest(call("a", "x", "search_incidents")).ok).toBe(true);
    expect(t.limiter.checkRequest(call("b", "y", "search_incidents"))).toMatchObject({ ok: false, limit: "tool" });
    expect(t.limiter.checkRequest(call("b", "y", "get_incident")).ok).toBe(true);
    const g = setup({ global: { capacity: 2, refillPerSecond: 1 } });
    g.limiter.checkRequest(call("a", "x", "t1"));
    g.limiter.checkRequest(call("b", "y", "t2"));
    expect(g.limiter.checkRequest(call("c", "z", "t3"))).toMatchObject({ ok: false, limit: "global" });
  });

  it("a refused call takes nothing from the other buckets", () => {
    const { limiter } = setup({ tool: { capacity: 1, refillPerSecond: 0.001 }, person: { capacity: 5, refillPerSecond: 0 } });
    expect(limiter.checkRequest(call("a", "bot", "t1")).ok).toBe(true);
    for (let i = 0; i < 10; i++) expect(limiter.checkRequest(call("a", "bot", "t1")).ok).toBe(false);
    // The person bucket was only charged once: four tokens remain for other tools.
    for (let i = 0; i < 4; i++) expect(limiter.checkRequest(call("a", "bot", `t-other-${i}`)).ok).toBe(true);
    expect(limiter.checkRequest(call("a", "bot", "t-last")).ok).toBe(false);
  });

  it("daily cap on changes: admits up to the cap, refuses with the time to midnight UTC, resets next day", () => {
    const { limiter, clock } = setup();
    expect(limiter.consumeChange("alice").ok).toBe(true);
    expect(limiter.consumeChange("alice").ok).toBe(true);
    const r = limiter.consumeChange("alice");
    expect(r).toEqual({ ok: false, limit: "daily_changes", retryAfterSeconds: 14 * 3600 });
    expect(limiter.consumeChange("ben").ok).toBe(true);
    clock.advanceSeconds(14 * 3600);
    expect(limiter.consumeChange("alice").ok).toBe(true);
  });
});
