import { randomUUID } from "node:crypto";
import type { AuditLog } from "./audit.js";
import type { Clock } from "./clock.js";
import type { Limiter } from "./limits.js";
import { describeError, type Logger } from "./log.js";
import type { Rulebook } from "./rulebook.js";
import { CredentialNeededError, type DownstreamIdentity, ServiceNowError, type ServiceNowClient } from "./servicenow/client.js";
import type { CallerIdentity } from "./types.js";
import { canonicalJson, sha256 } from "./util.js";

export type ProposalStatus = "pending" | "approved" | "applying" | "applied" | "rejected" | "void" | "failed";

export interface Proposal {
  id: string;
  requester: string;
  requesterGroups: string[];
  agentApp: string;
  action: string;
  table: string;
  recordId: string;
  /** The record's version (sys_mod_count) when the proposal was made. */
  recordVersion: string;
  /** The exact change that will be written. */
  payload: Record<string, string>;
  expiresAt: number;
  /** SHA-256 over the change, the record, its version, the requester and the expiry. */
  hash: string;
  ruleId: string;
  rulebookVersion: string;
  countsAgainstCap: boolean;
  capCounted: boolean;
  status: ProposalStatus;
  createdAt: number;
  approver?: string;
  approvedAt?: number;
  /** When the approver last authenticated at the identity provider (seconds since the epoch), from their ID token. */
  approverAuthTime?: number;
  /** SHA-256 of the approver's session id, so the approval can be tied to one sign-in without storing the session id. */
  approverSessionHash?: string;
  result?: { status: number; writeSeq: number | null; recovered: boolean };
  reason?: string;
}

/** Where proposals live. In memory now. */
export interface ProposalStore {
  /** Returns a copy of a proposal, or undefined. */
  get(id: string): Proposal | undefined;
  /** Saves a proposal (a copy). */
  put(p: Proposal): void;
  /** Returns copies of every proposal. */
  list(): Proposal[];
}

/** The in-memory proposal store. */
export class MemoryProposalStore implements ProposalStore {
  private readonly items = new Map<string, Proposal>();

  /** Returns a copy of one proposal. */
  get(id: string): Proposal | undefined {
    const p = this.items.get(id);
    return p ? structuredClone(p) : undefined;
  }

  /** Stores a copy of a proposal. */
  put(p: Proposal): void {
    this.items.set(p.id, structuredClone(p));
  }

  /** Returns copies of all proposals. */
  list(): Proposal[] {
    return [...this.items.values()].map((p) => structuredClone(p));
  }
}

/** Computes the hash an approval is bound to. */
export function proposalHash(p: Pick<Proposal, "action" | "payload" | "table" | "recordId" | "recordVersion" | "requester" | "expiresAt">): string {
  return sha256(canonicalJson({ action: p.action, payload: p.payload, table: p.table, recordId: p.recordId, recordVersion: p.recordVersion, requester: p.requester, expiresAt: p.expiresAt }));
}

/** Writes the approver's sign-in facts as a short audit detail code: auth_time and the first 24 hex characters of the session id hash. */
function contextDetail(c: ApproverContext): string {
  return `auth_time.${Math.trunc(c.authTime)}.sid.${c.sessionHash.slice(0, 24)}`;
}

export type ApprovalCode =
  | "not_found"
  | "not_pending"
  | "expired"
  | "self_approval"
  | "not_an_approver"
  | "approver_cannot_read"
  | "payload_changed"
  | "record_changed"
  | "record_unavailable"
  | "rulebook_denies"
  | "limit"
  | "downstream_rejected"
  | "outcome_unknown"
  | "audit_unavailable"
  | "requester_credential_needed"
  | "not_approved";

export type ApprovalOutcome =
  | { ok: true; proposal: Proposal; repeated?: boolean }
  | { ok: false; code: ApprovalCode; message: string; proposal?: Proposal; retryAfterSeconds?: number };

export interface ApprovalHooks {
  /** Test hook: runs after the downstream write and before the result is recorded, to simulate a crash. */
  afterWrite?: (p: Proposal) => void | Promise<void>;
}

export interface ApprovalDeps {
  store: ProposalStore;
  audit: AuditLog;
  rulebook: Rulebook;
  limiter: Limiter;
  identities: DownstreamIdentity;
  client: ServiceNowClient;
  clock: Clock;
  logger: Logger;
  /** How long a proposal stays open, in seconds. */
  ttlSeconds?: number;
  hooks?: ApprovalHooks;
}

/** How the approver signed in, recorded with an approval made through the approval page. */
export interface ApproverContext {
  /** The ID token's auth_time, in seconds since the epoch. */
  authTime: number;
  /** SHA-256 hex of the approver's session id. */
  sessionHash: string;
}

/** Statuses of a proposal that a person has already decided to let through. */
const DECIDED: ProposalStatus[] = ["approved", "applying", "applied"];

export interface ProposalInput {
  requester: CallerIdentity;
  action: string;
  table: string;
  recordId: string;
  payload: Record<string, string>;
  ruleId: string;
  countsAgainstCap: boolean;
}

/**
 * Proposals, approvals and the one-time apply. Approving is deliberately not an MCP tool: this class is
 * called by a separate surface (a later milestone puts a web page on it), never by an agent.
 */
export class ApprovalService {
  private readonly inFlight = new Map<string, Promise<ApprovalOutcome>>();

  constructor(private readonly deps: ApprovalDeps) {}

  /** Records a pending proposal bound to the change, the record and its current version. Repeating the same pending request returns the same proposal. */
  async propose(input: ProposalInput): Promise<{ proposal: Proposal; reused: boolean }> {
    const d = this.deps;
    const who = await d.identities.forSubject(input.requester.subject);
    const record = await d.client.get(who, input.table, input.recordId);
    const recordId = record.sys_id ?? input.recordId;
    const recordVersion = record.sys_mod_count ?? "0";
    const now = d.clock.now();
    // A retry of a change someone already approved returns that proposal, so the caller can apply it (once) instead of filing a new one.
    const decided = d.store.list()
      .filter((p) => DECIDED.includes(p.status) && p.expiresAt > now && p.requester === input.requester.subject && p.agentApp === input.requester.agentApp && p.table === input.table && p.recordId === recordId && p.action === input.action && canonicalJson(p.payload) === canonicalJson(input.payload))
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (decided) return { proposal: decided, reused: true };
    const same = d.store.list().find((p) => p.status === "pending" && p.expiresAt > now && p.requester === input.requester.subject && p.table === input.table && p.recordId === recordId && p.recordVersion === recordVersion && canonicalJson(p.payload) === canonicalJson(input.payload) && p.action === input.action);
    if (same) return { proposal: same, reused: true };
    const base = {
      action: input.action, payload: { ...input.payload }, table: input.table, recordId, recordVersion,
      requester: input.requester.subject, expiresAt: now + (d.ttlSeconds ?? 24 * 3600) * 1000,
    };
    const proposal: Proposal = {
      id: `prp_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      requesterGroups: [...input.requester.groups], agentApp: input.requester.agentApp, ...base,
      hash: proposalHash(base), ruleId: input.ruleId, rulebookVersion: d.rulebook.version,
      countsAgainstCap: input.countsAgainstCap, capCounted: false, status: "pending", createdAt: now,
    };
    d.store.put(proposal);
    return { proposal, reused: false };
  }

  /** Returns a copy of a proposal. */
  get(id: string): Proposal | undefined {
    return this.deps.store.get(id);
  }

  /** Returns copies of every proposal, for the later approval page and for tests. */
  list(): Proposal[] {
    return this.deps.store.list();
  }

  /** Records a person's approval after the checks: pending, unexpired, a different person, and an approver group. Does not apply. */
  async recordApproval(id: string, approver: { subject: string; groups: string[] }, requestId: string, context?: ApproverContext): Promise<ApprovalOutcome> {
    const d = this.deps;
    const p = d.store.get(id);
    const detail = context ? contextDetail(context) : undefined;
    const refuse = async (code: ApprovalCode, message: string): Promise<ApprovalOutcome> => {
      await this.auditApproval(requestId, p, approver.subject, "deny", `approval.${code}`, detail);
      return p ? { ok: false, code, message, proposal: p } : { ok: false, code, message };
    };
    if (!p) return refuse("not_found", "No such proposal.");
    if (p.status !== "pending") return refuse("not_pending", `The proposal is ${p.status}.`);
    if (proposalHash(p) !== p.hash) return this.voidIt(p, requestId, approver.subject, "payload_changed", "The proposal no longer matches what was asked for.");
    if (d.clock.now() > p.expiresAt) return this.voidIt(p, requestId, approver.subject, "expired", "The proposal has expired.");
    if (approver.subject.toLowerCase() === p.requester.toLowerCase()) return refuse("self_approval", "A person cannot approve their own request.");
    if (!approver.groups.some((g) => d.rulebook.approverGroups.includes(g))) return refuse("not_an_approver", "The approver does not hold an approver group.");
    // An approver must be able to see what they approve: read the record through the mock (later the real system) as the approver.
    try {
      const as = await d.identities.forSubject(approver.subject);
      await d.client.get(as, p.table, p.recordId);
    } catch {
      return refuse("approver_cannot_read", "The approver cannot read the record, so cannot approve a change to it.");
    }
    p.status = "approved";
    p.approver = approver.subject;
    p.approvedAt = d.clock.now();
    if (context) {
      p.approverAuthTime = context.authTime;
      p.approverSessionHash = context.sessionHash;
    }
    d.store.put(p);
    try {
      await this.auditApproval(requestId, p, approver.subject, "allow", "approval.recorded", detail);
    } catch (e) {
      p.status = "pending";
      delete p.approver;
      delete p.approvedAt;
      delete p.approverAuthTime;
      delete p.approverSessionHash;
      d.store.put(p);
      d.logger.error("audit_unavailable", { error: describeError(e) });
      return { ok: false, code: "audit_unavailable", message: "The approval could not be recorded in the audit log, so it was not accepted." };
    }
    return { ok: true, proposal: p };
  }

  /** Approves and applies in one step. */
  async approve(id: string, approver: { subject: string; groups: string[] }, requestId: string): Promise<ApprovalOutcome> {
    const r = await this.recordApproval(id, approver, requestId);
    if (!r.ok) return r;
    return this.applyApproved(id, requestId);
  }

  /** Rejects a pending proposal. */
  async reject(id: string, approver: { subject: string; groups: string[] }, requestId: string, context?: ApproverContext): Promise<ApprovalOutcome> {
    const p = this.deps.store.get(id);
    if (!p) return { ok: false, code: "not_found", message: "No such proposal." };
    if (p.status !== "pending") return { ok: false, code: "not_pending", message: `The proposal is ${p.status}.`, proposal: p };
    if (!approver.groups.some((g) => this.deps.rulebook.approverGroups.includes(g))) return { ok: false, code: "not_an_approver", message: "The approver does not hold an approver group.", proposal: p };
    p.status = "rejected";
    p.approver = approver.subject;
    if (context) {
      p.approverAuthTime = context.authTime;
      p.approverSessionHash = context.sessionHash;
    }
    this.deps.store.put(p);
    await this.auditApproval(requestId, p, approver.subject, "deny", "approval.rejected", context ? contextDetail(context) : undefined);
    return { ok: true, proposal: p };
  }

  /** Applies an approved proposal exactly once; a repeat returns the first result. */
  applyApproved(id: string, requestId: string): Promise<ApprovalOutcome> {
    const running = this.inFlight.get(id);
    if (running) return running;
    const run = this.doApply(id, requestId).finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, run);
    return run;
  }

  private async doApply(id: string, requestId: string): Promise<ApprovalOutcome> {
    const d = this.deps;
    const p = d.store.get(id);
    if (!p) return { ok: false, code: "not_found", message: "No such proposal." };
    if (p.status === "applied") return { ok: true, proposal: p, repeated: true };
    if (p.status !== "approved" && p.status !== "applying") return { ok: false, code: "not_approved", message: `The proposal is ${p.status}.`, proposal: p };
    const approver = p.approver ?? null;

    if (p.status === "applying") {
      // A previous attempt may have written before it stopped. Look for that write first, before any hash or expiry judgement, so a landed change is never voided or lost from the log.
      let earlier;
      try { earlier = await d.identities.forSubject(p.requester); } catch { earlier = undefined; }
      if (earlier) {
        const found = await d.client.findWriteByCorrelation(earlier, p.id);
        if (found) return this.finish(p, requestId, 200, found.historySeq, true);
      }
    }

    if (proposalHash(p) !== p.hash) return this.voidIt(p, requestId, approver, "payload_changed", "The proposal no longer matches what was approved.");
    if (d.clock.now() > p.expiresAt) return this.voidIt(p, requestId, approver, "expired", "The approval has expired.");

    let who;
    try { who = await d.identities.forSubject(p.requester); } catch (e) {
      // Nothing stores a person's inbound token past their request. If the requester's exchanged token has expired and they are not calling now (or the identity provider is down), refuse and keep the approval: applying again after their next call works.
      if (e instanceof CredentialNeededError) return { ok: false, code: "requester_credential_needed", message: e.reason === "identity_provider_unavailable" ? "The identity provider is unavailable, so the change was not applied. Try again later." : "The requester has no current ServiceNow credential. The change is approved and will apply when it is tried again after the requester's next call.", proposal: p };
      return this.voidIt(p, requestId, approver, "record_unavailable", "The requester can no longer be acted for."); }

    let live;
    try { live = await d.client.get(who, p.table, p.recordId); } catch { return this.voidIt(p, requestId, approver, "record_unavailable", "The record cannot be read by the requester any more."); }
    if ((live.sys_mod_count ?? "0") !== p.recordVersion) return this.voidIt(p, requestId, approver, "record_changed", "The record changed after the request was made, so the approval no longer applies.");

    const again = d.rulebook.check({ subject: p.requester, groups: p.requesterGroups, agentApp: p.agentApp, action: p.action, resource: { table: p.table, recordId: p.recordId, changes: p.payload } });
    if (again.verdict === "deny") return this.voidIt(p, requestId, approver, "rulebook_denies", "The rulebook no longer allows this change.");

    if (p.countsAgainstCap && !p.capCounted) {
      const cap = d.limiter.consumeChange(p.requester);
      if (!cap.ok) return { ok: false, code: "limit", message: "The requester's daily change limit is used up.", proposal: p, retryAfterSeconds: cap.retryAfterSeconds };
      p.capCounted = true;
    }

    p.status = "applying";
    d.store.put(p);
    try {
      await d.audit.record({ stage: "intent", requestId, subject: p.requester, agentApp: p.agentApp, tool: "approval.apply", action: p.action, table: p.table, recordId: p.recordId, verdict: "ask", ruleId: p.ruleId, rulebookVersion: p.rulebookVersion, approver, proposalId: p.id, correlationId: p.id });
    } catch (e) {
      p.status = "approved";
      d.store.put(p);
      d.logger.error("audit_unavailable", { error: describeError(e) });
      return { ok: false, code: "audit_unavailable", message: "The audit log could not be written, so nothing was changed.", proposal: p };
    }

    let writeSeq: number | null;
    try {
      const w = await d.client.update(who, p.table, p.recordId, p.payload, { correlationId: p.id });
      writeSeq = w.historySeq;
    } catch (e) {
      if (e instanceof ServiceNowError) {
        p.status = "failed";
        p.reason = `downstream_${e.status}`;
        d.store.put(p);
        await this.safeAudit({ stage: "result", requestId, subject: p.requester, agentApp: p.agentApp, tool: "approval.apply", action: p.action, table: p.table, recordId: p.recordId, verdict: "ask", ruleId: p.ruleId, rulebookVersion: p.rulebookVersion, approver, proposalId: p.id, downstreamStatus: e.status, detail: "downstream.rejected" });
        return { ok: false, code: "downstream_rejected", message: `ServiceNow refused the change (status ${e.status}).`, proposal: p };
      }
      d.logger.error("apply_outcome_unknown", { proposalId: p.id, error: describeError(e) });
      return { ok: false, code: "outcome_unknown", message: "The result of the change is unknown. Try again; the gateway will check before writing.", proposal: p };
    }
    await d.hooks?.afterWrite?.(p);
    return this.finish(p, requestId, 200, writeSeq, false);
  }

  private async finish(p: Proposal, requestId: string, status: number, writeSeq: number | null, recovered: boolean): Promise<ApprovalOutcome> {
    p.status = "applied";
    p.result = { status, writeSeq, recovered };
    this.deps.store.put(p);
    await this.safeAudit({ stage: "result", requestId, subject: p.requester, agentApp: p.agentApp, tool: "approval.apply", action: p.action, table: p.table, recordId: p.recordId, verdict: "ask", ruleId: p.ruleId, rulebookVersion: p.rulebookVersion, approver: p.approver ?? null, proposalId: p.id, downstreamStatus: status, writeSeq, detail: recovered ? "recovered_after_lost_reply" : "applied" });
    return { ok: true, proposal: p };
  }

  private async voidIt(p: Proposal, requestId: string, approver: string | null, code: ApprovalCode, message: string): Promise<ApprovalOutcome> {
    p.status = "void";
    p.reason = code;
    this.deps.store.put(p);
    await this.safeAudit({ stage: "approval", requestId, subject: p.requester, agentApp: p.agentApp, tool: "approval.apply", action: p.action, table: p.table, recordId: p.recordId, verdict: "deny", ruleId: `approval.void.${code}`, rulebookVersion: p.rulebookVersion, approver, proposalId: p.id });
    return { ok: false, code, message, proposal: p };
  }

  private async auditApproval(requestId: string, p: Proposal | undefined, approver: string, verdict: "allow" | "deny", ruleId: string, detail?: string): Promise<void> {
    await this.deps.audit.record({ stage: "approval", requestId, subject: p?.requester ?? null, agentApp: p?.agentApp ?? null, tool: "approval", action: p?.action ?? null, table: p?.table ?? null, recordId: p?.recordId ?? null, verdict, ruleId, rulebookVersion: this.deps.rulebook.version, approver, proposalId: p?.id ?? null, ...(detail ? { detail } : {}) });
  }

  private async safeAudit(input: Parameters<AuditLog["record"]>[0]): Promise<void> {
    try { await this.deps.audit.record(input); } catch (e) { this.deps.logger.error("audit_unavailable_after_action", { error: describeError(e) }); }
  }
}
