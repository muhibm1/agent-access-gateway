import { createLocalJWKSet } from "jose";
import type { ApprovalHooks } from "../../src/approval.js";
import { type AuditSink, MemoryAuditSink } from "../../src/audit.js";
import { ManualClock } from "../../src/clock.js";
import { createGateway, type Gateway } from "../../src/gateway.js";
import { Logger } from "../../src/log.js";
import { MockServiceNow } from "../../src/servicenow/mock/instance.js";
import { SCOPE_READ, SCOPE_WRITE } from "../../src/tools.js";
import type { CallerIdentity } from "../../src/types.js";
import { ALLOWED_APPS, GROUPS, ISSUER, RESOURCE, START, testKeys } from "../helpers.js";

export interface Rig {
  gw: Gateway;
  mock: MockServiceNow;
  clock: ManualClock;
  sink: MemoryAuditSink;
  logs: string[];
}

/** Builds a gateway in-process (no HTTP) with an optional wrapping audit sink. */
export async function rig(opts: { wrapSink?: (inner: MemoryAuditSink) => AuditSink; hooks?: ApprovalHooks; ttl?: number } = {}): Promise<Rig> {
  const keys = await testKeys();
  const clock = new ManualClock(START);
  const mock = new MockServiceNow(clock);
  const sink = new MemoryAuditSink();
  const logs: string[] = [];
  const gw = createGateway({
    issuer: ISSUER, resource: RESOURCE, allowedAgentApps: ALLOWED_APPS, keys: createLocalJWKSet(keys.jwks),
    auditSink: opts.wrapSink ? opts.wrapSink(sink) : sink, servicenow: mock, clock, logger: new Logger((l) => logs.push(l)),
    ...(opts.hooks ? { hooks: opts.hooks } : {}),
    ...(opts.ttl !== undefined ? { proposalTtlSeconds: opts.ttl } : {}),
  });
  return { gw, mock, clock, sink, logs };
}

/** A verified caller as the pass check would produce it. */
export function caller(subject: string): CallerIdentity {
  return { subject, groups: GROUPS[subject] ?? [], agentApp: "agent-helpdesk", scopes: [SCOPE_READ, SCOPE_WRITE] };
}
