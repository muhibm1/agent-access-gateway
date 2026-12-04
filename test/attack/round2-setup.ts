import { createLocalJWKSet } from "jose";
import type { ProposalStore } from "../../src/approval.js";
import { type AuditSink, MemoryAuditSink } from "../../src/audit.js";
import { ManualClock } from "../../src/clock.js";
import { createGateway, type Gateway } from "../../src/gateway.js";
import { Logger } from "../../src/log.js";
import type { DownstreamIdentity, ServiceNowClient } from "../../src/servicenow/client.js";
import { MockServiceNow } from "../../src/servicenow/mock/instance.js";
import { ALLOWED_APPS, ISSUER, RESOURCE, START, testKeys } from "../helpers.js";

export interface Round2Rig {
  gw: Gateway;
  mock: MockServiceNow;
  clock: ManualClock;
  sink: MemoryAuditSink;
  logs: string[];
}

export interface Round2Options {
  /** Wraps the mock, to simulate a slow or failing ServiceNow. */
  wrapServiceNow?: (mock: MockServiceNow) => ServiceNowClient & DownstreamIdentity;
  /** Wraps the audit sink, to simulate an audit outage. */
  wrapSink?: (inner: MemoryAuditSink) => AuditSink;
  /** Shares proposals with another gateway built over the same mock and clock. */
  proposalStore?: ProposalStore;
  rulebookPath?: string;
  mock?: MockServiceNow;
  clock?: ManualClock;
}

/** Builds a gateway in-process (no HTTP) for the second attack round, with hooks the first round's rig does not have. */
export async function round2Rig(o: Round2Options = {}): Promise<Round2Rig> {
  const keys = await testKeys();
  const clock = o.clock ?? new ManualClock(START);
  const mock = o.mock ?? new MockServiceNow(clock);
  const sink = new MemoryAuditSink();
  const logs: string[] = [];
  const gw = createGateway({
    issuer: ISSUER, resource: RESOURCE, allowedAgentApps: ALLOWED_APPS, keys: createLocalJWKSet(keys.jwks),
    auditSink: o.wrapSink ? o.wrapSink(sink) : sink, servicenow: o.wrapServiceNow ? o.wrapServiceNow(mock) : mock, clock,
    logger: new Logger((l) => logs.push(l)),
    ...(o.proposalStore ? { proposalStore: o.proposalStore } : {}),
    ...(o.rulebookPath ? { rulebookPath: o.rulebookPath } : {}),
  });
  return { gw, mock, clock, sink, logs };
}

/** A ServiceNow that passes every call to the mock, except the ones the test overrides. */
export function passThrough(mock: MockServiceNow, over: Partial<ServiceNowClient & DownstreamIdentity> = {}): ServiceNowClient & DownstreamIdentity {
  return {
    forSubject: over.forSubject ?? ((s) => mock.forSubject(s)),
    query: over.query ?? ((w, t, s) => mock.query(w, t, s)),
    get: over.get ?? ((w, t, i) => mock.get(w, t, i)),
    create: over.create ?? ((w, t, f, op) => mock.create(w, t, f, op)),
    update: over.update ?? ((w, t, i, f, op) => mock.update(w, t, i, f, op)),
    findWriteByCorrelation: over.findWriteByCorrelation ?? ((w, c) => mock.findWriteByCorrelation(w, c)),
  };
}
