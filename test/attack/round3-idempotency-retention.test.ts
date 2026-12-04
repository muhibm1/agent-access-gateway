import { afterEach, describe, expect, it } from "vitest";
import { runRetention } from "../../src/store/retention.js";
import { PEOPLE } from "../helpers.js";
import { sharedWorld, stalling, startNode, until, type World } from "../pg-node.js";
import { caller } from "./setup.js";

const { alice } = PEOPLE;
const DAY = 86_400;
let w: World | undefined;
afterEach(async () => { await w?.close(); w = undefined; });

/**
 * Retention forgets a client request id some time after its outcome is recorded; a repeat after that runs as new.
 * The clock for that must start when the outcome was recorded. A request whose first attempt stopped mid-write can be
 * resolved much later, by a retry that finds the landed write: that outcome is fresh, whatever the age of the claim.
 */
describe("attack round 3: client request ids are kept for the retention window after their outcome", () => {
  const args = { short_description: "Printer on fire", client_request_id: "crid-retention" };

  it("keeps an outcome recorded today for a request first claimed eight days ago, so a repeat writes nothing", async () => {
    w = await sharedWorld();
    const s = stalling(w.mock);
    const a = await startNode(w, { servicenow: s.servicenow });
    const b = await startNode(w);
    s.stall.mode = "after";
    void a.gw.pipeline.call(caller(alice), "req-first", "create_incident", args);
    await until(() => w!.mock.history().length === 1, "the first write");

    // The agent comes back eight days later with the same id: the write is found and its outcome recorded now.
    w.clock.advanceSeconds(8 * DAY);
    const late = await b.gw.pipeline.call(caller(alice), "req-late", "create_incident", args);
    expect(late.meta).toMatchObject({ recovered: true });

    w.clock.advanceSeconds(3600);
    const removed = await runRetention(b.db, w.clock);
    expect(removed?.idempotency_keys).toBe(0);
    const again = await b.gw.pipeline.call(caller(alice), "req-again", "create_incident", args);
    expect(again.meta).toMatchObject({ replayed: true, number: late.meta.number });
    expect(w.mock.history()).toHaveLength(1);
  });

  it("still forgets an outcome once the window has passed since it was recorded", async () => {
    w = await sharedWorld();
    const b = await startNode(w);
    const first = await b.gw.pipeline.call(caller(alice), "req-1", "create_incident", args);
    expect(first.ok).toBe(true);
    w.clock.advanceSeconds(6 * DAY);
    expect((await runRetention(b.db, w.clock))?.idempotency_keys).toBe(0);
    w.clock.advanceSeconds(DAY + 60);
    expect((await runRetention(b.db, w.clock))?.idempotency_keys).toBe(1);
  });
});
