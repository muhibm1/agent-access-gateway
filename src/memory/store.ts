import { randomBytes } from "node:crypto";
import type { Database } from "../store/db.js";
import { withTransaction } from "../store/db.js";
import { emptyState, type MemoryState } from "./lineage.js";

/**
 * Where the agents' notes, and the record fields they were built from, are kept. One document, changed only inside
 * update(), so two calls can never interleave their changes. Both stores fail loudly; callers then refuse the call.
 */
export interface NoteStore {
  /** Reads the memory as it is now. */
  read(): Promise<MemoryState>;
  /** Runs fn on the memory and keeps what it changed, all or nothing. If fn throws, nothing is kept. */
  update<T>(fn: (s: MemoryState) => T | Promise<T>): Promise<T>;
}

/** A fresh memory with its own random salt for hashing the identifiers of erased people. */
export function freshState(): MemoryState {
  return emptyState(randomBytes(16).toString("hex"));
}

/** The memory in this process, for a gateway without a shared database. Calls are run one at a time. */
export class MemoryNoteStore implements NoteStore {
  private state: MemoryState = freshState();
  private queue: Promise<unknown> = Promise.resolve();

  /** Returns a copy of the memory. */
  async read(): Promise<MemoryState> {
    await this.queue.catch(() => undefined);
    return structuredClone(this.state);
  }

  /** Runs fn on a copy and keeps the copy only if fn finished. */
  update<T>(fn: (s: MemoryState) => T | Promise<T>): Promise<T> {
    const run = this.queue.catch(() => undefined).then(async () => {
      const draft = structuredClone(this.state);
      const out = await fn(draft);
      this.state = draft;
      return out;
    });
    this.queue = run;
    return run;
  }
}

/**
 * The memory as one row of gateway_memory in the shared database, so every process sees the same notes. Each change
 * locks the row for its transaction. This suits a team's deployment; a much larger one would split the memory by team.
 */
export class PgNoteStore implements NoteStore {
  constructor(private readonly db: Database) {}

  /** Reads the memory; no row yet means nothing has been remembered. */
  async read(): Promise<MemoryState> {
    const r = await this.db.pool.query<{ state: MemoryState }>("SELECT state FROM gateway_memory WHERE name = 'memory'");
    return r.rows[0]?.state ?? freshState();
  }

  /** Locks the row, runs fn on its memory and writes it back in the same transaction. */
  async update<T>(fn: (s: MemoryState) => T | Promise<T>): Promise<T> {
    return withTransaction(this.db, async (c) => {
      await c.query("INSERT INTO gateway_memory (name, state) VALUES ('memory', $1) ON CONFLICT (name) DO NOTHING", [JSON.stringify(freshState())]);
      const r = await c.query<{ state: MemoryState }>("SELECT state FROM gateway_memory WHERE name = 'memory' FOR UPDATE");
      const state = r.rows[0]!.state;
      const out = await fn(state);
      await c.query("UPDATE gateway_memory SET state = $1 WHERE name = 'memory'", [JSON.stringify(state)]);
      return out;
    });
  }
}
