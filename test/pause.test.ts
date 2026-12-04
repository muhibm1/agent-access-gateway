import { createLocalJWKSet } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { adminCommand } from "../src/admin.js";
import { readRecords } from "../src/audit.js";
import { parseAuditKey } from "../src/auditkey.js";
import type { GatewaySettings } from "../src/config.js";
import { Logger } from "../src/log.js";
import { PauseNotRecordedError } from "../src/pause.js";
import type { DownstreamIdentity, ServiceNowClient } from "../src/servicenow/client.js";
import type { MockServiceNow } from "../src/servicenow/mock/instance.js";
import { DEFAULT_RETENTION } from "../src/store/retention.js";
import { caller } from "./attack/setup.js";
import { type ApproverHarness, csrfOf, hashOf, startApprover } from "./approver-harness.js";
import { ALLOWED_APPS, ISSUER, PEOPLE, RESOURCE, startHarness, testKeys } from "./helpers.js";
import { sharedWorld, startNode, type World } from "./pg-node.js";

const { alice, carla } = PEOPLE;
const NEW_INCIDENT = { short_description: "Printer on fire" };
let w: World | undefined;
let a: ApproverHarness | undefined;
afterEach(async () => {
  await w?.close(); w = undefined;
  await a?.close(); a = undefined;
});

/** A ServiceNow whose writes wait until released, so a call can be held in flight. */
function gated(mock: MockServiceNow): { servicenow: ServiceNowClient & DownstreamIdentity; entered: Promise<void>; release(): void } {
  let release!: () => void;
  let entered!: () => void;
  const open = new Promise<void>((r) => { release = r; });
  const reached = new Promise<void>((r) => { entered = r; });
  const servicenow = new Proxy(mock, {
    get(target, key) {
      if (key === "create") {
        return async (...args: unknown[]) => {
          entered();
          await open;
          return (Reflect.get(target, key) as (...x: unknown[]) => Promise<unknown>).apply(target, args);
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(target) : v;
    },
  }) as unknown as ServiceNowClient & DownstreamIdentity;
  return { servicenow, entered: reached, release };
}

describe("the pause switch across replicas", () => {
  it("a pause set at one process refuses new calls at every process, audited, and a resume lets them in again", async () => {
    w = await sharedWorld();
    const n1 = await startNode(w);
    const n2 = await startNode(w);
    expect((await n2.gw.pipeline.call(caller(alice), "req-before", "list_my_incidents", {})).ok).toBe(true);

    await n1.gw.pause.set(true, "ops.lee", "suspected misuse");
    for (const [n, id] of [[n1, "req-p1"], [n2, "req-p2"]] as const) {
      for (const tool of ["list_my_incidents", "create_incident"]) {
        const r = await n.gw.pipeline.call(caller(alice), `${id}-${tool}`, tool, tool === "create_incident" ? NEW_INCIDENT : {});
        expect(r.ok).toBe(false);
        expect(r.meta).toMatchObject({ verdict: "deny", rule: "gateway.paused" });
        expect(String(r.meta.message)).toMatch(/paused by its operators/);
      }
    }
    expect(w.mock.history()).toHaveLength(0);
    expect(await n2.gw.pause.state()).toMatchObject({ paused: true, changedBy: "ops.lee", reason: "suspected misuse" });

    await n2.gw.pause.set(false, "ops.lee", "all clear");
    const after = await n1.gw.pipeline.call(caller(alice), "req-after", "create_incident", NEW_INCIDENT);
    expect(after.ok).toBe(true);
    expect(w.mock.history()).toHaveLength(1);

    const recs = await readRecords(n1.gw.auditStore);
    expect(recs.filter((r) => r.ruleId === "gateway.paused" && r.tool === "admin.pause")).toHaveLength(1);
    expect(recs.filter((r) => r.ruleId === "gateway.resumed" && r.tool === "admin.pause")).toHaveLength(1);
    expect(recs.find((r) => r.ruleId === "gateway.paused" && r.tool === "admin.pause")).toMatchObject({ subject: "ops.lee", verdict: "deny" });
    expect(recs.filter((r) => r.ruleId === "gateway.paused" && r.tool !== "admin.pause")).toHaveLength(4);
  });

  it("lets a call already past the switch finish, and refuses the next one", async () => {
    w = await sharedWorld();
    const g = gated(w.mock);
    const n1 = await startNode(w, { servicenow: g.servicenow });
    const n2 = await startNode(w);
    const running = n1.gw.pipeline.call(caller(alice), "req-inflight", "create_incident", NEW_INCIDENT);
    await g.entered;
    await n2.gw.pause.set(true, "ops.lee", "stop new work");
    g.release();
    expect((await running).ok).toBe(true);
    expect(w.mock.history()).toHaveLength(1);
    const next = await n1.gw.pipeline.call(caller(alice), "req-next", "create_incident", NEW_INCIDENT);
    expect(next.meta).toMatchObject({ rule: "gateway.paused" });
    expect(w.mock.history()).toHaveLength(1);
  });

  it("is set and cleared by the admin command with the gateway's own settings", async () => {
    w = await sharedWorld();
    const n1 = await startNode(w);
    const keys = await testKeys();
    const settings: GatewaySettings = {
      issuer: ISSUER, resource: RESOURCE, jwksUrl: "https://unused.invalid/jwks", allowedApps: ALLOWED_APPS, port: 0, host: "127.0.0.1",
      auditFile: w.auditPath, auditKey: parseAuditKey(process.env.GATEWAY_AUDIT_KEY!), servicenow: { mode: "mock" },
      database: { url: w.test.url, connectTimeoutMs: 5000, statementTimeoutMs: 10000 }, auditExport: "file", retention: { ...DEFAULT_RETENTION, intervalSeconds: 3600 },
    };
    const o = { keys: createLocalJWKSet(keys.jwks), servicenow: w.mock, clock: w.clock, logger: new Logger(() => undefined) };
    expect((await adminCommand(["pause", "--by", "ops.lee"], settings, o)).code).toBe(2);
    expect((await adminCommand(["explode"], settings, o)).code).toBe(2);
    expect((await adminCommand(["status"], settings, o)).output).toMatch(/running \(never paused\)/);
    const paused = await adminCommand(["pause", "--by", "ops.lee", "--reason", "maintenance window"], settings, o);
    expect(paused).toMatchObject({ code: 0 });
    expect(paused.output).toMatch(/^paused since .* by ops\.lee: maintenance window/);
    expect((await n1.gw.pipeline.call(caller(alice), "req-admin", "list_my_incidents", {})).meta).toMatchObject({ rule: "gateway.paused" });
    expect((await adminCommand(["resume", "--by", "ops.lee", "--reason", "done"], settings, o)).code).toBe(0);
    expect((await n1.gw.pipeline.call(caller(alice), "req-admin-2", "list_my_incidents", {})).ok).toBe(true);
    const { database: _d, ...noDb } = settings;
    expect((await adminCommand(["status"], noDb, o)).code).toBe(2);
  });
});

describe("a change to the switch that cannot be audited", () => {
  it("is not made, and the gateway keeps running", async () => {
    const failAudit = { value: false };
    const h = await startHarness({ store: "memory", failAudit });
    try {
      failAudit.value = true;
      await expect(h.gateway.pause.set(true, "ops.lee", "x")).rejects.toBeInstanceOf(PauseNotRecordedError);
      expect((await h.gateway.pause.state()).paused).toBe(false);
      failAudit.value = false;
      expect((await h.call(alice, "list_my_incidents", {})).isError).toBe(false);
      await expect(h.gateway.pause.set(true, " ", "x")).rejects.toThrow(/operator/);
      await expect(h.gateway.pause.set(true, "ops.lee", "")).rejects.toThrow(/reason/);
      expect((await h.gateway.pause.state()).paused).toBe(false);
    } finally { await h.close(); }
  });
});

describe("the approval page while paused", () => {
  it("refuses to approve, audited, and approves once resumed", async () => {
    a = await startApprover();
    const args = { number: "INC0010002", close_code: "Solved (Permanently)", close_notes: "Replaced the network cable." };
    const asked = await a.h.call(alice, "resolve_incident", args);
    const id = asked.meta.proposal_id as string;
    const { browser } = await a.signIn(carla);
    const detail = await browser.go(`${a.url}/proposals/${id}`);
    await a.h.gateway.pause.set(true, "ops.lee", "freeze");
    const refused = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(detail.text), hash: hashOf(detail.text) } });
    expect(refused.status).toBe(503);
    expect(refused.text).toMatch(/paused by its operators/);
    expect(a.h.gateway.approval.get(id)?.status).toBe("pending");
    expect((await a.h.records()).some((r) => r.ruleId === "approver.approve.paused")).toBe(true);
    await a.h.gateway.pause.set(false, "ops.lee", "thaw");
    const approved = await browser.request(`${a.url}/proposals/${id}/approve`, { form: { csrf: csrfOf(detail.text), hash: hashOf(detail.text) } });
    expect(approved.status).toBe(200);
  });
});
