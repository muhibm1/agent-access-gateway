import type { ApprovalService } from "./approval.js";
import { randomUUID } from "node:crypto";
import type { AuditLog, AuditInput } from "./audit.js";
import { type Clock, systemClock } from "./clock.js";
import type { IdempotencyStore } from "./idempotency.js";
import type { RequestLimiter } from "./limits.js";
import { describeError, type Logger } from "./log.js";
import type { Rulebook } from "./rulebook.js";
import type { PauseSwitch } from "./pause.js";
import { MemoryRefused } from "./memory/lineage.js";
import type { KnowledgePacks } from "./knowledge/pack.js";
import { MEMORY_TABLE, type MemoryService, MemoryUnavailableError } from "./memory/service.js";
import { type ActingIdentity, CredentialNeededError, type DownstreamIdentity, type ServiceNowClient, ServiceNowError, type WriteResult } from "./servicenow/client.js";
import { ServiceNowUnavailableError } from "./servicenow/rest.js";
import { type Plan, type ToolDef, SCOPE_READ, SCOPE_WRITE } from "./tools.js";
import type { CallerIdentity, RuleDecision } from "./types.js";
import { canonicalJson, sha256 } from "./util.js";

/** What the pipeline hands back to the transport. `meta` is gateway-written; `untrusted` is record text. */
export interface ToolOutcome {
  ok: boolean;
  meta: Record<string, unknown>;
  untrusted?: unknown;
  /** A fixed envelope marker, set only for a preloaded knowledge pack so the same pack wraps to the same bytes. */
  marker?: string;
}

export interface PipelineDeps {
  tools: ToolDef[];
  rulebook: Rulebook;
  limiter: RequestLimiter;
  /** Where client request ids are remembered. */
  idempotency: IdempotencyStore;
  audit: AuditLog;
  approval: ApprovalService;
  client: ServiceNowClient;
  identities: DownstreamIdentity;
  logger: Logger;
  /** The time a client request id claim and its lease are measured by. Defaults to the system clock. */
  clock?: Clock;
  /** How long an attempt holds a client request id before another may take over, in seconds. Defaults to 120; keep it above the write timeout. */
  claimLeaseSeconds?: number;
  /** The pause switch, read at the start of every call. Without it the gateway is never paused. */
  pause?: PauseSwitch;
  /** Agent memory. When set, every record shown to an agent is noted, so the notes it keeps stay tied to their records. */
  memory?: MemoryService;
  /** Preloaded knowledge packs, when turned on. */
  knowledge?: KnowledgePacks;
}

const GENERIC_STATUS_MESSAGE: Record<number, string> = {
  400: "ServiceNow rejected the request as invalid.",
  401: "ServiceNow does not know you.",
  403: "ServiceNow does not let you do that.",
  404: "No such record, or you are not allowed to see it.",
  409: "The record's workflow has no step from where it is now to the status you asked for. Nothing was changed.",
};


/** What the later steps of one call need from the earlier ones. */
interface Ctx {
  caller: CallerIdentity;
  requestId: string;
  toolName: string;
  tool: ToolDef;
  args: Record<string, unknown>;
  plan: Plan;
  decision: RuleDecision;
  base: { readonly requestId: string; readonly subject: string; readonly agentApp: string; readonly tool: string };
  common: Omit<AuditInput, "stage" | "requestId">;
  stop: (extra: Omit<AuditInput, "stage" | "requestId">, meta: Record<string, unknown>) => Promise<ToolOutcome>;
}

/**
 * The per-call pipeline after sign-in: rulebook, limits, audit intent, act as the person, audit result.
 * Any failure at a step stops the call and is recorded. Nothing here ever sees the inbound token.
 */
export class Pipeline {
  private readonly byName = new Map<string, ToolDef>();
  /** Client-request-id writes running in this process right now; finished ones are remembered by the idempotency store. */
  private readonly inflight = new Map<string, { fingerprint: string; outcome: Promise<ToolOutcome> }>();
  /** Names this pipeline as the holder of client request id claims. */
  readonly owner = `ppl_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

  constructor(private readonly deps: PipelineDeps) {
    for (const t of deps.tools) this.byName.set(t.name, t);
  }

  /**
   * Runs one tool call for a verified caller and returns what to tell them. A failure of a service the gateway itself
   * depends on (its database, most often) never reaches the caller as it is: the call is refused in plain words with a
   * reference, the refusal is audited, and if the audit cannot be written either a structured fail_closed event is logged.
   */
  async call(caller: CallerIdentity, requestId: string, toolName: string, rawArgs: unknown): Promise<ToolOutcome> {
    try {
      return await this.run(caller, requestId, toolName, rawArgs);
    } catch (e) {
      return this.failClosed(caller, requestId, toolName, e);
    }
  }

  /** Refuses a call that failed inside the gateway: logs the error kind, audits the refusal if it can, and echoes nothing internal. */
  private async failClosed(caller: CallerIdentity, requestId: string, toolName: string, e: unknown): Promise<ToolOutcome> {
    const d = this.deps;
    const kind = errorKind(e);
    let audited = true;
    try {
      await d.audit.record({ requestId, subject: caller.subject, agentApp: caller.agentApp, tool: toolName, stage: "decision", verdict: "deny", ruleId: "gateway.unavailable", rulebookVersion: d.rulebook.version, detail: kind });
    } catch {
      audited = false;
    }
    d.logger.error("fail_closed", { requestId, subject: caller.subject, tool: toolName, error_kind: kind, audited, error: describeError(e) });
    return { ok: false, meta: { verdict: "deny", rule: "gateway.unavailable", message: `The gateway could not complete the request because a service it depends on is unavailable. Nothing was done. Try again shortly, or quote reference ${requestId} to an administrator.` } };
  }

  /** The body of call(): every step from the tool lookup to the recorded result. */
  private async run(caller: CallerIdentity, requestId: string, toolName: string, rawArgs: unknown): Promise<ToolOutcome> {
    const d = this.deps;
    const base = { requestId, subject: caller.subject, agentApp: caller.agentApp, tool: toolName } as const;
    const stop = async (extra: Omit<AuditInput, "stage" | "requestId">, meta: Record<string, unknown>): Promise<ToolOutcome> => {
      try {
        await d.audit.record({ ...base, stage: "decision", verdict: "deny", rulebookVersion: d.rulebook.version, ...extra });
      } catch (e) {
        d.logger.error("audit_unavailable", { requestId, error: describeError(e) });
      }
      return { ok: false, meta: { verdict: "deny", ...meta } };
    };

    // Read at the start of every call and never cached: a pause made at any process stops new calls everywhere,
    // and calls already past this point finish. If the switch cannot be read, the call fails closed (see call()).
    if (d.pause && (await d.pause.state()).paused) {
      return stop({ ruleId: "gateway.paused" }, { rule: "gateway.paused", message: "The gateway is paused by its operators and is not taking new requests. Nothing was done. Try again later." });
    }

    const tool = this.byName.get(toolName);
    if (!tool) return stop({ ruleId: "tool.unknown" }, { rule: "tool.unknown", message: "There is no such tool." });

    const parsed = tool.schema.safeParse(rawArgs ?? {});
    if (!parsed.success) return stop({ ruleId: "input.invalid" }, { rule: "input.invalid", message: "The arguments are not valid for this tool.", problems: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).slice(0, 5) });
    const args = parsed.data as Record<string, unknown>;

    const needed = tool.kind === "write" ? SCOPE_WRITE : SCOPE_READ;
    if (!caller.scopes.includes(needed)) return stop({ ruleId: "pass.insufficient_scope", detail: needed }, { rule: "pass.insufficient_scope", message: `The token needs the ${needed} scope.` });

    const plan = tool.plan(args);
    const recordId = plan.recordId ?? null;
    const decision = d.rulebook.check({
      subject: caller.subject, groups: caller.groups, agentApp: caller.agentApp, action: plan.action,
      resource: { table: plan.table, ...(plan.scope ? { scope: plan.scope } : {}), ...(plan.recordId ? { recordId: plan.recordId } : {}), ...(plan.changes ? { changes: plan.changes } : {}) },
    });
    const common = { action: plan.action, table: plan.table, recordId, ruleId: decision.ruleId, rulebookVersion: decision.rulebookVersion };
    if (decision.verdict === "deny") return stop(common, { rule: decision.ruleId, message: `The rulebook does not allow this (${decision.reason ?? "deny"}).` });

    const lim = await d.limiter.checkRequest({ subject: caller.subject, agentApp: caller.agentApp, tool: toolName });
    if (!lim.ok) return stop({ ...common, ruleId: `limit.${lim.limit}`, detail: `retry_after_${lim.retryAfterSeconds}s` }, { rule: `limit.${lim.limit}`, message: `Too many requests. Try again in ${lim.retryAfterSeconds} seconds.`, retry_after_seconds: lim.retryAfterSeconds });

    const ctx: Ctx = { caller, requestId, toolName, tool, args, plan, decision, base, common, stop };
    const clientRequestId = typeof args.client_request_id === "string" ? args.client_request_id : undefined;
    // A change that needs approval is kept by client request id too, but only once it has been applied (see idempotent()).
    if ((decision.verdict === "allow" || decision.verdict === "ask") && plan.write && clientRequestId) return this.idempotent(ctx, clientRequestId);
    return this.execute(ctx);
  }

  /** Runs a write at most once per person, tool and client request id; a repeat gets the first result and writes nothing. */
  private async idempotent(ctx: Ctx, clientRequestId: string): Promise<ToolOutcome> {
    const d = this.deps;
    const { caller, requestId, toolName, args, base, common, decision, stop } = ctx;
    // Hashed, so the key is safe for any store and holds no request text.
    const key = sha256(`${caller.subject}\u0000${toolName}\u0000${clientRequestId}`);
    const { client_request_id: _omit, ...rest } = args;
    const fingerprint = sha256(canonicalJson(rest));
    const mismatch = () => stop({ ...common, ruleId: "idempotency.mismatch", correlationId: requestId }, { rule: "idempotency.mismatch", message: "That client request id was already used for a different request." });
    const replay = async (first: ToolOutcome): Promise<ToolOutcome> => {
      try {
        await d.audit.record({ ...base, ...common, stage: "result", verdict: decision.verdict, correlationId: requestId, detail: "idempotent.replay" });
      } catch (e) {
        d.logger.error("audit_unavailable", { requestId, error: describeError(e) });
        return { ok: false, meta: { verdict: "deny", rule: "audit.unavailable", message: "The audit log is unavailable, so nothing was done." } };
      }
      return { ...first, meta: { ...first.meta, replayed: true } };
    };
    // A repeat inside this process waits for the first attempt; across processes the store decides.
    const local = this.inflight.get(key);
    if (local) {
      if (local.fingerprint !== fingerprint) return mismatch();
      return replay(await local.outcome);
    }
    const run = (async (): Promise<{ kind: "fresh" | "replay" | "stop"; outcome: ToolOutcome }> => {
      const now = (d.clock ?? systemClock).now();
      const claim = await d.idempotency.claim(key, fingerprint, now, { owner: this.owner, correlationId: requestId, leaseMs: (d.claimLeaseSeconds ?? 120) * 1000 });
      if (claim.kind === "mismatch") return { kind: "stop", outcome: await mismatch() };
      if (claim.kind === "in_progress") return { kind: "stop", outcome: await stop({ ...common, ruleId: "idempotency.in_progress", correlationId: requestId }, { rule: "idempotency.in_progress", message: "A request with that client request id is still running. Try again shortly." }) };
      if (claim.kind === "done") return { kind: "replay", outcome: claim.outcome as ToolOutcome };
      if (claim.kind === "taken_over") {
        // An earlier attempt stopped without an outcome. Look for its write downstream first; only if none landed is the request run again.
        let found;
        try { found = await this.findEarlierWrite(caller.subject, claim.earlierCorrelationIds, ctx.plan); } catch (e) {
          await d.idempotency.release(key, this.owner);
          d.logger.error("idempotency_recovery_failed", { requestId, error: describeError(e) });
          return { kind: "stop", outcome: await stop({ ...common, ruleId: "idempotency.recovery_unavailable", correlationId: requestId }, { rule: "idempotency.recovery_unavailable", message: "An earlier attempt with that client request id stopped, and whether it wrote could not be checked. Try again shortly." }) };
        }
        if (found) {
          const out = await this.recovered(ctx, found.correlationId, found.write);
          if (out.ok || out.meta.rule === "audit.result_unavailable") await d.idempotency.complete(key, fingerprint, out, (d.clock ?? systemClock).now());
          return { kind: "fresh", outcome: out };
        }
      }
      let out: ToolOutcome;
      try { out = await this.execute(ctx); } catch (e) { await d.idempotency.release(key, this.owner); throw e; }
      if (out.meta.status === "outcome_unknown") {
        // The write may have landed. Look for it now; if it cannot be seen yet, keep the claim, so a retry waits for
        // the lease to run out and then looks again before it writes. The claim is never released here.
        let found;
        try { found = await this.findEarlierWrite(caller.subject, [requestId], ctx.plan); } catch { found = undefined; }
        if (found) {
          const rec = await this.recovered(ctx, found.correlationId, found.write);
          if (rec.ok || rec.meta.rule === "audit.result_unavailable") await d.idempotency.complete(key, fingerprint, rec, (d.clock ?? systemClock).now());
          return { kind: "fresh", outcome: rec };
        }
        return { kind: "fresh", outcome: out };
      }
      // Only an outcome where nothing was written may be tried again; a landed write (even an unrecorded one) is remembered.
      // A change that needs approval has landed only when it was applied: a pending proposal is asked about again with the same id.
      const landed = ctx.decision.verdict === "ask" ? out.ok && out.meta.status === "done" : out.ok || out.meta.rule === "audit.result_unavailable";
      if (landed) await d.idempotency.complete(key, fingerprint, out, (d.clock ?? systemClock).now());
      else await d.idempotency.release(key, this.owner);
      return { kind: "fresh", outcome: out };
    })();
    const entry = { fingerprint, outcome: run.then((r) => r.outcome) };
    this.inflight.set(key, entry);
    let r;
    try { r = await run; } finally { if (this.inflight.get(key) === entry) this.inflight.delete(key); }
    return r.kind === "replay" ? replay(r.outcome) : r.outcome;
  }

  /** Looks downstream, as the person, for a write made under any of the given correlation ids. */
  private async findEarlierWrite(subject: string, correlationIds: string[], plan: Plan): Promise<{ correlationId: string; write: WriteResult } | undefined> {
    const who = await this.deps.identities.forSubject(subject, plan.table);
    const hint = { table: plan.table, ...(plan.recordId ? { recordId: plan.recordId } : {}) };
    for (const correlationId of correlationIds) {
      const write = await this.deps.client.findWriteByCorrelation(who, correlationId, hint);
      if (write) return { correlationId, write };
    }
    return undefined;
  }

  /** Records and reports a write an earlier, interrupted attempt made, without writing again. */
  private async recovered(ctx: Ctx, correlationId: string, w: WriteResult): Promise<ToolOutcome> {
    const d = this.deps;
    const { base, common, decision, requestId } = ctx;
    const outcome: ToolOutcome = { ok: true, meta: { verdict: "allow", rule: decision.ruleId, status: "done", number: w.record.number ?? null, recovered: true } };
    try {
      await d.audit.record({ ...base, ...common, stage: "result", verdict: decision.verdict, recordId: w.record.sys_id ?? common.recordId ?? null, downstreamStatus: 200, writeSeq: w.historySeq, correlationId, detail: "recovered_after_lost_reply" });
    } catch (e) {
      d.logger.error("audit_result_unavailable", { requestId, correlation_id: correlationId, write_seq: w.historySeq, error: describeError(e) });
      return { ok: false, meta: { verdict: decision.verdict, rule: "audit.result_unavailable", status: "unrecorded", correlation_id: correlationId, message: `The request went through, but its result could not be written to the audit log, so it is not reported as done. Quote reference ${correlationId} to an administrator.` } };
    }
    return outcome;
  }

  /** Reads the record as the person and returns the first field whose current value the rule does not list, if any. */
  private async unmetCondition(who: ActingIdentity, plan: Plan, currentAllow: Record<string, string[]>): Promise<{ field: string; allowed: string[]; found: string } | undefined> {
    const row = await this.deps.client.get(who, plan.table, plan.recordId ?? "");
    for (const [field, allowed] of Object.entries(currentAllow)) {
      const now = row[field];
      if (typeof now !== "string" || !allowed.includes(now)) return { field, allowed, found: typeof now === "string" && now !== "" ? now : "not set" };
    }
    return undefined;
  }

  /** Counts the change, records the intent, acts as the person and records the result. */
  private async execute(ctx: Ctx): Promise<ToolOutcome> {
    const d = this.deps;
    const { caller, requestId, toolName, tool, args, plan, decision, base, common, stop } = ctx;
    const recordId = plan.recordId ?? null;
    if (decision.verdict === "allow" && decision.countsAgainstCap) {
      const cap = await d.limiter.consumeChange(caller.subject);
      if (!cap.ok) return stop({ ...common, ruleId: "limit.daily_changes", detail: `retry_after_${cap.retryAfterSeconds}s` }, { rule: "limit.daily_changes", message: `The daily limit on changes is used up. Try again in ${cap.retryAfterSeconds} seconds.`, retry_after_seconds: cap.retryAfterSeconds });
    }

    // Fail closed: the intent must be on record before anything is read or written as the person.
    try {
      await d.audit.record({ ...base, ...common, stage: "intent", verdict: decision.verdict, correlationId: requestId });
    } catch (e) {
      d.logger.error("audit_unavailable", { requestId, error: describeError(e) });
      return { ok: false, meta: { verdict: "deny", rule: "audit.unavailable", message: "The audit log is unavailable, so nothing was done." } };
    }

    let outcome: ToolOutcome;
    let result: Omit<AuditInput, "stage" | "requestId"> = { ...common, verdict: decision.verdict, correlationId: requestId };
    // Set when ServiceNow itself refused a change before it was queued for approval.
    let refusedBeforeQueue = false;
    try {
      const who = await d.identities.forSubject(caller.subject, plan.table);
      // A rule may only apply while the record holds certain values (a work state move is not a reopen). The record is
      // read as the person; a value outside the list, a missing field or a failed read all mean nothing is written.
      const unmet = decision.currentAllow && plan.write === "update" ? await this.unmetCondition(who, plan, decision.currentAllow) : undefined;
      if (unmet) {
        result = { ...result, downstreamStatus: 200, detail: "condition.refused" };
        outcome = { ok: false, meta: { verdict: "deny", rule: decision.ruleId, status: "refused", message: `The rulebook allows this change only while ${unmet.field} is ${unmet.allowed.join(" or ")}. It is ${unmet.found}, so nothing was changed.` } };
      } else if (decision.verdict === "ask") {
        // Ask ServiceNow first, as the person, whether it would let them make this change at all. A change the person
        // could never make is refused now rather than queued for an approver who cannot make it possible.
        if (plan.write === "update" && d.client.checkWrite) {
          try {
            await d.client.checkWrite(who, plan.table, plan.recordId ?? "", plan.changes ?? {});
          } catch (e) {
            if (e instanceof ServiceNowError && !(e instanceof CredentialNeededError) && e.status >= 400 && e.status < 500 && e.status !== 429) refusedBeforeQueue = true;
            throw e;
          }
        }
        const { proposal, reused } = await d.approval.propose({ requester: caller, action: plan.action, table: plan.table, recordId: plan.recordId ?? "", payload: plan.changes ?? {}, ruleId: decision.ruleId, countsAgainstCap: decision.countsAgainstCap === true });
        if (proposal.status === "pending") {
          result = { ...result, recordId: proposal.recordId, proposalId: proposal.id, downstreamStatus: 200, detail: reused ? "proposal.reused" : "proposal.created" };
          outcome = { ok: true, meta: { verdict: "ask", rule: decision.ruleId, status: "pending_approval", proposal_id: proposal.id, expires_at: new Date(proposal.expiresAt).toISOString(), message: "This change needs another person's approval. Nothing has been changed yet." } };
        } else {
          // The same change was approved: apply it now, in the requester's own request. The apply runs at most once; a repeat returns the first result.
          const applied = await d.approval.applyApproved(proposal.id, requestId);
          if (applied.ok) {
            result = { ...result, recordId: proposal.recordId, proposalId: proposal.id, downstreamStatus: 200, detail: applied.repeated ? "proposal.already_applied" : "proposal.applied" };
            outcome = { ok: true, meta: { verdict: "ask", rule: decision.ruleId, status: "done", proposal_id: proposal.id, approver: applied.proposal.approver ?? null, already_applied: applied.repeated === true, message: applied.repeated ? "This approved change was already applied. Nothing more was changed." : "The approved change was applied." } };
          } else {
            result = { ...result, recordId: proposal.recordId, proposalId: proposal.id, detail: `proposal.${applied.code}` };
            outcome = { ok: false, meta: { verdict: "ask", rule: decision.ruleId, status: "not_applied", proposal_id: proposal.id, code: applied.code, message: applied.message, ...(applied.retryAfterSeconds !== undefined ? { retry_after_seconds: applied.retryAfterSeconds } : {}) } };
          }
        }
      } else if (plan.write) {
        // The request id travels with the write, so the downstream history row can be matched to the intent record.
        const w = plan.write === "create" ? await d.client.create(who, plan.table, plan.changes ?? {}, { correlationId: requestId }) : await d.client.update(who, plan.table, plan.recordId ?? "", plan.changes ?? {}, { correlationId: requestId });
        result = { ...result, recordId: w.record.sys_id ?? recordId, downstreamStatus: 200, writeSeq: w.historySeq, detail: "written" };
        // With memory on, a record the agent is shown must be noted first. The write has landed either way, so if it
        // cannot be noted the result says done and leaves the record text out.
        let shown = true;
        if (d.memory) {
          try { await d.memory.observe(caller, plan.table, { record: w.record }); } catch (e) {
            shown = false;
            d.logger.error("memory_observe_failed", { requestId, error: describeError(e) });
          }
        }
        outcome = { ok: true, meta: { verdict: "allow", rule: decision.ruleId, status: "done", number: w.record.number ?? null }, ...(shown ? { untrusted: { record: w.record } } : {}) };
      } else {
        const r = await tool.run!({ client: d.client, who, caller, rulebook: d.rulebook, ...(d.memory ? { memory: d.memory } : {}), ...(d.knowledge ? { knowledge: d.knowledge } : {}) }, args, plan, decision as RuleDecision);
        // With memory on, what the agent is about to be shown is noted first; if it cannot be, nothing is shown.
        if (d.memory && r.untrusted !== undefined && plan.table !== MEMORY_TABLE) await d.memory.observe(caller, plan.table, r.untrusted);
        result = { ...result, downstreamStatus: 200, detail: "read" };
        outcome = { ok: true, meta: { verdict: "allow", rule: decision.ruleId, ...r.meta }, ...(r.untrusted !== undefined ? { untrusted: r.untrusted } : {}), ...(r.marker ? { marker: r.marker } : {}) };
      }
    } catch (e) {
      if (e instanceof CredentialNeededError && e.reason === "identity_provider_unavailable") {
        // Not ServiceNow's answer: the sign-in server could not give a ServiceNow credential for this person just now.
        // The status and the recorded 401 stay as before; the message and the audit detail say what happened.
        result = { ...result, downstreamStatus: e.status, detail: "identity_provider.unavailable" };
        outcome = { ok: false, meta: { verdict: decision.verdict, rule: decision.ruleId, status: "refused_by_servicenow", downstream_status: e.status, reason: "identity_provider_unavailable", message: "The sign-in server could not be reached to act as you in ServiceNow. Nothing was done. Try again shortly." } };
      } else if (e instanceof ServiceNowUnavailableError && e.writeMayHaveLanded && plan.write && decision.verdict === "allow") {
        // The write was sent and no answer came back, so it may have landed. Say so, and never call it nothing.
        result = { ...result, downstreamStatus: 504, detail: "downstream.outcome_unknown" };
        outcome = { ok: false, meta: { verdict: decision.verdict, rule: decision.ruleId, status: "outcome_unknown", correlation_id: requestId, message: "The system did not confirm the change, so it may have been made. Retry with the same client_request_id: the gateway checks for it before writing again." } };
      } else if (e instanceof MemoryRefused) {
        result = { ...result, downstreamStatus: 200, detail: "memory.refused" };
        outcome = { ok: false, meta: { verdict: decision.verdict, rule: decision.ruleId, status: "refused", message: e.message } };
      } else if (e instanceof MemoryUnavailableError) {
        d.logger.error("memory_observe_failed", { requestId, error: describeError(e) });
        result = { ...result, downstreamStatus: 503, detail: "memory.unavailable" };
        outcome = { ok: false, meta: { verdict: decision.verdict, rule: decision.ruleId, status: "failed", message: "The gateway could not keep track of what this read would show, so nothing is shown. Try again shortly." } };
      } else if (e instanceof ServiceNowError) {
        result = { ...result, downstreamStatus: e.status, detail: refusedBeforeQueue ? "precheck.refused" : "downstream.error" };
        const message = GENERIC_STATUS_MESSAGE[e.status] ?? "ServiceNow could not do that.";
        outcome = { ok: false, meta: { verdict: decision.verdict, rule: decision.ruleId, status: "refused_by_servicenow", downstream_status: e.status, message: refusedBeforeQueue ? `${message} Nothing was queued for approval, because no approval can make this change possible for you.` : message } };
      } else {
        d.logger.error("tool_failed", { requestId, tool: toolName, error: describeError(e) });
        result = { ...result, downstreamStatus: 500, detail: "gateway.error" };
        outcome = { ok: false, meta: { verdict: decision.verdict, rule: decision.ruleId, status: "failed", message: "The gateway could not complete the request." } };
      }
    }
    try {
      await d.audit.record({ ...base, ...result, stage: "result" });
    } catch (e) {
      // The action may already have happened and cannot be undone. Log it with the ids that identify it, try once to leave a marker record, and do not tell the caller it succeeded.
      d.logger.error("audit_result_unavailable", { requestId, correlation_id: requestId, record_id: result.recordId ?? null, write_seq: result.writeSeq ?? null, error: describeError(e) });
      if (!outcome.ok) return outcome;
      try {
        await d.audit.record({ ...base, ...result, stage: "decision", ruleId: "audit.result_unavailable", detail: "result_not_recorded" });
      } catch (e2) {
        d.logger.error("audit_marker_unavailable", { requestId, error: describeError(e2) });
      }
      return { ok: false, meta: { verdict: decision.verdict, rule: "audit.result_unavailable", status: "unrecorded", correlation_id: requestId, message: `The request went through, but its result could not be written to the audit log, so it is not reported as done. Quote reference ${requestId} to an administrator.` } };
    }
    return outcome;
  }
}

/** A short, fixed label for an internal error, safe for the audit log: a code like ENOTFOUND or a Postgres SQLSTATE, never the message. */
export function errorKind(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{2,24}$/.test(code)) return `error.${code}`;
  if (e instanceof Error && /^[A-Za-z]{1,40}$/.test(e.name)) return `error.${e.name}`;
  return "error.unknown";
}
