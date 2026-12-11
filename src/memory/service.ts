import type { Clock } from "../clock.js";
import { CredentialNeededError, type DownstreamIdentity, type Row, type ServiceNowClient, ServiceNowError } from "../servicenow/client.js";
import type { CallerIdentity } from "../types.js";
import {
  type Audience, type Certificate, checkBlocked, collect, erase, expirePools, type Identifiers, inAudience, type Lin,
  clean, lineage, MemoryRefused, type MemoryState, type Note, type Pool, poolKey, observe as observeRows, rewrite, sidsOf, supersede, view, visible,
} from "./lineage.js";
import type { NoteStore } from "./store.js";

/** The table name memory calls carry to the rulebook and the audit log. */
export const MEMORY_TABLE = "gateway_memory";

export interface MemoryOptions {
  /** Where the notes are kept. Defaults to the shared database when the gateway has one, otherwise this process. */
  store?: NoteStore;
  /** How long what an agent was shown can be linked to a new note line, in seconds. Defaults to two hours. */
  poolTtlSeconds?: number;
}

/** Thrown when the gateway could not note what an agent was shown; the call is then refused. */
export class MemoryUnavailableError extends Error {
  constructor() {
    super("The gateway could not record what the agent was shown.");
    this.name = "MemoryUnavailableError";
  }
}

export interface NoteView {
  name: string;
  audience: string;
  lines: string[];
}

const MAX_LINES_PER_NOTE = 200;
const MAX_POOL = 2000;

/** The record rows in a tool result: every object with a string sys_id, keeping only its string fields. */
export function rowsIn(untrusted: unknown, out: Row[] = [], depth = 0): Row[] {
  if (depth > 4 || untrusted === null || typeof untrusted !== "object") return out;
  if (Array.isArray(untrusted)) {
    for (const x of untrusted) rowsIn(x, out, depth + 1);
    return out;
  }
  const o = untrusted as Record<string, unknown>;
  if (typeof o.sys_id === "string" && o.sys_id) {
    const row: Row = {};
    for (const [k, v] of Object.entries(o)) if (typeof v === "string") row[k] = v;
    out.push(row);
    return out;
  }
  for (const v of Object.values(o)) rowsIn(v, out, depth + 1);
  return out;
}

/** The storage key of a note: its audience and its name, so notes for different audiences never collide. */
function noteKey(a: Audience, name: string): string {
  return a.kind === "person" ? `p:${a.subject}/${name}` : `g:${a.group}/${name}`;
}

/** How an audience is written in tool arguments and results: "me" or "group:<name>". */
function audienceLabel(a: Audience, subject: string): string {
  return a.kind === "person" ? (a.subject === subject ? "me" : "person") : `group:${a.group}`;
}

/**
 * Agent memory inside the gateway. Notes are kept with the record fields their words came from, and every recall
 * asks the system of record, as the reader, whether those records can still be read and whether they changed.
 */
export class MemoryService {
  private readonly ttlMs: number;

  constructor(private readonly deps: { store: NoteStore; client: ServiceNowClient; identities: DownstreamIdentity; clock: Clock; poolTtlSeconds?: number }) {
    this.ttlMs = (deps.poolTtlSeconds ?? 7200) * 1000;
  }

  /** Where the notes are kept, for the deletion sweep, which changes them in the same transactions. */
  get store(): NoteStore {
    return this.deps.store;
  }

  /** Notes which record fields a person's agent was just shown. Throws MemoryUnavailableError when it cannot. */
  async observe(caller: CallerIdentity, table: string, untrusted: unknown): Promise<void> {
    const rows = rowsIn(untrusted);
    if (rows.length === 0) return;
    const now = this.deps.clock.now();
    try {
      await this.deps.store.update((s) => {
        expirePools(s, now, this.ttlMs);
        observeRows(s, poolKey(caller.subject, caller.agentApp), table, rows, now, MAX_POOL);
      });
    } catch {
      throw new MemoryUnavailableError();
    }
  }

  /** Turns "me" or "group:<name>" into an audience the caller belongs to, or refuses. */
  audience(caller: CallerIdentity, label: string): Audience {
    if (label === "me") return { kind: "person", subject: caller.subject };
    const group = label.startsWith("group:") ? label.slice(6) : "";
    if (!group || !caller.groups.includes(group)) throw new MemoryRefused("You can keep notes for yourself (\"me\") or for a group you belong to (\"group:<name>\").");
    return { kind: "group", group };
  }

  /** Adds lines to a note (creating it), each linked to the records the agent was shown that hold its words. */
  async remember(caller: CallerIdentity, audienceArg: string, name: string, lines: string[]): Promise<{ note: string; added: number }> {
    const audience = this.audience(caller, audienceArg);
    const now = this.deps.clock.now();
    return this.deps.store.update((s) => {
      expirePools(s, now, this.ttlMs);
      const known = (full: string) => this.livingName(s, full);
      for (const text of [name.replaceAll("-", " "), ...lines]) checkBlocked(s, text, known);
      const pool = s.pools[poolKey(caller.subject, caller.agentApp)];
      const key = noteKey(audience, name);
      const note: Note = s.notes[key] ?? { name, nameLin: lineage(s, pool, name.replaceAll("-", " ")), owner: caller.subject, audience, lines: [], updatedAt: now };
      if (note.lines.length + lines.length > MAX_LINES_PER_NOTE) throw new MemoryRefused(`A note holds at most ${MAX_LINES_PER_NOTE} lines. Start another note or revise this one.`);
      for (const text of lines) note.lines.push({ text, lin: lineage(s, pool, text) });
      note.updatedAt = now;
      s.notes[key] = note;
      return { note: name, added: lines.length };
    });
  }

  /** Lists the caller's notes, or reads one, showing only the lines whose records the caller can still read. */
  async recall(caller: CallerIdentity, name?: string): Promise<NoteView[]> {
    const { state, live } = await this.prepare(caller, (n) => name === undefined || n.name === name);
    const out: NoteView[] = [];
    const seen: Lin[] = [];
    for (const note of this.mine(state, caller, (n) => name === undefined || n.name === name)) {
      if (!visible(note.nameLin, live)) continue;
      const lines = view(note, live).map((x) => x.text);
      if (lines.length === 0) continue;
      out.push({ name: note.name, audience: audienceLabel(note.audience, caller.subject), lines });
      seen.push(note.nameLin, ...note.lines.filter((l) => visible(l.lin, live)).map((l) => l.lin));
    }
    if (seen.length) {
      // Lines the agent read keep their sources when it copies them into another note.
      const now = this.deps.clock.now();
      await this.deps.store.update((s) => {
        expirePools(s, now, this.ttlMs);
        const pool = (s.pools[poolKey(caller.subject, caller.agentApp)] ??= { sids: [], sup: {}, at: now });
        pool.at = now;
        for (const lin of seen) absorbLive(s, pool, lin, live);
      });
    }
    return out;
  }

  /** Replaces the lines of a note that the caller can see; lines they cannot see stay as they are. */
  async revise(caller: CallerIdentity, audienceArg: string, name: string, lines: string[]): Promise<{ note: string; lines: number }> {
    const audience = this.audience(caller, audienceArg);
    const key = noteKey(audience, name);
    const { live } = await this.prepare(caller, (n) => noteKey(n.audience, n.name) === key);
    const now = this.deps.clock.now();
    return this.deps.store.update((s) => {
      const note = s.notes[key];
      if (!note || !visible(note.nameLin, live) || view(note, live).length === 0) throw new MemoryRefused("There is no note with that name for that audience.");
      for (const text of lines) checkBlocked(s, text, (full) => this.livingName(s, full));
      if (note.lines.length - view(note, live).length + lines.length > MAX_LINES_PER_NOTE) throw new MemoryRefused(`A note holds at most ${MAX_LINES_PER_NOTE} lines.`);
      rewrite(s, note, live, s.pools[poolKey(caller.subject, caller.agentApp)], lines);
      note.updatedAt = now;
      if (note.lines.length === 0) delete s.notes[key];
      collect(s);
      return { note: name, lines: lines.length };
    });
  }

  /** Erases a person from memory and returns the certificate. The rulebook lets only the privacy office call this. */
  async erase(ids: Identifiers): Promise<Certificate> {
    const now = this.deps.clock.now();
    return this.deps.store.update((s) => erase(s, ids, now));
  }

  /**
   * True when a first name and surname appear together in a record field the gateway holds: another person who shares
   * an erased person's surname. A surname on its own is never enough.
   */
  private livingName(s: MemoryState, full: string): boolean {
    const want = full.toLowerCase();
    if (!want.includes(" ")) return false;
    return Object.values(s.sources).some((src) => src.alive && src.text.toLowerCase().includes(want));
  }

  /** The caller's notes (their own and their groups'), optionally filtered. */
  private mine(s: MemoryState, caller: CallerIdentity, pick: (n: Note) => boolean): Note[] {
    return Object.values(s.notes).filter((n) => inAudience(n, caller.subject, caller.groups) && pick(n)).sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Reads, as the caller, every record the chosen notes rest on. A record that changed is brought up to date in memory
   * first (a line stating a value the change removed goes). Returns the memory and which sources the caller can read.
   * A record the caller may not read counts as unreadable; any other failure refuses the call.
   */
  private async prepare(caller: CallerIdentity, pick: (n: Note) => boolean): Promise<{ state: MemoryState; live: (sid: string) => boolean }> {
    let state = await this.deps.store.read();
    const notes = this.mine(state, caller, pick);
    const sids = new Set<string>();
    for (const n of notes) {
      for (const sid of sidsOf(n.nameLin)) sids.add(sid);
      for (const l of n.lines) for (const sid of sidsOf(l.lin)) sids.add(sid);
    }
    const records = new Map<string, { table: string; record: string }>();
    for (const sid of sids) {
      const src = state.sources[sid];
      if (src?.alive) records.set(`${src.table}\u0000${src.record}`, { table: src.table, record: src.record });
    }
    const rows = new Map<string, Row | null>();
    const who = new Map<string, Awaited<ReturnType<DownstreamIdentity["forSubject"]>> | null>();
    for (const [k, { table, record }] of records) {
      if (!who.has(table)) {
        try { who.set(table, await this.deps.identities.forSubject(caller.subject, table)); } catch (e) {
          if (notAllowed(e)) who.set(table, null); else throw e;
        }
      }
      const id = who.get(table);
      if (!id) { rows.set(k, null); continue; }
      try { rows.set(k, await this.deps.client.get(id, table, record)); } catch (e) {
        if (notAllowed(e)) rows.set(k, null); else throw e;
      }
    }
    const changes: Array<{ sid: string; current: string }> = [];
    for (const sid of sids) {
      const src = state.sources[sid];
      if (!src?.alive) continue;
      const row = rows.get(`${src.table}\u0000${src.record}`);
      const value = row?.[src.field];
      if (typeof value === "string" && clean(value) !== src.text) changes.push({ sid, current: clean(value) });
    }
    if (changes.length) state = await this.deps.store.update((s) => { supersede(s, changes); return structuredClone(s); });
    const live = (sid: string): boolean => {
      const src = state.sources[sid];
      if (!src?.alive) return false;
      const row = rows.get(`${src.table}\u0000${src.record}`);
      const value = row?.[src.field];
      return typeof value === "string" && clean(value) === src.text;
    };
    return { state, live };
  }
}

/** True for an answer that means "this person may not read that", as opposed to a failure that should stop the call. */
function notAllowed(e: unknown): boolean {
  if (e instanceof CredentialNeededError) return false;
  return e instanceof ServiceNowError && (e.status === 401 || e.status === 403 || e.status === 404);
}

/** Adds to the pool only the sources of a line that the reader can read. */
function absorbLive(s: MemoryState, pool: Pool, lin: Lin, live: (sid: string) => boolean): void {
  for (const [t, sids] of Object.entries(lin)) {
    const ok = sids.filter((sid) => live(sid) && s.sources[sid]);
    if (!ok.length) continue;
    const have = (pool.sup[t] ??= []);
    for (const sid of ok) if (!have.includes(sid)) have.push(sid);
  }
}

