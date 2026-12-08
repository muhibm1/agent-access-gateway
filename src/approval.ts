import { randomUUID } from "node:crypto";
import type { AuditLog } from "./audit.js";
import type { Clock } from "./clock.js";
import type { RequestLimiter } from "./limits.js";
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
  /** The approver's groups when they approved, as the identity provider confirmed them; checked again at apply. */
  approverGroups?: string[];
  approvedAt?: number;
  /** When the approver last authenticated at the identity provider (seconds since the epoch), from their ID token. */
  approverAuthTime?: number;
  /** SHA-256 of the approver's session id, so the approval can be tied to one sign-in without storing the session id. */
  approverSessionHash?: string;
  /** Which process is applying the change and until when; another process may take over only after this time. */
  applyLease?: { owner: string; until: number };
  result?: { status: number; writeSeq: number | null; recovered: boolean };
  /**
   * The record's version (sys_mod_count) right after this change was written, when ServiceNow said. A repeat of the
   * same change is answered with this proposal only while the record is still at this version; once the record has
   * moved on (a reopened incident, say) the same change is a new request and needs a new approval.
   */
  appliedVersion?: string;
  reason?: string;
}

/** Who may take a proposal in the applying state: its lease owner, or anyone once the lease has run out. */
export interface LeaseClaim {
  owner: string;
  now: number;
}

/**
 * Where proposals live. The synchronous get, put and list are this process's view (an operator's or a test's
 * window onto the store). The asynchronous methods are what the approval service uses: load reads the shared truth,
 * and swap writes only when the stored status is still the one the caller read, so two processes can never both
 * move a proposal out of the same state.
 */
export interface ProposalStore {
  /** Returns this process's latest copy of a proposal, or undefined. */
  get(id: string): Proposal | undefined;
  /** Replaces a proposal unconditionally (a copy). */
  put(p: Proposal): void;
  /** Returns this process's copies of every proposal. */
  list(): Proposal[];
  /** Reads a proposal from the store itself. */
  load(id: string): Promise<Proposal | undefined>;
  /** Reads every proposal from the store itself. */
  loadAll(): Promise<Proposal[]>;
  /** Adds a new proposal. */
  insert(p: Proposal): Promise<void>;
  /** Saves p only if the stored copy still has status `from`; when that status is applying, only for the lease owner or after the lease ran out. */
  swap(p: Proposal, from: ProposalStatus, lease?: LeaseClaim): Promise<boolean>;
  /**
   * Saves p only if the stored copy still has status `from` (never `applying`), and only once `beforeCommit` (the
   * audit record of the decision) has succeeded. No reader, in this process or another, sees the new status before
   * then. If beforeCommit throws, nothing is saved and its error is passed on. Returns false, without calling
   * beforeCommit, when the stored status is no longer `from`.
   */
  swapAudited(p: Proposal, from: ProposalStatus, beforeCommit: () => Promise<void>): Promise<boolean>;
}

/** Says whether a stored proposal may be moved out of `from` by this caller. Shared by the memory and database stores. */
export function mayTake(stored: Proposal, from: ProposalStatus, lease?: LeaseClaim): boolean {
  if (stored.status !== from) return false;
  if (from !== "applying" || !stored.applyLease) return true;
  return lease !== undefined && (stored.applyLease.owner === lease.owner || stored.applyLease.until < lease.now);
}

/** The in-memory proposal store: one process only. */
export class MemoryProposalStore implements ProposalStore {
  private readonly items = new Map<string, Proposal>();
  /** Status changes run one at a time, so a decision waiting on its audit record cannot be overtaken by another change. */
  private changes: Promise<unknown> = Promise.resolve();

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

  /** Same as get. */
  async load(id: string): Promise<Proposal | undefined> {
    return this.get(id);
  }

  /** Same as list. */
  async loadAll(): Promise<Proposal[]> {
    return this.list();
  }

  /** Same as put. */
  async insert(p: Proposal): Promise<void> {
    this.put(p);
  }

  /** Saves when the stored status (and lease) still allow it. */
  swap(p: Proposal, from: ProposalStatus, lease?: LeaseClaim): Promise<boolean> {
    return this.inTurn(async () => {
      const stored = this.items.get(p.id);
      if (!stored || !mayTake(stored, from, lease)) return false;
      this.put(p);
      return true;
    });
  }

  /** Saves after beforeCommit succeeded, while no other status change can run; readers see the old copy until then. */
  swapAudited(p: Proposal, from: ProposalStatus, beforeCommit: () => Promise<void>): Promise<boolean> {
    if (from === "applying") return Promise.reject(new Error("swapAudited does not take a proposal out of applying."));
    return this.inTurn(async () => {
      const stored = this.items.get(p.id);
      if (!stored || !mayTake(stored, from)) return false;
      await beforeCommit();
      this.put(p);
      return true;
    });
  }

  private inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.changes.then(fn);
    this.changes = run.catch(() => undefined);
    return run;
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
  | "approver_not_authorized"
  | "payload_changed"
  | "record_changed"
  | "record_unavailable"
  | "rulebook_denies"
  | "limit"
  | "downstream_rejected"
  | "outcome_unknown"
  | "audit_unavailable"
  | "requester_credential_needed"
  | "not_approved"
  | "in_progress";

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
  limiter: RequestLimiter;
  identities: DownstreamIdentity;
  client: ServiceNowClient;
  clock: Clock;
  logger: Logger;
  /** How long a proposal stays open, in seconds. */
  ttlSeconds?: number;
  /** How long one process holds the right to apply a proposal before another may take over, in seconds. Defaults to 120. */
  applyLeaseSeconds?: number;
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
 * Proposals, approvals and the one-time apply. Approving is deliberately not an MCP tool: this class is called by the
 * approval page, never by an agent. Every change of status is a swap that only succeeds from the status that was
 * read, so it holds across processes sharing one store; applying is also guarded by a lease naming this process.
 */
export class ApprovalService {
  private readonly inFlight = new Map<string, Promise<ApprovalOutcome>>();
  /** Names this service instance as the holder of an apply lease. */
  readonly owner = `aps_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

  constructor(private readonly deps: ApprovalDeps) {}

  /** Records a pending proposal bound to the change, the record and its current version. Repeating the same pending request returns the same proposal. */
  async propose(input: ProposalInput): Promise<{ proposal: Proposal; reused: boolean }> {
    const d = this.deps;
    const who = await d.identities.forSubject(input.requester.subject, input.table);
    const record = await d.client.get(who, input.table, input.recordId);
    const recordId = record.sys_id ?? input.recordId;
    const recordVersion = record.sys_mod_count ?? "0";
    const now = d.clock.now();
    const all = await d.store.loadAll();
    const sameChange = (p: Proposal) => p.requester === input.requester.subject && p.table === input.table && p.recordId === recordId && p.action === input.action && canonicalJson(p.payload) === canonicalJson(input.payload);
    // A retry of a change someone already approved returns that proposal, so the caller can apply it (once) instead of filing a new one.
    // An applied one counts only while the record is still as that change left it: if the record has moved on since
    // (or its version after the write is not known), asking for the same change again is a new request.
    const stillAsApplied = (p: Proposal) => p.status !== "applied" || (p.appliedVersion !== undefined && p.appliedVersion === recordVersion);
    const decided = all
      .filter((p) => DECIDED.includes(p.status) && p.expiresAt > now && p.agentApp === input.requester.agentApp && sameChange(p) && stillAsApplied(p))
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (decided) return { proposal: decided, reused: true };
    const same = all.find((p) => p.status === "pending" && p.expiresAt > now && p.recordVersion === recordVersion && sameChange(p));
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
    await d.store.insert(proposal);
    return { proposal, reused: false };
  }

  /** Returns this process's copy of a proposal. */
  get(id: string): Proposal | undefined {
    return this.deps.store.get(id);
  }

  /** Returns this process's copies of every proposal. */
  list(): Proposal[] {
    return this.deps.store.list();
  }

  /** Reads a proposal from the shared store. */
  load(id: string): Promise<Proposal | undefined> {
    return this.deps.store.load(id);
  }

  /** Reads every proposal from the shared store, for the approval page. */
  loadAll(): Promise<Proposal[]> {
    return this.deps.store.loadAll();
  }

  /** Records a person's approval after the checks: pending, unexpired, a different person, and an approver group. Does not apply. */
  async recordApproval(id: string, approver: { subject: string; groups: string[] }, requestId: string, context?: ApproverContext): Promise<ApprovalOutcome> {
    const d = this.deps;
    const p = await d.store.load(id);
    const detail = context ? contextDetail(context) : undefined;
    const refuse = async (code: ApprovalCode, message: string, current = p): Promise<ApprovalOutcome> => {
      await this.auditApproval(requestId, current, approver.subject, "deny", `approval.${code}`, detail);
      return current ? { ok: false, code, message, proposal: current } : { ok: false, code, message };
    };
    if (!p) return refuse("not_found", "No such proposal.");
    if (p.status !== "pending") return refuse("not_pending", `The proposal is ${p.status}.`);
    if (proposalHash(p) !== p.hash) return this.voidIt(p, "pending", requestId, approver.subject, "payload_changed", "The proposal no longer matches what was asked for.");
    if (d.clock.now() > p.expiresAt) return this.voidIt(p, "pending", requestId, approver.subject, "expired", "The proposal has expired.");
    if (approver.subject.toLowerCase() === p.requester.toLowerCase()) return refuse("self_approval", "A person cannot approve their own request.");
    if (!approver.groups.some((g) => d.rulebook.approverGroups.includes(g))) return refuse("not_an_approver", "The approver does not hold an approver group.");
    // An approver must be able to see what they approve: read the record through the mock (later the real system) as the approver.
    try {
      const as = await d.identities.forSubject(approver.subject, p.table);
      await d.client.get(as, p.table, p.recordId);
    } catch {
      return refuse("approver_cannot_read", "The approver cannot read the record, so cannot approve a change to it.");
    }
    p.status = "approved";
    p.approver = approver.subject;
    p.approverGroups = approver.groups.filter((g) => d.rulebook.approverGroups.includes(g));
    p.approvedAt = d.clock.now();
    if (context) {
      p.approverAuthTime = context.authTime;
      p.approverSessionHash = context.sessionHash;
    }
    // The approval and its audit record take effect together: the store keeps the proposal pending, for every reader,
    // until the record is written, so no apply can run on an approval the audit log does not hold.
    let auditError: unknown;
    let kept: boolean;
    try {
      kept = await d.store.swapAudited(p, "pending", async () => {
        try { await this.auditApproval(requestId, p, approver.subject, "allow", "approval.recorded", detail); } catch (e) { auditError = e; throw e; }
      });
    } catch (e) {
      if (auditError === undefined) throw e;
      d.logger.error("audit_unavailable", { error: describeError(auditError) });
      return { ok: false, code: "audit_unavailable", message: "The approval could not be recorded in the audit log, so it was not accepted." };
    }
    if (!kept) {
      const now = await d.store.load(id);
      return refuse("not_pending", `The proposal is ${now?.status ?? "gone"}.`, now);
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
    const p = await this.deps.store.load(id);
    if (!p) return { ok: false, code: "not_found", message: "No such proposal." };
    if (p.status !== "pending") return { ok: false, code: "not_pending", message: `The proposal is ${p.status}.`, proposal: p };
    if (!approver.groups.some((g) => this.deps.rulebook.approverGroups.includes(g))) return { ok: false, code: "not_an_approver", message: "The approver does not hold an approver group.", proposal: p };
    p.status = "rejected";
    p.approver = approver.subject;
    if (context) {
      p.approverAuthTime = context.authTime;
      p.approverSessionHash = context.sessionHash;
    }
    // As with an approval: a decision the audit log does not hold is not kept, and nobody sees it before it is written.
    let auditError: unknown;
    let kept: boolean;
    try {
      kept = await this.deps.store.swapAudited(p, "pending", async () => {
        try { await this.auditApproval(requestId, p, approver.subject, "deny", "approval.rejected", context ? contextDetail(context) : undefined); } catch (e) { auditError = e; throw e; }
      });
    } catch (e) {
      if (auditError === undefined) throw e;
      this.deps.logger.error("audit_unavailable", { error: describeError(auditError) });
      return { ok: false, code: "audit_unavailable", message: "The rejection could not be recorded in the audit log, so it was not accepted." };
    }
    if (!kept) {
      const now = await this.deps.store.load(id);
      return { ok: false, code: "not_pending", message: `The proposal is ${now?.status ?? "gone"}.`, ...(now ? { proposal: now } : {}) };
    }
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
    const p = await d.store.load(id);
    if (!p) return { ok: false, code: "not_found", message: "No such proposal." };
    if (p.status === "applied") return { ok: true, proposal: p, repeated: true };
    if (p.status !== "approved" && p.status !== "applying") return { ok: false, code: "not_approved", message: `The proposal is ${p.status}.`, proposal: p };
    const approver = p.approver ?? null;
    const from = p.status;
    const lease: LeaseClaim = { owner: this.owner, now: d.clock.now() };
    const busy = (current: Proposal | undefined): ApprovalOutcome => current?.status === "applied"
      ? { ok: true, proposal: current, repeated: true }
      : { ok: false, code: "in_progress", message: "Another gateway process is applying this change now. Try again shortly.", ...(current ? { proposal: current } : {}) };

    if (from === "applying") {
      // Another process holds the right to apply it and its time has not run out: leave it alone.
      if (!mayTake(p, "applying", lease)) return busy(p);
      // A previous attempt may have written before it stopped. Look for that write first, before any hash or expiry judgement, so a landed change is never voided or lost from the log.
      let earlier;
      try { earlier = await d.identities.forSubject(p.requester, p.table); } catch { earlier = undefined; }
      if (earlier) {
        const found = await d.client.findWriteByCorrelation(earlier, p.id, { table: p.table, recordId: p.recordId });
        if (found) return this.finish(p, from, lease, requestId, 200, found.historySeq, true, found.record.sys_mod_count);
      }
      // Not found, and this process still holds a live lease: no apply of it runs here now (applyApproved lets one run
      // at a time), so the earlier attempt ended without knowing whether its write landed, and that write may still be
      // on its way to ServiceNow. Wait for the lease to run out, as any other process must, before writing again.
      if (p.applyLease && p.applyLease.until >= lease.now) return busy(p);
    }

    if (proposalHash(p) !== p.hash) return this.voidIt(p, from, requestId, approver, "payload_changed", "The proposal no longer matches what was approved.", lease);
    if (d.clock.now() > p.expiresAt) return this.voidIt(p, from, requestId, approver, "expired", "The approval has expired.", lease);

    let who;
    try { who = await d.identities.forSubject(p.requester, p.table); } catch (e) {
      // Nothing stores a person's inbound token past their request. If the requester's exchanged token has expired and they are not calling now (or the identity provider is down), refuse and keep the approval: applying again after their next call works.
      if (e instanceof CredentialNeededError) return { ok: false, code: "requester_credential_needed", message: e.reason === "identity_provider_unavailable" ? "The identity provider is unavailable, so the change was not applied. Try again later." : "The requester has no current ServiceNow credential. The change is approved and will apply when it is tried again after the requester's next call.", proposal: p };
      return this.voidIt(p, from, requestId, approver, "record_unavailable", "The requester can no longer be acted for.", lease); }

    let live;
    try { live = await d.client.get(who, p.table, p.recordId); } catch { return this.voidIt(p, from, requestId, approver, "record_unavailable", "The record cannot be read by the requester any more.", lease); }
    if ((live.sys_mod_count ?? "0") !== p.recordVersion) return this.voidIt(p, from, requestId, approver, "record_changed", "The record changed after the request was made, so the approval no longer applies.", lease);

    const again = d.rulebook.check({ subject: p.requester, groups: p.requesterGroups, agentApp: p.agentApp, action: p.action, resource: { table: p.table, recordId: p.recordId, changes: p.payload } });
    if (again.verdict === "deny") return this.voidIt(p, from, requestId, approver, "rulebook_denies", "The rulebook no longer allows this change.", lease);
    // The approval page is its own process with its own rulebook. The approver must hold an approver group of the
    // rulebook in force here, now: an approval made under a rulebook that named more groups is not enough.
    if (!(p.approverGroups ?? []).some((g) => d.rulebook.approverGroups.includes(g))) return this.voidIt(p, from, requestId, approver, "approver_not_authorized", "The approver is not an approver under the rulebook in force, so the approval no longer applies.", lease);

    // Take the right to apply: only one process can move the proposal out of the state it read.
    const before = structuredClone(p);
    p.status = "applying";
    p.applyLease = { owner: this.owner, until: d.clock.now() + (d.applyLeaseSeconds ?? 120) * 1000 };
    if (!(await d.store.swap(p, from, lease))) return busy(await d.store.load(id));

    const giveBack = async (): Promise<void> => {
      before.status = "approved";
      before.capCounted = p.capCounted;
      delete before.applyLease;
      await d.store.swap(before, "applying", lease);
    };

    if (p.countsAgainstCap && !p.capCounted) {
      const cap = await d.limiter.consumeChange(p.requester);
      if (!cap.ok) {
        await giveBack();
        return { ok: false, code: "limit", message: "The requester's daily change limit is used up.", proposal: before, retryAfterSeconds: cap.retryAfterSeconds };
      }
      p.capCounted = true;
      await d.store.swap(p, "applying", lease);
    }

    try {
      await d.audit.record({ stage: "intent", requestId, subject: p.requester, agentApp: p.agentApp, tool: "approval.apply", action: p.action, table: p.table, recordId: p.recordId, verdict: "ask", ruleId: p.ruleId, rulebookVersion: p.rulebookVersion, approver, proposalId: p.id, correlationId: p.id });
    } catch (e) {
      await giveBack();
      d.logger.error("audit_unavailable", { error: describeError(e) });
      return { ok: false, code: "audit_unavailable", message: "The audit log could not be written, so nothing was changed.", proposal: before };
    }

    let writeSeq: number | null;
    let appliedVersion: string | undefined;
    try {
      const w = await d.client.update(who, p.table, p.recordId, p.payload, { correlationId: p.id });
      writeSeq = w.historySeq;
      appliedVersion = w.record.sys_mod_count;
    } catch (e) {
      if (e instanceof ServiceNowError) {
        p.status = "failed";
        p.reason = `downstream_${e.status}`;
        delete p.applyLease;
        await d.store.swap(p, "applying", lease);
        await this.safeAudit({ stage: "result", requestId, subject: p.requester, agentApp: p.agentApp, tool: "approval.apply", action: p.action, table: p.table, recordId: p.recordId, verdict: "ask", ruleId: p.ruleId, rulebookVersion: p.rulebookVersion, approver, proposalId: p.id, downstreamStatus: e.status, detail: "downstream.rejected" });
        return { ok: false, code: "downstream_rejected", message: `ServiceNow refused the change (status ${e.status}).`, proposal: p };
      }
      d.logger.error("apply_outcome_unknown", { proposalId: p.id, error: describeError(e) });
      return { ok: false, code: "outcome_unknown", message: "The result of the change is unknown. Try again; the gateway will check before writing.", proposal: p };
    }
    await d.hooks?.afterWrite?.(p);
    return this.finish(p, "applying", lease, requestId, 200, writeSeq, false, appliedVersion);
  }

  private async finish(p: Proposal, from: ProposalStatus, lease: LeaseClaim, requestId: string, status: number, writeSeq: number | null, recovered: boolean, appliedVersion: string | undefined): Promise<ApprovalOutcome> {
    p.status = "applied";
    p.result = { status, writeSeq, recovered };
    if (typeof appliedVersion === "string") p.appliedVersion = appliedVersion;
    delete p.applyLease;
    if (!(await this.deps.store.swap(p, from, lease))) {
      const now = await this.deps.store.load(p.id);
      if (now?.status === "applied") return { ok: true, proposal: now, repeated: true };
      this.deps.logger.error("apply_finish_lost", { proposalId: p.id });
    }
    await this.safeAudit({ stage: "result", requestId, subject: p.requester, agentApp: p.agentApp, tool: "approval.apply", action: p.action, table: p.table, recordId: p.recordId, verdict: "ask", ruleId: p.ruleId, rulebookVersion: p.rulebookVersion, approver: p.approver ?? null, proposalId: p.id, downstreamStatus: status, writeSeq, detail: recovered ? "recovered_after_lost_reply" : "applied" });
    return { ok: true, proposal: p };
  }

  private async voidIt(p: Proposal, from: ProposalStatus, requestId: string, approver: string | null, code: ApprovalCode, message: string, lease?: LeaseClaim): Promise<ApprovalOutcome> {
    p.status = "void";
    p.reason = code;
    delete p.applyLease;
    if (!(await this.deps.store.swap(p, from, lease))) {
      const now = await this.deps.store.load(p.id);
      return { ok: false, code: "in_progress", message: `The proposal changed while it was being checked; it is now ${now?.status ?? "gone"}.`, ...(now ? { proposal: now } : {}) };
    }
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
