import { afterEach, describe, expect, it } from "vitest";
import { PEOPLE, startHarness, type Harness } from "./helpers.js";

const { alice } = PEOPLE;
let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

/** A fetch that lets the first create reach ServiceNow, then loses its reply, as a dropped connection would. */
function losingFirstCreate(): typeof fetch {
  let lost = false;
  return async (input, init) => {
    const res = await fetch(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!lost && init?.method === "POST" && /\/api\/now\/table\/incident$/.test(new URL(url).pathname)) {
      lost = true;
      await res.body?.cancel();
      throw new TypeError("fetch failed: connection reset");
    }
    return res;
  };
}

describe("a write whose reply is lost", () => {
  it("is found by its correlation id before anything is said, and a retry does not write it again", async () => {
    h = await startHarness({ backend: "rest", rest: { fetch: losingFirstCreate() } });
    const before = h.mock.history().length;
    const first = await h.call(alice, "create_incident", { short_description: "Laptop will not boot", client_request_id: "lost-1" });
    expect(first.meta).toMatchObject({ status: "done", recovered: true });
    const retry = await h.call(alice, "create_incident", { short_description: "Laptop will not boot", client_request_id: "lost-1" });
    expect(retry.meta).toMatchObject({ status: "done", replayed: true });
    expect(h.mock.history().length - before).toBe(1);
  });

  it("without a client request id is reported as unknown, never as nothing done", async () => {
    h = await startHarness({ backend: "rest", rest: { fetch: losingFirstCreate() } });
    const r = await h.call(alice, "create_incident", { short_description: "Laptop will not boot" });
    expect(r.meta).toMatchObject({ status: "outcome_unknown" });
    expect(String(r.meta.message)).toContain("may have been made");
  });
});

describe("the tool list", () => {
  it("has no Jira tools unless Jira is behind the gateway", async () => {
    h = await startHarness();
    expect(h.gateway.tools.some((t) => t.name.includes("jira"))).toBe(false);
  });
});
