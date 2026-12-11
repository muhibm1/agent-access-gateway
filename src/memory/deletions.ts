import type { Clock } from "../clock.js";
import type { Logger } from "../log.js";
import { forgetRecord } from "./lineage.js";
import type { NoteStore } from "./store.js";

/** One deletion reported by the system of record: which table, which record, and the feed's own time stamp for it. */
export interface Deletion {
  table: string;
  record: string;
  at: string;
}

/** Where deletions come from. `since` is the cursor from the last read (undefined the first time). */
export interface DeletionFeed {
  /** Deletions at or after `since`, oldest first, at most `limit` of them. */
  read(since: string | undefined, limit: number): Promise<Deletion[]>;
}

/** What one sweep did. Counts only, never record text. */
export interface SweepResult {
  read: number;
  applied: number;
  sourcesWiped: number;
  linesRemoved: number;
  cursor: string | undefined;
}

const SYS_ID = /^[0-9a-f]{32}$/;
const TABLE = /^[a-z][a-z0-9_]{0,79}$/;
const STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/**
 * ServiceNow's record of deletions: the sys_audit_delete table, which an instance fills for every audited table
 * (incident and kb_knowledge are audited by default). Read with a credential of its own, for a login that can read
 * that one table; the gateway never uses it for anything else and it is never a person's credential.
 */
export class ServiceNowDeletionFeed implements DeletionFeed {
  private readonly base: string;

  constructor(private readonly opts: {
    baseUrl: string;
    /** The Authorization header value for the deletion reader login, fetched fresh for each read. */
    authorization: () => Promise<string>;
    /** Only deletions from these tables are read. */
    tables: string[];
    fetch?: typeof fetch;
    timeoutMs?: number;
    allowInsecureHttp?: boolean;
  }) {
    const u = new URL(opts.baseUrl);
    if (u.protocol !== "https:" && !(opts.allowInsecureHttp && u.protocol === "http:")) throw new Error("The deletion feed needs an https address.");
    this.base = u.origin;
    if (opts.tables.length === 0 || !opts.tables.every((t) => TABLE.test(t))) throw new Error("The deletion feed needs valid table names.");
  }

  /** Reads sys_audit_delete rows created at or after `since` for the chosen tables, oldest first. */
  async read(since: string | undefined, limit: number): Promise<Deletion[]> {
    if (since !== undefined && !STAMP.test(since)) throw new Error("The deletion cursor is not a ServiceNow time stamp.");
    const q = [`tablenameIN${this.opts.tables.join(",")}`, ...(since ? [`sys_created_on>=${since}`] : []), "ORDERBYsys_created_on", "ORDERBYsys_id"].join("^");
    const params = new URLSearchParams({ sysparm_query: q, sysparm_fields: "tablename,documentkey,sys_created_on", sysparm_limit: String(limit), sysparm_display_value: "false", sysparm_exclude_reference_link: "true" });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.opts.timeoutMs ?? 15_000);
    try {
      const res = await (this.opts.fetch ?? fetch)(`${this.base}/api/now/table/sys_audit_delete?${params}`, {
        method: "GET", redirect: "manual", signal: ctl.signal,
        headers: { Authorization: await this.opts.authorization(), Accept: "application/json" },
      });
      if (res.status !== 200) throw new Error(`The deletion feed answered ${res.status}.`);
      const body = (await res.json()) as { result?: unknown };
      if (!Array.isArray(body.result)) throw new Error("The deletion feed sent a reply this client cannot read.");
      const out: Deletion[] = [];
      for (const r of body.result as Array<Record<string, unknown>>) {
        const table = r.tablename, record = r.documentkey, at = r.sys_created_on;
        if (typeof table !== "string" || typeof record !== "string" || typeof at !== "string") continue;
        if (!TABLE.test(table) || !SYS_ID.test(record) || !STAMP.test(at)) continue;
        out.push({ table, record, at });
      }
      return out;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Reads the feed from where the last sweep stopped and wipes every deleted record from memory. The cursor is kept in
 * the same transaction as the wipe, so a sweep that fails part way is repeated in full and none is half applied. The
 * cursor is inclusive (deletions at the same second as the last one are read again); applying one twice does nothing.
 */
export async function sweepDeletions(feed: DeletionFeed, store: NoteStore, pageSize = 500, maxPages = 20): Promise<SweepResult> {
  const total: SweepResult = { read: 0, applied: 0, sourcesWiped: 0, linesRemoved: 0, cursor: undefined };
  let cursor = (await store.read()).deletionCursor;
  for (let page = 0; page < maxPages; page += 1) {
    const batch = await feed.read(cursor, pageSize);
    total.read += batch.length;
    const before = cursor;
    const r = await store.update((s) => {
      let applied = 0, sourcesWiped = 0, linesRemoved = 0;
      for (const d of batch) {
        const x = forgetRecord(s, d.table, d.record);
        if (x.sourcesWiped) applied += 1;
        sourcesWiped += x.sourcesWiped;
        linesRemoved += x.linesRemoved;
      }
      const last = batch[batch.length - 1]?.at;
      if (last && (!s.deletionCursor || last > s.deletionCursor)) s.deletionCursor = last;
      return { applied, sourcesWiped, linesRemoved, cursor: s.deletionCursor };
    });
    total.applied += r.applied;
    total.sourcesWiped += r.sourcesWiped;
    total.linesRemoved += r.linesRemoved;
    cursor = r.cursor;
    total.cursor = cursor;
    // A short page is the end. A full page whose last stamp equals the cursor it started from cannot move forward
    // (more than a page of deletions in one second): stop rather than loop; the next sweep reads it again.
    if (batch.length < pageSize || cursor === before) break;
  }
  return total;
}

/** Runs a sweep now and then every intervalSeconds, logging counts. A failed sweep is logged and tried again next time. */
export function scheduleDeletionSweep(feed: DeletionFeed, store: NoteStore, logger: Logger, intervalSeconds: number, clock?: Clock): { stop(): Promise<void> } {
  let running: Promise<unknown> = Promise.resolve();
  const tick = () => {
    running = sweepDeletions(feed, store).then(
      (r) => { if (r.applied || r.read) logger.info("memory_deletion_sweep", { read: r.read, applied: r.applied, sourcesWiped: r.sourcesWiped, linesRemoved: r.linesRemoved, at: clock?.now() }); },
      (e: unknown) => logger.error("memory_deletion_sweep_failed", { error: e instanceof Error ? e.name : "unknown" }),
    );
  };
  tick();
  const timer = setInterval(tick, intervalSeconds * 1000);
  timer.unref?.();
  return { async stop() { clearInterval(timer); await running.catch(() => undefined); } };
}
