/** What a claim on a client request id found. */
export type IdempotencyClaim =
  | { kind: "new" }
  | { kind: "mismatch" }
  | { kind: "in_progress" }
  | { kind: "done"; outcome: unknown };

/**
 * Where client request ids are remembered. A caller claims the id before writing, then completes it with the outcome
 * (or releases it when nothing was written). The in-memory store answers at once; the database store is shared by every process.
 */
export interface IdempotencyStore {
  /** Claims a key for a request with this fingerprint, or reports what an earlier request with the same key left. */
  claim(key: string, fingerprint: string, nowMs: number): IdempotencyClaim | Promise<IdempotencyClaim>;
  /** Records the outcome of a request that wrote something, for repeats to get back. */
  complete(key: string, fingerprint: string, outcome: unknown): void | Promise<void>;
  /** Forgets a claim whose request wrote nothing, so it may be tried again. */
  release(key: string): void | Promise<void>;
}

/** Client request ids in memory: lost on restart, oldest forgotten first. */
export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly items = new Map<string, { fingerprint: string; state: "claimed" | "done"; outcome?: unknown }>();

  constructor(private readonly max = 10_000) {}

  /** Claims a key, or reports the earlier request's state. */
  claim(key: string, fingerprint: string): IdempotencyClaim {
    const prior = this.items.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return { kind: "mismatch" };
      return prior.state === "done" ? { kind: "done", outcome: structuredClone(prior.outcome) } : { kind: "in_progress" };
    }
    this.items.set(key, { fingerprint, state: "claimed" });
    if (this.items.size > this.max) this.items.delete(this.items.keys().next().value as string);
    return { kind: "new" };
  }

  /** Stores the outcome of a landed write. */
  complete(key: string, fingerprint: string, outcome: unknown): void {
    this.items.set(key, { fingerprint, state: "done", outcome: structuredClone(outcome) });
  }

  /** Drops a claim that wrote nothing. */
  release(key: string): void {
    this.items.delete(key);
  }
}
