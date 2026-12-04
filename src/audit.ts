import { mkdirSync } from "node:fs";
import { appendFile, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import { type Clock, isoAt } from "./clock.js";
import { AuditKeyError, loadAuditKey } from "./auditkey.js";

export const GENESIS = "0".repeat(64);

export type AuditStage = "signin" | "decision" | "intent" | "result" | "approval";

/** One line of the audit log. Ids and field names only: never ticket text, never a token. */
export interface AuditRecord {
  v: 1;
  seq: number;
  time: string;
  stage: AuditStage;
  requestId: string;
  subject: string | null;
  agentApp: string | null;
  tool: string | null;
  action: string | null;
  table: string | null;
  recordId: string | null;
  verdict: "allow" | "ask" | "deny" | null;
  ruleId: string | null;
  rulebookVersion: string | null;
  approver: string | null;
  downstreamStatus: number | null;
  proposalId: string | null;
  writeSeq: number | null;
  /** The id sent downstream with a write, so the history row there can be matched to this record. */
  correlationId: string | null;
  /** A short code such as "limit.person"; restricted to a safe character set. */
  detail: string | null;
  /** HMAC-SHA256 of the previous whole line, so an edit or a deletion breaks every later link and the key is needed to re-link. */
  prev: string;
  /** HMAC-SHA256 of this record without this field, so even the last line cannot be edited without the key. */
  mac: string;
}

export type AuditInput = Partial<Omit<AuditRecord, "v" | "seq" | "time" | "prev" | "mac" | "stage" | "requestId">> & { stage: AuditStage; requestId: string };

/** The externally storable summary of a log: how many records it holds and the MAC of its last line. */
export interface AuditAnchor {
  records: number;
  head: string;
}

export interface AuditLogOptions {
  /** The HMAC key. If omitted it is read from configuration (see loadAuditKey); with no key the log refuses to start. */
  key?: Buffer;
  /** Called with the new anchor after every durable write, so a deployment can ship it to a system the log's writer cannot edit. */
  onAnchor?: (anchor: AuditAnchor) => void | Promise<void>;
  /** Called if onAnchor throws; the log carries on, because the record itself is already stored. */
  onAnchorError?: (e: unknown) => void;
  /**
   * Makes this log one of several writers to one sink (several processes). Each write then runs inside the lock and
   * first re-reads the head of the chain from the sink, so the chain continues correctly whoever wrote last.
   */
  writerLock?: AuditWriterLock;
  /**
   * A copy of every record for the customer's log system (a JSONL file or stdout). The sink stays the system of
   * record. Each new record is copied after it is stored, under the writer lock, and any records the copy missed
   * (an earlier copy that failed) are copied first when the copy can say how far it got. A failed copy does not fail
   * the record.
   */
  exportTo?: AuditSink;
  /** Called when copying a record to exportTo fails. */
  onExportError?: (e: unknown) => void;
}

/** A lock held across processes while one record is appended, such as a database advisory lock. */
export interface AuditWriterLock {
  /** Runs fn while holding the lock, and releases it afterwards whatever happens. */
  run<T>(fn: () => Promise<T>): Promise<T>;
}

/** Returns the lowercase hex HMAC-SHA256 of a string under a key. */
function mac(key: Buffer, text: string): string {
  return createHmac("sha256", key).update(text, "utf8").digest("hex");
}

/** Compares two hex strings without leaking where they differ. */
function sameHex(a: unknown, b: string): boolean {
  if (typeof a !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** Where audit lines are stored. */
export interface AuditSink {
  /** Appends one line (without newline) durably, or throws. */
  append(line: string): Promise<void>;
  /** Returns every line written so far. */
  readAll(): Promise<string[]>;
  /** Returns the last line written, if the sink can find it without reading everything. */
  readLast?(): Promise<string | undefined>;
  /** Returns the lines after a sequence number, in order, if the sink can. */
  readAfter?(seq: number): Promise<string[]>;
}

/** Keeps audit lines in memory, for tests. */
export class MemoryAuditSink implements AuditSink {
  readonly lines: string[] = [];

  /** Adds a line. */
  async append(line: string): Promise<void> {
    this.lines.push(line);
  }

  /** Returns a copy of the lines. */
  async readAll(): Promise<string[]> {
    return [...this.lines];
  }
}

/** Appends JSONL to a file and flushes it to disk before returning. */
export class FileAuditSink implements AuditSink {
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  /** Appends the line plus a newline and syncs the file. */
  async append(line: string): Promise<void> {
    await appendFile(this.path, `${line}\n`, "utf8");
    const fh = await open(this.path, "r");
    try { await fh.sync(); } finally { await fh.close(); }
  }

  /** Reads the last line from the end of the file (falling back to the whole file for a very long line); a missing file has none. */
  async readLast(): Promise<string | undefined> {
    let fh;
    try { fh = await open(this.path, "r"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    try {
      const size = (await fh.stat()).size;
      const len = Math.min(size, 256 * 1024);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      const lines = buf.toString("utf8").split("\n").filter((l) => l.length > 0);
      if (lines.length >= 2 || len === size) return lines[lines.length - 1];
    } finally {
      await fh.close();
    }
    const all = await this.readAll();
    return all[all.length - 1];
  }

  /** Reads the file's lines; a missing file is an empty log. */
  async readAll(): Promise<string[]> {
    try {
      return (await readFile(this.path, "utf8")).split("\n").filter((l) => l.length > 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  }
}

/** Writes each audit line to standard output, as a stream for a log collector. It cannot be read back. */
export class StdoutAuditSink implements AuditSink {
  constructor(private readonly out: NodeJS.WritableStream = process.stdout) {}

  /** Writes the line and a newline. */
  async append(line: string): Promise<void> {
    await new Promise<void>((resolve, reject) => this.out.write(`${line}\n`, (e) => (e ? reject(e) : resolve())));
  }

  /** A stream keeps nothing to read back. */
  async readAll(): Promise<string[]> {
    return [];
  }
}

/** Reduces a value to a short, id-like string so free text can never enter the log. */
function safe(value: string | null | undefined, max = 80): string | null {
  if (value === null || value === undefined) return null;
  return value.slice(0, max).replace(/[^A-Za-z0-9_.:@\/\-]/g, "?");
}

/**
 * The append-only, keyed hash-chained audit log. Each line carries the HMAC of the line before it and its own HMAC,
 * so nobody without the key can edit, re-link or extend it. Writes are one at a time, in order. A failed write
 * rejects and leaves the chain where it was, so the caller can refuse to act.
 */
export class AuditLog {
  private queue: Promise<unknown> = Promise.resolve();
  private state: { seq: number; prev: string } | undefined;
  private readonly key: Buffer;

  constructor(private readonly sink: AuditSink, private readonly clock: Clock, private readonly options: AuditLogOptions = {}) {
    this.key = options.key ?? loadAuditKey();
  }

  /** Writes one record and resolves with it, or rejects if it could not be stored. */
  record(input: AuditInput): Promise<AuditRecord> {
    const lock = this.options.writerLock;
    // With other writers, the head of the chain is re-read under the lock before every write.
    const run = this.queue.then(() => lock ? lock.run(() => { this.state = undefined; return this.write(input); }) : this.write(input));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Returns the current anchor (record count and head MAC) for storing outside the log. */
  anchor(): Promise<AuditAnchor> {
    const run = this.queue.then(async () => {
      if (this.options.writerLock) this.state = undefined;
      const s = await this.load();
      return { records: s.seq, head: s.prev };
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<{ seq: number; prev: string }> {
    if (!this.state) {
      const last = this.sink.readLast ? await this.sink.readLast() : (await this.sink.readAll()).at(-1);
      this.state = last === undefined ? { seq: 0, prev: GENESIS } : { seq: (JSON.parse(last) as AuditRecord).seq, prev: mac(this.key, last) };
    }
    return this.state;
  }

  /** Copies a stored record to the export stream, first filling in anything the stream missed. Never throws. */
  private async copyOut(seq: number, line: string): Promise<void> {
    const target = this.options.exportTo;
    if (!target) return;
    try {
      if (target.readLast && this.sink.readAfter) {
        const last = await target.readLast();
        const have = last === undefined ? 0 : (JSON.parse(last) as AuditRecord).seq;
        if (have >= seq) return;
        for (const l of await this.sink.readAfter(have)) {
          if ((JSON.parse(l) as AuditRecord).seq < seq) await target.append(l);
        }
      }
      await target.append(line);
    } catch (e) {
      this.options.onExportError?.(e);
    }
  }

  private async write(input: AuditInput): Promise<AuditRecord> {
    const state = await this.load();
    const body = {
      v: 1 as const,
      seq: state.seq + 1,
      time: isoAt(this.clock),
      stage: input.stage,
      requestId: safe(input.requestId, 64) ?? "none",
      subject: safe(input.subject),
      agentApp: safe(input.agentApp),
      tool: safe(input.tool, 64),
      action: safe(input.action, 64),
      table: safe(input.table, 64),
      recordId: safe(input.recordId, 64),
      verdict: input.verdict ?? null,
      ruleId: safe(input.ruleId, 80),
      rulebookVersion: safe(input.rulebookVersion, 40),
      approver: safe(input.approver),
      downstreamStatus: input.downstreamStatus ?? null,
      proposalId: safe(input.proposalId, 64),
      writeSeq: input.writeSeq ?? null,
      correlationId: safe(input.correlationId, 64),
      detail: safe(input.detail, 80),
      prev: state.prev,
    };
    const rec: AuditRecord = { ...body, mac: mac(this.key, JSON.stringify(body)) };
    const line = JSON.stringify(rec);
    await this.sink.append(line);
    this.state = { seq: rec.seq, prev: mac(this.key, line) };
    await this.copyOut(rec.seq, line);
    if (this.options.onAnchor) {
      try { await this.options.onAnchor({ records: rec.seq, head: this.state.prev }); } catch (e) { this.options.onAnchorError?.(e); }
    }
    return rec;
  }
}

export type ChainResult = { ok: true; records: number; head: string } | { ok: false; line: number; reason: string };

/**
 * Checks a chain of audit lines under the HMAC key: sequence, every link, then every record's own MAC. Reports the first
 * broken line. The key comes from the third argument or from configuration; without one, verification fails. An anchor
 * (record count and head MAC stored outside the log) also catches a cut at the end.
 */
export function verifyChain(lines: string[], expected?: { records?: number; head?: string }, key?: Buffer): ChainResult {
  let k: Buffer;
  try { k = key ?? loadAuditKey(); } catch (e) {
    if (e instanceof AuditKeyError) return { ok: false, line: 0, reason: "an audit key is required to verify the chain" };
    throw e;
  }
  let prev = GENESIS;
  let n = 0;
  const recs: AuditRecord[] = [];
  for (const line of lines) {
    n++;
    let rec: AuditRecord;
    try { rec = JSON.parse(line) as AuditRecord; } catch { return { ok: false, line: n, reason: "not valid JSON" }; }
    if (rec === null || typeof rec !== "object" || rec.v !== 1) return { ok: false, line: n, reason: "unknown record version" };
    if (rec.seq !== n) return { ok: false, line: n, reason: "sequence number out of order (a record was removed or inserted)" };
    if (!sameHex(rec.prev, prev)) return { ok: false, line: n, reason: "previous-MAC mismatch (an earlier record was changed or removed)" };
    prev = mac(k, line);
    recs.push(rec);
  }
  n = 0;
  for (const line of lines) {
    const rec = recs[n++]!;
    const { mac: recorded, ...body } = rec;
    if (JSON.stringify({ ...body, mac: recorded }) !== line) return { ok: false, line: n, reason: "record is not in the form the gateway writes" };
    if (!sameHex(recorded, mac(k, JSON.stringify(body)))) return { ok: false, line: n, reason: "record MAC mismatch (the record was changed, or written with another key)" };
  }
  if (expected?.records !== undefined && expected.records !== lines.length) return { ok: false, line: lines.length, reason: "record count differs from the expected count (the tail was cut)" };
  if (expected?.head !== undefined && !sameHex(expected.head, prev)) return { ok: false, line: lines.length, reason: "head MAC differs from the expected head" };
  return { ok: true, records: lines.length, head: prev };
}

/** Reads a sink and verifies its chain. */
export async function verifySink(sink: AuditSink, expected?: { records?: number; head?: string }, key?: Buffer): Promise<ChainResult> {
  return verifyChain(await sink.readAll(), expected, key);
}

/** Parses all lines of a sink into records. */
export async function readRecords(sink: AuditSink): Promise<AuditRecord[]> {
  return (await sink.readAll()).map((l) => JSON.parse(l) as AuditRecord);
}
