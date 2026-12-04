/** What a claim on a client request id found. */
export type IdempotencyClaim =
  | { kind: "new" }
  | { kind: "mismatch" }
  | { kind: "in_progress" }
  | { kind: "done"; outcome: unknown }
  /**
   * An earlier attempt claimed the id and its lease ran out without an outcome (its process stopped or hung). The caller
   * now holds the claim and must look downstream for a write made under any of the earlier correlation ids before
   * running the request again.
   */
  | { kind: "taken_over"; earlierCorrelationIds: string[] };

/** Who is claiming a client request id: the process (owner), the correlation id its write will carry, and for how long. */
export interface ClaimHolder {
  owner: string;
  correlationId: string;
  leaseMs: number;
}

/**
 * Where client request ids are remembered. A caller claims the id before writing, under a lease, then completes it with
 * the outcome (or releases it when nothing was written). A claim whose lease ran out may be taken over by another
 * attempt, which is told the earlier attempts' correlation ids so it can find a write that landed. The in-memory store
 * answers at once; the database store is shared by every process.
 */
export interface IdempotencyStore {
  /** Claims a key for a request with this fingerprint, or reports what an earlier request with the same key left. */
  claim(key: string, fingerprint: string, nowMs: number, holder: ClaimHolder): IdempotencyClaim | Promise<IdempotencyClaim>;
  /**
   * Records the outcome of a request that wrote something, for repeats to get back. `nowMs` is when the outcome was
   * recorded: retention keeps the outcome for its window counted from then, not from the first claim, which may be
   * much older when a later attempt recovered the write.
   */
  complete(key: string, fingerprint: string, outcome: unknown, nowMs?: number): void | Promise<void>;
  /** Forgets a claim whose request wrote nothing, if this owner still holds it, so it may be tried again. */
  release(key: string, owner: string): void | Promise<void>;
}

interface MemoryClaim {
  fingerprint: string;
  state: "claimed" | "done";
  outcome?: unknown;
  owner?: string;
  until?: number;
  correlations: string[];
}

/** Says what an existing claim means for a new attempt, given the time; shared by the memory and database stores. */
export function judgeClaim(prior: { fingerprint: string; state: string; until: number | null; outcome?: unknown }, fingerprint: string, nowMs: number): "mismatch" | "done" | "in_progress" | "expired" {
  if (prior.fingerprint !== fingerprint) return "mismatch";
  if (prior.state === "done") return "done";
  return prior.until !== null && prior.until < nowMs ? "expired" : "in_progress";
}

/** Client request ids in memory: lost on restart, oldest forgotten first. */
export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly items = new Map<string, MemoryClaim>();

  constructor(private readonly max = 10_000) {}

  /** Claims a key, takes over an expired claim, or reports the earlier request's state. */
  claim(key: string, fingerprint: string, nowMs: number, holder: ClaimHolder): IdempotencyClaim {
    const prior = this.items.get(key);
    if (prior) {
      const verdict = judgeClaim({ ...prior, until: prior.until ?? null }, fingerprint, nowMs);
      if (verdict === "mismatch") return { kind: "mismatch" };
      if (verdict === "done") return { kind: "done", outcome: structuredClone(prior.outcome) };
      if (verdict === "in_progress") return { kind: "in_progress" };
      const earlier = [...prior.correlations];
      prior.owner = holder.owner;
      prior.until = nowMs + holder.leaseMs;
      prior.correlations.push(holder.correlationId);
      return { kind: "taken_over", earlierCorrelationIds: earlier };
    }
    this.items.set(key, { fingerprint, state: "claimed", owner: holder.owner, until: nowMs + holder.leaseMs, correlations: [holder.correlationId] });
    if (this.items.size > this.max) this.items.delete(this.items.keys().next().value as string);
    return { kind: "new" };
  }

  /** Stores the outcome of a landed write. */
  complete(key: string, fingerprint: string, outcome: unknown): void {
    const prior = this.items.get(key);
    this.items.set(key, { fingerprint, state: "done", outcome: structuredClone(outcome), correlations: prior?.correlations ?? [] });
  }

  /** Drops a claim that wrote nothing, when this owner still holds it. */
  release(key: string, owner: string): void {
    const prior = this.items.get(key);
    if (prior && prior.state === "claimed" && prior.owner === owner) this.items.delete(key);
  }
}
