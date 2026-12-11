import { createHash } from "node:crypto";

/**
 * Lineage for the agent's notes: every line remembers which record fields its words came from.
 *
 * When the gateway hands an agent a record, each field becomes a source. When the agent saves a note line, each
 * meaningful word of the line (a date, a number of three or more digits, an email, an id, or a word of four letters
 * or more that is not a common one) is linked to every source the person's agent was recently shown that holds the
 * same word. Nothing here asks a model where a line came from.
 *
 * Three things a record can go through, one rule for all of them:
 * - restricted or deleted: a reader sees a line only if, for every linked word, they can still read at least one of
 *   the records behind it. The gateway asks the system of record, as the reader, each time.
 * - changed: the old version of the field is replaced by the new one. A line that states a value the change removed
 *   goes; its other words are linked to the new version.
 * - erased: every source that names the person is dead and wiped; a line goes when one of its words has no live
 *   source left; a scan in code removes what is left; the person's details are blocked from being written again.
 */

export type Lin = Record<string, string[]>;

export interface Source {
  table: string;
  /** The record's sys_id (or key), used to read it again as the person. */
  record: string;
  field: string;
  /** The field's value when it was seen. Wiped when the source is erased. */
  text: string;
  alive: boolean;
}

export interface Line {
  text: string;
  lin: Lin;
}

export type Audience = { kind: "person"; subject: string } | { kind: "group"; group: string };

export interface Note {
  name: string;
  nameLin: Lin;
  owner: string;
  audience: Audience;
  lines: Line[];
  updatedAt: number;
}

/** What one person's agent was shown recently: the sources it may link new lines to. */
export interface Pool {
  sids: string[];
  /** Links carried by note lines and names the agent read, so a copied line keeps its lineage. */
  sup: Lin;
  at: number;
}

export interface Certificate {
  id: string;
  at: number;
  sourcesDeleted: number;
  linesRemovedByLineage: number;
  linesRemovedByScan: number;
  notesRenamed: number;
  left: number;
  complete: boolean;
}

export interface MemoryState {
  version: 1;
  /** A secret of this deployment, used to hash blocked identifiers. */
  salt: string;
  sources: Record<string, Source>;
  notes: Record<string, Note>;
  pools: Record<string, Pool>;
  blocked: { names: string[]; surnames: string[]; emails: string[]; phones: string[] };
  certificates: Certificate[];
  /** Where the deletion feed was last read up to (the feed's own time stamp), so each deletion is applied once. */
  deletionCursor?: string;
}

/** Thrown when a memory request cannot be carried out; the message goes back to the agent. */
export class MemoryRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryRefused";
  }
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_WORDS = new Set("january february march april june july august september sept october november december".split(" "));
/** Common words. A line is never tied to a record by one of these, so a deletion cannot take an unrelated line with it. */
const STOP = new Set(`the this that these those with from into onto about after before under over open only note notes
request requested asked said told your their there where which while what when will would should could have has had
been being were does done doing make made also just still then than them they some such each other more most less very
much many even ever never always again here into upon within without across along among around because since until
unless whether either neither both every same well like need needs needed want wants please thanks thank sure okay
know known check checked checking see seen look looked call called email emails mail sent send next last first today
tomorrow yesterday week weeks month months year years time times date dates day days hour hours minute minutes
monday tuesday wednesday thursday friday saturday sunday team teams group groups staff people person user users
record records ticket tickets incident incidents issue issues change changes changed update updated updates create
created status state none unknown verified unverified added deleted renamed source sources restricted visibility
confidential memory memories folder file files item items number numbers detail details info information
work working worked case cases customer customers support service services desk system systems agent agents true false`.split(/\s+/));
const HOUSEKEEPING = new Set(["sys_id", "sys_mod_count", "sys_updated_on", "sys_updated_by", "sys_created_on", "sys_created_by", "correlation_id"]);

const tokenCache = new Map<string, Set<string>>();

/** The tokens of a text that can carry a fact: dates, numbers, emails, ids and uncommon words of four letters or more. */
export function tokens(text: string): Set<string> {
  const hit = tokenCache.get(text);
  if (hit) return hit;
  const out = new Set<string>();
  let low = text.toLowerCase();
  for (const m of low.matchAll(/\b(20\d\d)-(\d\d)-(\d\d)\b/g)) out.add(`d${m[2]}${m[3]}`);
  low = low.replace(/\b20\d\d-\d\d-\d\d\b/g, " ");
  for (const m of low.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?!\d)/g)) out.add(`d${pad(MONTHS[m[1]!]!)}${pad(Number(m[2]))}`);
  for (const m of low.matchAll(/(?<!\d)(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/g)) out.add(`d${pad(MONTHS[m[2]!]!)}${pad(Number(m[1]))}`);
  // Letters and digits of any script, like Python's \w in the rule this was ported from; every trailing dot goes.
  for (const m of low.matchAll(/[\p{L}\p{N}_.+-]+@[\p{L}\p{N}_.-]+/gu)) out.add(m[0].replace(/\.+$/, ""));
  for (const m of low.matchAll(/\b[a-z][a-z0-9_]{0,19}-\d{1,9}\b/g)) out.add(m[0]);
  for (const m of low.matchAll(/\b[a-z]{2,5}\d{4,}\b/g)) out.add(m[0]);
  for (const m of low.matchAll(/(?<![\w.])\d[\d,]*(?:\.\d+)?/g)) {
    const v = m[0].replaceAll(",", "").replace(/\.$/, "");
    if (v.replace(".", "").length >= 3 && !/^20\d\d$/.test(v)) out.add(`n${v}`);
  }
  for (const m of low.matchAll(/[a-z]{4,}/g)) if (!STOP.has(m[0]) && !MONTH_WORDS.has(m[0])) out.add(`w${m[0]}`);
  if (tokenCache.size > 50_000) tokenCache.clear();
  tokenCache.set(text, out);
  return out;
}

/** The words of a text that can state a value: its tokens, plus numbers of any length outside dates. */
export function values(text: string): Set<string> {
  const out = new Set(tokens(text));
  const low = text.toLowerCase().replace(/\b20\d\d-\d\d-\d\d\b/g, " ");
  for (const m of low.matchAll(/(?<![\w.])\d[\d,]*(?:\.\d+)?/g)) out.add(`n${m[0].replaceAll(",", "").replace(/\.$/, "")}`);
  return out;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function sha(text: string, n = 12): string {
  return createHash("sha256").update(text).digest("hex").slice(0, n);
}

/** An empty memory. */
export function emptyState(salt: string): MemoryState {
  return { version: 1, salt, sources: {}, notes: {}, pools: {}, blocked: { names: [], surnames: [], emails: [], phones: [] }, certificates: [] };
}

/** Record text as memory keeps it: without NUL characters, which the shared database cannot store. */
export function clean(text: string): string {
  return text.includes("\u0000") ? text.replaceAll("\u0000", "") : text;
}

export function poolKey(subject: string, agentApp: string): string {
  return `${subject}\n${agentApp}`;
}

/** Registers one version of a record field as a source and returns its id. */
export function register(s: MemoryState, table: string, record: string, field: string, text: string): string {
  const sid = `${table}:${record}:${field}#${sha(text)}`;
  if (!s.sources[sid]) s.sources[sid] = { table, record, field, text, alive: true };
  return sid;
}

/** Records that a person's agent was shown some rows of a table. Housekeeping fields are left out. */
export function observe(s: MemoryState, key: string, table: string, rows: Array<Record<string, string>>, now: number, maxPool = 5000): void {
  const pool = (s.pools[key] ??= { sids: [], sup: {}, at: now });
  pool.at = now;
  for (const row of rows) {
    const record = row.sys_id;
    if (!record) continue;
    for (const [field, value] of Object.entries(row)) {
      if (HOUSEKEEPING.has(field) || typeof value !== "string" || !value.trim()) continue;
      const text = clean(value);
      if (tokens(text).size === 0) continue;
      const sid = register(s, table, record, field, text);
      if (!s.sources[sid]!.alive) continue;
      const at = pool.sids.indexOf(sid);
      if (at >= 0) pool.sids.splice(at, 1);
      pool.sids.push(sid);
    }
  }
  if (pool.sids.length > maxPool) pool.sids.splice(0, pool.sids.length - maxPool);
}

/** Drops pools nobody has used within the time to live. */
export function expirePools(s: MemoryState, now: number, ttlMs: number): void {
  for (const [k, p] of Object.entries(s.pools)) if (now - p.at > ttlMs) delete s.pools[k];
}

/** Links each token of a new line to the live sources the person's agent was shown that hold it. */
export function lineage(s: MemoryState, pool: Pool | undefined, text: string): Lin {
  const lin: Lin = {};
  for (const t of tokens(text)) {
    const sids = new Set<string>();
    for (const sid of pool?.sids ?? []) if (tokens(s.sources[sid]?.text ?? "").has(t)) sids.add(sid);
    for (const sid of pool?.sup[t] ?? []) if (s.sources[sid]) sids.add(sid);
    const live = [...sids].filter((sid) => s.sources[sid]!.alive);
    if (sids.size > 0 && live.length === 0 && !t.startsWith("w")) {
      throw new MemoryRefused("This text repeats a detail (a number, date, email or id) that only a deleted or changed record held. Write it without that detail, or read the current record first.");
    }
    if (live.length > 0) lin[t] = live;
  }
  return lin;
}

/** Adds the links of a line the agent read to its pool, so a line it copies keeps the same sources. */
export function absorb(pool: Pool, lin: Lin): void {
  for (const [t, sids] of Object.entries(lin)) {
    const have = (pool.sup[t] ??= []);
    for (const sid of sids) if (!have.includes(sid)) have.push(sid);
  }
}

/** Every source id a line or name depends on. */
export function sidsOf(lin: Lin): string[] {
  return [...new Set(Object.values(lin).flat())];
}

/** How a source looks to one reader right now. */
export type Liveness = "live" | "unreadable" | { changedTo: string };

/** True when, for every linked token, at least one source behind it is live for the reader. */
export function visible(lin: Lin, live: (sid: string) => boolean): boolean {
  return Object.values(lin).every((sids) => sids.some(live));
}

/** True when the reader is in the note's audience. */
export function inAudience(note: Note, subject: string, groups: string[]): boolean {
  return note.audience.kind === "person" ? note.audience.subject === subject : groups.includes(note.audience.group);
}

/** Removes lines (and renames notes) left with a token that has no live source. Returns the counts. */
export function purge(s: MemoryState): { removed: number; renamed: number } {
  let removed = 0;
  let renamed = 0;
  const alive = (sid: string) => s.sources[sid]?.alive === true;
  for (const [key, note] of Object.entries(s.notes)) {
    const keep = note.lines.filter((l) => visible(l.lin, alive));
    removed += note.lines.length - keep.length;
    note.lines = keep;
    if (!visible(note.nameLin, alive)) {
      const name = `note-${sha(key, 8)}`;
      delete s.notes[key];
      note.name = name;
      note.nameLin = {};
      s.notes[name] = note;
      renamed += 1;
    }
  }
  for (const [key, note] of Object.entries(s.notes)) if (note.lines.length === 0) delete s.notes[key];
  return { removed, renamed };
}

/**
 * Replaces old versions of fields with their current values. A line built on an old version goes if it states a value
 * the change removed; its other tokens are linked to the new version. Then the old versions are dead.
 */
export function supersede(s: MemoryState, changes: Array<{ sid: string; current: string }>): { removed: number } {
  const gone = new Map<string, Set<string>>();
  const next = new Map<string, string>();
  for (const { sid, current } of changes) {
    const src = s.sources[sid];
    if (!src || !src.alive || src.text === current) continue;
    const newSid = register(s, src.table, src.record, src.field, current);
    s.sources[newSid]!.alive = true;
    const after = values(current);
    gone.set(sid, new Set([...values(src.text)].filter((v) => !after.has(v))));
    next.set(sid, newSid);
  }
  if (gone.size === 0) return { removed: 0 };
  const relink = (lin: Lin) => {
    for (const [t, sids] of Object.entries(lin)) {
      for (const sid of [...sids]) {
        const n = next.get(sid);
        if (n && tokens(s.sources[n]!.text).has(t) && !sids.includes(n)) sids.push(n);
      }
    }
  };
  let removed = 0;
  for (const note of Object.values(s.notes)) {
    const keep: Line[] = [];
    for (const line of note.lines) {
      const mine = sidsOf(line.lin).filter((sid) => gone.has(sid));
      const vals = values(line.text);
      if (mine.some((sid) => [...gone.get(sid)!].some((v) => vals.has(v)))) { removed += 1; continue; }
      relink(line.lin);
      keep.push(line);
    }
    note.lines = keep;
    relink(note.nameLin);
  }
  for (const pool of Object.values(s.pools)) {
    relink(pool.sup);
    // The old version stays in the pool, dead, so a value only it held cannot be written back from the agent's context.
    pool.sids = pool.sids.flatMap((sid) => (next.has(sid) ? [sid, next.get(sid)!] : [sid]));
  }
  for (const sid of next.keys()) s.sources[sid]!.alive = false;
  removed += purge(s).removed;
  return { removed };
}

/** A person's identifiers, as given to an erasure: full names, email addresses and phone numbers. */
export interface Identifiers {
  names: string[];
  emails: string[];
  phones: string[];
}

function phoneKey(p: string): string {
  const digits = p.replace(/\D/g, "");
  return digits.length >= 7 ? digits.slice(-7) : "";
}

function wordsOf(text: string): string[] {
  return (text.match(/[A-Za-z][A-Za-z'’]*/g) ?? []).map((w) => w.replace(/['’]s?$/, "").toLowerCase());
}

/** Which of a person's identifiers a text holds. */
export function found(text: string, ids: Identifiers): boolean {
  const low = text.toLowerCase();
  if (ids.emails.some((e) => low.includes(e.toLowerCase()))) return true;
  const phones = new Set(ids.phones.map(phoneKey).filter(Boolean));
  if (phones.size && (text.match(/\+?\d[\d ().-]{5,}\d/g) ?? []).some((p) => phones.has(phoneKey(p)))) return true;
  const words = wordsOf(text);
  return ids.names.some((n) => {
    const parts = wordsOf(n);
    if (parts.length === 0) return false;
    const surname = parts[parts.length - 1]!;
    return words.some((w, i) => w === surname && (parts.length === 1 || words[i - 1] === parts[parts.length - 2]));
  });
}

function digest(s: MemoryState, kind: string, value: string): string {
  return sha(`${s.salt}|${kind}|${value.toLowerCase()}`, 24);
}

/** Refuses text that holds the name, email or phone of a person whose data was erased. */
export function checkBlocked(s: MemoryState, text: string, known: (fullName: string) => boolean = () => false): void {
  const b = s.blocked;
  if (!b.names.length && !b.emails.length && !b.phones.length) return;
  const refuse = (what: string) => { throw new MemoryRefused(`This text has the ${what} of a person whose data was erased. It cannot be written back. Write it without their name and contact details.`); };
  for (const e of text.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? []) if (b.emails.includes(digest(s, "email", e))) refuse("email address");
  for (const p of text.match(/\+?\d[\d ().-]{5,}\d/g) ?? []) { const k = phoneKey(p); if (k && b.phones.includes(digest(s, "phone", k))) refuse("phone number"); }
  const words = wordsOf(text);
  words.forEach((w, i) => {
    if (!b.surnames.includes(digest(s, "surname", w))) return;
    const full = i > 0 ? `${words[i - 1]} ${w}` : w;
    if (b.names.includes(digest(s, "name", full)) || !known(full)) refuse("name");
  });
}

/**
 * Erases a person from memory: kills and wipes every source that names them, removes what rested on those sources,
 * scans what is left, blocks their identifiers and returns a certificate with counts and no names.
 */
export function erase(s: MemoryState, ids: Identifiers, now: number): Certificate {
  const doomed = Object.entries(s.sources).filter(([, src]) => src.alive && found(src.text, ids)).map(([sid]) => sid);
  for (const sid of doomed) { s.sources[sid]!.alive = false; s.sources[sid]!.text = ""; }
  const byLineage = purge(s);
  let byScan = 0;
  let renamed = byLineage.renamed;
  for (const [key, note] of Object.entries(s.notes)) {
    const keep = note.lines.filter((l) => !found(l.text, ids));
    byScan += note.lines.length - keep.length;
    note.lines = keep;
    if (found(note.name.replaceAll("-", " "), ids)) {
      const name = `note-${sha(key, 8)}`;
      delete s.notes[key];
      note.name = name;
      note.nameLin = {};
      s.notes[name] = note;
      renamed += 1;
    }
  }
  for (const [key, note] of Object.entries(s.notes)) if (note.lines.length === 0) delete s.notes[key];
  for (const pool of Object.values(s.pools)) {
    pool.sids = pool.sids.filter((sid) => s.sources[sid]?.alive);
    for (const t of Object.keys(pool.sup)) { pool.sup[t] = pool.sup[t]!.filter((sid) => s.sources[sid]?.alive); if (!pool.sup[t]!.length) delete pool.sup[t]; }
  }
  for (const n of ids.names) {
    const parts = wordsOf(n);
    if (parts.length === 0) continue;
    s.blocked.names.push(digest(s, "name", parts.slice(-2).join(" ")));
    s.blocked.surnames.push(digest(s, "surname", parts[parts.length - 1]!));
  }
  for (const e of ids.emails) s.blocked.emails.push(digest(s, "email", e));
  for (const p of ids.phones) { const k = phoneKey(p); if (k) s.blocked.phones.push(digest(s, "phone", k)); }
  for (const k of ["names", "surnames", "emails", "phones"] as const) s.blocked[k] = [...new Set(s.blocked[k])].sort();
  const left = Object.values(s.notes).filter((n) => found(`${n.name.replaceAll("-", " ")}\n${n.lines.map((l) => l.text).join("\n")}`, ids)).length;
  const cert: Certificate = { id: `ER-${String(s.certificates.length + 1).padStart(4, "0")}`, at: now, sourcesDeleted: doomed.length, linesRemovedByLineage: byLineage.removed, linesRemovedByScan: byScan, notesRenamed: renamed, left, complete: left === 0 };
  s.certificates.push(cert);
  collect(s);
  return cert;
}

/**
 * A record was deleted in the system of record: every copy of its fields the gateway holds is killed and blanked, every
 * line left without a live source goes, and what an agent was shown of it is dropped. Lines whose words other records
 * still support stay. Returns how many field copies were wiped and how many lines went.
 */
export function forgetRecord(s: MemoryState, table: string, record: string): { sourcesWiped: number; linesRemoved: number } {
  const doomed = Object.entries(s.sources).filter(([, src]) => src.table === table && src.record === record).map(([sid]) => sid);
  if (doomed.length === 0) return { sourcesWiped: 0, linesRemoved: 0 };
  for (const sid of doomed) { s.sources[sid]!.alive = false; s.sources[sid]!.text = ""; }
  const { removed } = purge(s);
  // Lines that survive (other records hold their words) drop their links to the deleted record, so nothing at rest
  // names it any more and the wiped copies can be forgotten.
  const gone = new Set(doomed);
  const unlink = (lin: Lin) => {
    for (const t of Object.keys(lin)) { lin[t] = lin[t]!.filter((sid) => !gone.has(sid)); if (!lin[t]!.length) delete lin[t]; }
  };
  for (const note of Object.values(s.notes)) { unlink(note.nameLin); for (const l of note.lines) unlink(l.lin); }
  for (const pool of Object.values(s.pools)) {
    pool.sids = pool.sids.filter((sid) => !gone.has(sid));
    unlink(pool.sup);
  }
  collect(s);
  return { sourcesWiped: doomed.length, linesRemoved: removed };
}

/** Forgets sources nothing refers to any more, so the gateway does not keep copies of records it no longer needs. */
export function collect(s: MemoryState): void {
  const used = new Set<string>();
  for (const n of Object.values(s.notes)) {
    for (const sid of sidsOf(n.nameLin)) used.add(sid);
    for (const l of n.lines) for (const sid of sidsOf(l.lin)) used.add(sid);
  }
  for (const p of Object.values(s.pools)) {
    for (const sid of p.sids) used.add(sid);
    for (const sid of sidsOf(p.sup)) used.add(sid);
  }
  for (const sid of Object.keys(s.sources)) if (!used.has(sid)) delete s.sources[sid];
}

/**
 * Lines a reader can see, with their positions in the note. `live` says whether a source is live for this reader.
 * Lines the reader cannot see are not there for them at all.
 */
export function view(note: Note, live: (sid: string) => boolean): Array<{ index: number; text: string }> {
  return note.lines.flatMap((l, index) => (visible(l.lin, live) ? [{ index, text: l.text }] : []));
}

/**
 * Replaces the lines a reader can see with new text, keeping lines they cannot see in place: each hidden line stays
 * right after the visible line it followed. Unchanged lines keep their lineage; new ones get it from the pool.
 */
export function rewrite(s: MemoryState, note: Note, live: (sid: string) => boolean, pool: Pool | undefined, newVisible: string[]): void {
  const shown = view(note, live);
  const oldTexts = shown.map((x) => x.text);
  const match = lcs(oldTexts, newVisible);
  const out: Line[] = [];
  const hiddenAfter = new Map<number, Line[]>();
  let lastShown = -1;
  note.lines.forEach((l, i) => {
    if (visible(l.lin, live)) { lastShown = shown.findIndex((x) => x.index === i); return; }
    const list = hiddenAfter.get(lastShown) ?? [];
    list.push(l);
    hiddenAfter.set(lastShown, list);
  });
  out.push(...(hiddenAfter.get(-1) ?? []));
  newVisible.forEach((text, j) => {
    const i = match.get(j);
    out.push(i !== undefined ? note.lines[shown[i]!.index]! : { text, lin: lineage(s, pool, text) });
    if (i !== undefined) out.push(...(hiddenAfter.get(i) ?? []));
  });
  // Hidden lines whose visible anchor was removed go to the end, never dropped.
  const placed = new Set(out);
  for (const l of note.lines) if (!visible(l.lin, live) && !placed.has(l)) out.push(l);
  note.lines = out;
}

/** Longest common subsequence of two line lists: maps an index in b to its match in a. */
function lcs(a: string[], b: string[]): Map<number, number> {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out = new Map<number, number>();
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.set(j, i); i++; j++; } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++; else j++;
  }
  return out;
}
