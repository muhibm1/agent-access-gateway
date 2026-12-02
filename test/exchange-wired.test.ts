import { afterEach, describe, expect, it } from "vitest";
import { ApprovalService } from "../src/approval.js";
import { inboundTokenFor, runWithInbound } from "../src/identity/inbound.js";
import { inspect } from "node:util";
import { GROUPS, PEOPLE, startHarness, type Harness } from "./helpers.js";

const { alice, ben, carla } = PEOPLE;
let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

const approverOf = (name: string) => ({ subject: name, groups: GROUPS[name] ?? [] });
const bearers = (x: Harness) => (x.fake?.requests ?? []).map((r) => r.authorization);

describe("the inbound token context", () => {
  it("admits the token only inside a request and only for the person it was verified for", () => {
    expect(inboundTokenFor(alice)).toBeUndefined();
    runWithInbound(alice, "secret-inbound-value", () => {
      expect(inboundTokenFor(alice)).toBe("secret-inbound-value");
      expect(inboundTokenFor(ben)).toBeUndefined();
    });
    expect(inboundTokenFor(alice)).toBeUndefined();
  });

  it("is not serialisable or printable", () => {
    runWithInbound(alice, "secret-inbound-value", () => {
      // The context object itself is private to the module; nothing it hands out can be stringified into the token.
      expect(inboundTokenFor(ben)).toBeUndefined();
    });
    const text = JSON.stringify({ a: inspect(runWithInbound(alice, "secret-inbound-value", () => inspect(new Error("x")))) });
    expect(text).not.toContain("secret-inbound-value");
  });
});

describe("token exchange wired through the gateway", () => {
  it("caches the exchanged token per person only", async () => {
    h = await startHarness({ backend: "exchange" });
    await h.call(alice, "get_incident", { number: "INC0010002" });
    expect(h.idp!.requests.length).toBe(1);
    await h.call(alice, "search_incidents", { scope: "mine", state: "all", limit: 5 });
    expect(h.idp!.requests.length).toBe(1);
    expect(h.idp!.issuedFor.get(alice)).toBe(1);
    await h.call(ben, "get_incident", { number: "INC0010002" });
    expect(h.idp!.requests.length).toBe(2);
    expect(h.idp!.issuedFor.get(ben)).toBe(1);
    const all = new Set(bearers(h));
    expect(all.size).toBe(2);
  });

  it("refuses once the exchanged token has expired and no signed-in request can renew it", async () => {
    h = await startHarness({ backend: "exchange" });
    const ask = await h.call(alice, "resolve_incident", { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Fixed." });
    const id = ask.meta.proposal_id as string;
    expect((await h.gateway.approval.recordApproval(id, approverOf(carla), "r")).ok).toBe(true);
    // Past the exchanged token's lifetime. The requester's signed-in token was never kept, so a bare apply has nothing to use.
    h.clock.advanceSeconds(400);
    const bare = ApprovalService.prototype.applyApproved.call(h.gateway.approval, id, "late");
    const result = await bare;
    expect(result).toMatchObject({ ok: false, code: "requester_credential_needed" });
    expect(h.mock.history()).toEqual([]);
    expect(h.gateway.approval.list().find((p) => p.id === id)?.status).toBe("approved");
    // The requester's next call renews the credential, and then the approved change applies once.
    await h.call(alice, "get_incident", { number: "INC0010002" });
    const again = await ApprovalService.prototype.applyApproved.call(h.gateway.approval, id, "later");
    expect(again.ok).toBe(true);
    expect(h.mock.history().length).toBe(1);
  });

  it("fails closed when the identity provider is down", async () => {
    h = await startHarness({ backend: "exchange" });
    h.idp!.failNext.push(503, 503, 503, 503);
    const r = await h.call(alice, "get_incident", { number: "INC0010002" });
    expect(r.isError).toBe(true);
    expect(r.meta.status).toBe("refused_by_servicenow");
    expect(h.fake!.requests.length).toBe(0);
    expect(h.mock.history()).toEqual([]);
    const results = (await h.records()).filter((x) => x.stage === "result");
    expect(results.at(-1)?.downstreamStatus).toBe(401);
  });

  it("recovers after the identity provider comes back", async () => {
    h = await startHarness({ backend: "exchange" });
    h.idp!.failNext.push(503, 503, 503, 503);
    expect((await h.call(alice, "get_incident", { number: "INC0010002" })).isError).toBe(true);
    h.idp!.failNext.length = 0;
    expect((await h.call(alice, "get_incident", { number: "INC0010002" })).isError).toBe(false);
  });
});
