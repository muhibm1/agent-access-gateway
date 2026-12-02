import { afterEach, describe, expect, it } from "vitest";
import { PEOPLE, startHarness, toolCallBody, type Harness } from "./helpers.js";

let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

describe("failed sign-ins are limited per source", () => {
  it("admits: failures within the allowance get 401 and one audit line each, and a valid token is never refused", async () => {
    h = await startHarness();
    const bad = await h.token(PEOPLE.alice, { signWithOtherKey: true });
    for (let i = 0; i < 10; i++) expect((await h.raw(bad, toolCallBody("whoami"))).status).toBe(401);
    expect((await h.records()).filter((r) => r.stage === "signin")).toHaveLength(10);
    // The source is now at its allowance; a valid token from it still works.
    expect((await h.raw(await h.token(PEOPLE.alice), toolCallBody("whoami"))).status).toBe(200);
  });

  it("denies: past the allowance the source gets 429 with Retry-After, and the log holds one line for the burst, not one per request", async () => {
    h = await startHarness();
    const bad = await h.token(PEOPLE.alice, { signWithOtherKey: true });
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 40; i++) {
      const r = await h.raw(bad, toolCallBody("whoami"));
      statuses.push(r.status);
      if (r.status === 429) retryAfter = r.headers.get("retry-after");
    }
    expect(statuses.filter((s) => s === 401)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(30);
    expect(Number(retryAfter)).toBeGreaterThan(0);
    const sign = (await h.records()).filter((r) => r.stage === "signin");
    expect(sign).toHaveLength(11); // ten individual lines and one "limit started" line
    expect(sign[10]).toMatchObject({ ruleId: "signin.rate_limited" });
    expect(sign[10]!.detail).toMatch(/^src_[0-9a-f]{12}\.limit_started$/);

    // When the window closes the suppressed refusals are summarised once.
    h.clock.advanceSeconds(61);
    expect((await h.raw(bad, toolCallBody("whoami"))).status).toBe(401);
    const after = (await h.records()).filter((r) => r.ruleId === "signin.rate_limited.summary");
    expect(after).toHaveLength(1);
    expect(after[0]!.detail).toMatch(/\.suppressed_29$/);
  });

  it("admits again once the window has passed, and denies a source its own refusals when it also sends no token", async () => {
    h = await startHarness();
    for (let i = 0; i < 12; i++) await h.raw(undefined, toolCallBody("whoami"));
    expect((await h.raw(undefined, toolCallBody("whoami"))).status).toBe(429);
    h.clock.advanceSeconds(61);
    expect((await h.raw(undefined, toolCallBody("whoami"))).status).toBe(401);
  });
});
