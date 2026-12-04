import { describe, expect, it } from "vitest";
import type { WriteResult } from "../../src/servicenow/client.js";
import { caller } from "./setup.js";
import { passThrough, round2Rig } from "./round2-setup.js";

const RESOLVE = { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." };
const CARLA = { subject: "carla.mendes", groups: ["team-managers"] };

/**
 * A write whose reply times out may still be on its way to ServiceNow. The apply lease is meant to stop anyone from
 * writing the change again until it runs out; the process that holds the lease must be held to it too.
 */
async function timedOutRig() {
  const state: { delayNext: boolean; late: (() => Promise<WriteResult>) | undefined } = { delayNext: false, late: undefined };
  const r = await round2Rig({
    wrapServiceNow: (mock) => passThrough(mock, {
      update: (who, table, id, fields, opts) => {
        if (state.delayNext) {
          state.delayNext = false;
          // The request left the gateway; ServiceNow carries it out later, after the gateway gave up waiting.
          state.late = () => mock.update(who, table, id, fields, opts);
          return Promise.reject(new Error("The operation was aborted due to timeout"));
        }
        return mock.update(who, table, id, fields, opts);
      },
    }),
  });
  return { r, state };
}

describe("attack round 2: retry after a write timed out", () => {
  it("an immediate retry in the same process does not write the approved change a second time", async () => {
    const { r, state } = await timedOutRig();
    const alice = caller("alice.okafor");
    const ask = await r.gw.pipeline.call(alice, "q1", "resolve_incident", RESOLVE);
    const id = ask.meta.proposal_id as string;
    expect((await r.gw.approval.recordApproval(id, CARLA, "a1")).ok).toBe(true);

    state.delayNext = true;
    const first = await r.gw.pipeline.call(alice, "q2", "resolve_incident", RESOLVE);
    expect(first.meta.code).toBe("outcome_unknown");

    // The agent retries at once, while the first write is still in flight.
    const second = await r.gw.pipeline.call(alice, "q3", "resolve_incident", RESOLVE);
    await state.late?.();

    const writes = r.mock.history().filter((h) => h.correlationId === id);
    expect(writes).toHaveLength(1);
    expect(second.meta.status).not.toBe("done");
    expect(second.meta.code).toBe("in_progress");

    // Once the lease has run out the next retry finds the landed write and records it, without writing again.
    r.clock.advanceSeconds(121);
    const third = await r.gw.pipeline.call(alice, "q4", "resolve_incident", RESOLVE);
    expect(third.meta.status).toBe("done");
    expect(r.gw.approval.get(id)!.result?.recovered).toBe(true);
    expect(r.mock.history().filter((h) => h.correlationId === id)).toHaveLength(1);
  });

  it("a write that never reached ServiceNow is applied once after the lease runs out", async () => {
    const { r, state } = await timedOutRig();
    const alice = caller("alice.okafor");
    const ask = await r.gw.pipeline.call(alice, "q1", "resolve_incident", RESOLVE);
    const id = ask.meta.proposal_id as string;
    expect((await r.gw.approval.recordApproval(id, CARLA, "a1")).ok).toBe(true);

    state.delayNext = true;
    expect((await r.gw.pipeline.call(alice, "q2", "resolve_incident", RESOLVE)).meta.code).toBe("outcome_unknown");
    state.late = undefined; // this time the request was lost on the way

    r.clock.advanceSeconds(121);
    const retry = await r.gw.pipeline.call(alice, "q3", "resolve_incident", RESOLVE);
    expect(retry.meta.status).toBe("done");
    expect(r.gw.approval.get(id)!.result?.recovered).toBe(false);
    expect(r.mock.history().filter((h) => h.correlationId === id)).toHaveLength(1);
    // A further retry is answered from the applied proposal.
    const again = await r.gw.pipeline.call(alice, "q4", "resolve_incident", RESOLVE);
    expect(again.meta.already_applied).toBe(true);
    expect(r.mock.history().filter((h) => h.correlationId === id)).toHaveLength(1);
  });
});
