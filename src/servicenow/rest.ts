import { type Clock, systemClock } from "../clock.js";
import { scrub } from "../log.js";
import {
  type ActingIdentity,
  type QuerySpec,
  type Row,
  ServiceNowError,
  type ServiceNowClient,
  type WriteOptions,
  type WriteResult,
} from "./client.js";

/**
 * Where the correlation id lives in ServiceNow: the standard `correlation_id` field of the record being written.
 * The mock stores the id in the same field of the incident row and in its history entry, so the two agree.
 * The REST client sends it as part of every write body, and finds an earlier write by reading it back.
 */
export const CORRELATION_FIELD = "correlation_id";

/** The person's token is missing, expired or not accepted (HTTP 401). The response body is never echoed. */
export class ServiceNowUnauthorizedError extends ServiceNowError {
  constructor() {
    super(401, "ServiceNow did not accept the person's credential");
    this.name = "ServiceNowUnauthorizedError";
  }
}

/** The person may not do this in ServiceNow (HTTP 403). The response body is never echoed. */
export class ServiceNowForbiddenError extends ServiceNowError {
  constructor() {
    super(403, "ServiceNow does not allow the person to do this");
    this.name = "ServiceNowForbiddenError";
  }
}

/**
 * ServiceNow accepted an update but did not keep one or more of the values sent (a business rule replaced them).
 * The other fields in the same update may have been written.
 */
export class ServiceNowNotKeptError extends ServiceNowError {
  constructor(readonly fields: string[]) {
    super(422, `ServiceNow did not keep the value of ${fields.join(", ")}`);
  }
}

/**
 * Fields whose written value is not echoed back as sent: journal fields come back empty, and reference fields come
 * back as a sys_id when a name was sent. These are not compared after an update.
 */
const NOT_ECHOED = new Set(["work_notes", "comments", "assignment_group", "assigned_to", "caller_id", "opened_by", "requested_by", "author"]);

/** One row of ServiceNow's priority lookup (the dl_u_priority table): this impact and urgency give this priority. */
export interface PriorityRule { impact: string; urgency: string; priority: string }

/**
 * The priority lookup a new instance ships with, as read from a real one (release Brazil). Note that impact 3 with
 * urgency 3 gives 4, not 5: no impact and urgency give priority 5, so on such an instance it cannot be set.
 */
export const SHIPPED_PRIORITY_LOOKUP: readonly PriorityRule[] = [
  { impact: "1", urgency: "1", priority: "1" }, { impact: "1", urgency: "2", priority: "2" }, { impact: "1", urgency: "3", priority: "3" },
  { impact: "2", urgency: "1", priority: "2" }, { impact: "2", urgency: "2", priority: "3" }, { impact: "2", urgency: "3", priority: "4" },
  { impact: "3", urgency: "1", priority: "3" }, { impact: "3", urgency: "2", priority: "4" }, { impact: "3", urgency: "3", priority: "4" },
];

/**
 * The impact and urgency that give an incident this priority under the instance's priority lookup. The current impact
 * is kept when it can be, so a priority change reads as a change of urgency; otherwise the nearest impact that works is
 * used, and among equals the lower urgency. Null when no row gives that priority. Whatever the instance then keeps is
 * still checked after the write.
 */
export function impactUrgencyFor(priority: string, currentImpact?: string, lookup: readonly PriorityRule[] = SHIPPED_PRIORITY_LOOKUP): { impact: string; urgency: string } | null {
  const start = currentImpact && /^[1-3]$/.test(currentImpact) ? Number(currentImpact) : 2;
  const fits = lookup.filter((r) => r.priority === priority && /^[1-3]$/.test(r.impact) && /^[1-3]$/.test(r.urgency));
  fits.sort((a, b) => Math.abs(Number(a.impact) - start) - Math.abs(Number(b.impact) - start) || Number(a.impact) - Number(b.impact) || Number(a.urgency) - Number(b.urgency));
  const best = fits[0];
  return best ? { impact: best.impact, urgency: best.urgency } : null;
}

/** No such record, or the person may not see it (HTTP 404). The response body is never echoed. */
export class ServiceNowNotFoundError extends ServiceNowError {
  constructor() {
    super(404, "ServiceNow has no such record for the person");
    this.name = "ServiceNowNotFoundError";
  }
}

/** ServiceNow asked the caller to slow down (HTTP 429). Nothing was done; later calls for the person are refused until the wait is over. */
export class ServiceNowRateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`ServiceNow is rate limiting this person. Retry after ${retryAfterSeconds} seconds.`);
    this.name = "ServiceNowRateLimitedError";
  }
}

/** ServiceNow could not be reached, took too long, or failed on its side. For a write, the change may or may not have landed. */
export class ServiceNowUnavailableError extends Error {
  constructor(message: string, readonly writeMayHaveLanded: boolean) {
    super(message);
    this.name = "ServiceNowUnavailableError";
  }
}

export interface RestClientOptions {
  /** The instance, for example https://example.service-now.com. Must be https unless allowInsecureHttp is set. */
  baseUrl: string;
  /** Allows plain http. For a local fake in tests only. */
  allowInsecureHttp?: boolean;
  /** Per call limit for reads, in milliseconds. Default 10000. */
  timeoutMs?: number;
  /** Per call limit for writes, in milliseconds. Default 15000. */
  writeTimeoutMs?: number;
  /** Seconds to wait when a 429 carries no usable Retry-After. Default 5. */
  defaultRetryAfterSeconds?: number;
  /** The longest wait honoured from a Retry-After header, in seconds. Default 3600. */
  maxRetryAfterSeconds?: number;
  /** Replaces the global fetch. */
  fetch?: typeof fetch;
  clock?: Clock;
  /**
   * A table that records which person made which write, with the columns tablename, documentkey, number,
   * fieldname, newvalue, user and seq. When set, writes report their position (seq) and a lost write is found
   * through it. Left unset against a real instance, where no such global counter exists: positions are null.
   */
  historyTable?: string;
  /**
   * The path of a scripted REST endpoint on the instance that answers, as the calling person, whether an update would
   * be allowed, without writing (see deploy/servicenow/write-check.md). When set, the gateway asks it before it queues
   * a change for approval. Left unset, checkWrite answers "unknown" and the change is queued as before.
   */
  writeCheckPath?: string;
}

const SYS_ID = /^[0-9a-f]{32}$/;
const TABLE = /^[a-z][a-z0-9_]{0,79}$/;
const FIELD = /^[a-z][a-z0-9_.]{0,79}$/;
const WRITE_CHECK_PATH = /^\/api\/[a-z0-9_]{1,40}(\/[a-z0-9_]{1,40}){1,4}$/;
const MAX_RESPONSE_CHARS = 8 * 1024 * 1024;

/** Which column holds a table's human key besides sys_id. */
function keyColumn(table: string): string {
  return table === "sys_user" ? "user_name" : table === "sys_user_group" ? "name" : "number";
}

/** Which columns a free-text search covers, per table. */
function textColumns(table: string): string[] {
  if (table === "kb_knowledge") return ["short_description", "text"];
  if (table === "sys_user" || table === "sys_user_group") return ["name"];
  return ["short_description", "description"];
}

/** Escapes the caret, which separates terms in an encoded query, by doubling it. */
function esc(value: string): string {
  return value.replaceAll("^", "^^");
}

/** Turns whatever ServiceNow sent for one field into the string the gateway works with. */
function fieldText(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v && typeof v === "object" && typeof (v as { value?: unknown }).value === "string") return (v as { value: string }).value;
  return "";
}

/** Turns one result object into a row of strings. */
function toRow(raw: unknown): Row {
  const out: Row = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === "__proto__") continue;
    out[k] = fieldText(v);
  }
  return out;
}

/** Reads the person's bearer token off the identity, or throws 401 when there is none. */
function bearerOf(who: ActingIdentity): string {
  const t = (who as { bearerToken?: unknown }).bearerToken;
  if (typeof t !== "string" || t.length === 0) throw new ServiceNowUnauthorizedError();
  return t;
}

/** Reads a Retry-After header, either whole seconds or an HTTP date, into seconds. */
function parseRetryAfter(header: string | null, nowMs: number): number | undefined {
  if (!header) return undefined;
  const t = header.trim();
  if (/^\d+$/.test(t)) return Number(t);
  const at = Date.parse(t);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

/**
 * The real ServiceNow client, over the Table API (GET, POST and PATCH on /api/now/table/{table}).
 * Every call is made with the acting person's own bearer token, taken from the identity passed in, never
 * from the gateway's inbound token. Every call has a timeout, writes are never retried, a 429 is honoured by
 * refusing that person's calls until the wait is over, and error responses are mapped to typed errors without
 * echoing their bodies.
 */
export class RestServiceNowClient implements ServiceNowClient {
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private readonly clock: Clock;
  private lookupCache: { at: number; rules: readonly PriorityRule[] } | undefined;
  private readonly timeoutMs: number;
  private readonly writeTimeoutMs: number;
  private readonly defaultRetry: number;
  private readonly maxRetry: number;
  private readonly historyTable: string | undefined;
  private readonly writeCheckPath: string | undefined;
  /** When each person's calls may resume after a 429, in milliseconds since the epoch. */
  private readonly resumeAt = new Map<string, number>();

  /** Checks the instance address and keeps the options. */
  constructor(opts: RestClientOptions) {
    const u = new URL(opts.baseUrl);
    if (u.username || u.password) throw new Error("The ServiceNow address must not carry credentials.");
    if (u.protocol !== "https:" && !(u.protocol === "http:" && opts.allowInsecureHttp === true)) throw new Error("The ServiceNow address must be https.");
    this.base = `${u.protocol}//${u.host}`;
    this.doFetch = opts.fetch ?? fetch;
    this.clock = opts.clock ?? systemClock;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.writeTimeoutMs = opts.writeTimeoutMs ?? 15_000;
    this.defaultRetry = opts.defaultRetryAfterSeconds ?? 5;
    this.maxRetry = opts.maxRetryAfterSeconds ?? 3600;
    this.historyTable = opts.historyTable;
    if (this.historyTable !== undefined && !TABLE.test(this.historyTable)) throw new Error("The history table name is not valid.");
    this.writeCheckPath = opts.writeCheckPath;
    if (this.writeCheckPath !== undefined && !WRITE_CHECK_PATH.test(this.writeCheckPath)) throw new Error("The write check path is not valid.");
  }

  /** Lists records of a table as the person, with the query, limit, offset and fields of the spec. */
  async query(who: ActingIdentity, table: string, spec: QuerySpec): Promise<Row[]> {
    return this.list(who, table, this.encodeQuery(table, spec), spec.limit ?? 100, spec.offset, spec.fields);
  }

  /** Reads one record by sys_id, or by number (or user name, or group name) through a one-row query. */
  async get(who: ActingIdentity, table: string, idOrNumber: string): Promise<Row> {
    this.checkTable(table);
    if (SYS_ID.test(idOrNumber)) {
      const res = await this.call(who, "GET", `/api/now/table/${table}/${idOrNumber}`, this.baseParams(), undefined, false);
      return toRow((res as { result?: unknown } | undefined)?.result);
    }
    const rows = await this.list(who, table, `${keyColumn(table)}=${esc(this.checkValue(idOrNumber))}`, 1);
    const row = rows[0];
    if (!row) throw new ServiceNowNotFoundError();
    return row;
  }

  /** Creates a record as the person, sending the correlation id in the correlation_id field. */
  async create(who: ActingIdentity, table: string, fields: Record<string, string>, opts: WriteOptions = {}): Promise<WriteResult> {
    this.checkTable(table);
    const res = await this.call(who, "POST", `/api/now/table/${table}`, this.baseParams(), this.writeBody(fields, opts), true);
    const record = toRow((res as { result?: unknown } | undefined)?.result);
    return { record, historySeq: await this.historySeqOf(who, opts.correlationId) };
  }

  /** Updates a record as the person, looking up its sys_id first when given a number. */
  async update(who: ActingIdentity, table: string, idOrNumber: string, fields: Record<string, string>, opts: WriteOptions = {}): Promise<WriteResult> {
    this.checkTable(table);
    const sysId = SYS_ID.test(idOrNumber) ? idOrNumber : await this.sysIdOf(who, table, idOrNumber);
    const sent = await this.asSent(who, table, sysId, fields);
    const res = await this.call(who, "PATCH", `/api/now/table/${table}/${sysId}`, this.baseParams(), this.writeBody(sent, opts), true);
    const record = toRow((res as { result?: unknown } | undefined)?.result);
    const historySeq = await this.historySeqOf(who, opts.correlationId);
    // A real instance answers 200 even when a business rule quietly replaced a value. Incident priority is the common
    // case: ServiceNow works it out from impact and urgency and ignores a priority written directly. Reporting that
    // as done would be false, so a value the instance did not keep is an error naming the fields.
    const dropped = Object.entries(fields).filter(([k, v]) => !NOT_ECHOED.has(k) && record[k] !== undefined && record[k] !== v).map(([k]) => k);
    if (dropped.length) throw new ServiceNowNotKeptError(dropped);
    return { record, historySeq };
  }

  /** Finds this person's earlier write by correlation id, through the history table when set, else by reading the record's correlation_id. */
  async findWriteByCorrelation(who: ActingIdentity, correlationId: string): Promise<WriteResult | null> {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(correlationId)) return null;
    if (this.historyTable) {
      try {
        const rows = await this.list(who, this.historyTable, `fieldname=${CORRELATION_FIELD}^newvalue=${esc(correlationId)}^user=${esc(who.subject)}`, 1);
        const h = rows[0];
        if (h) {
          const record: Row = { sys_id: h.documentkey ?? "" };
          if (h.number) record.number = h.number;
          return { record, historySeq: h.seq !== undefined && /^\d+$/.test(h.seq) ? Number(h.seq) : null };
        }
        return null;
      } catch (e) {
        if (!(e instanceof ServiceNowError)) throw e;
      }
    }
    const rows = await this.list(who, "incident", `${CORRELATION_FIELD}=${esc(correlationId)}`, 1, undefined, ["sys_id", "number"]);
    const r = rows[0];
    return r ? { record: r, historySeq: null } : null;
  }

  /** Asks the instance's write check endpoint, as the person, whether this update would be allowed. Writes nothing. */
  async checkWrite(who: ActingIdentity, table: string, idOrNumber: string, fields: Record<string, string>): Promise<"allowed" | "unknown"> {
    if (!this.writeCheckPath) return "unknown";
    this.checkTable(table);
    for (const f of Object.keys(fields)) if (!FIELD.test(f)) throw new ServiceNowError(400, "Invalid field name");
    const sysId = SYS_ID.test(idOrNumber) ? idOrNumber : await this.sysIdOf(who, table, idOrNumber);
    const sent = await this.asSent(who, table, sysId, fields);
    const res = await this.call(who, "POST", this.writeCheckPath, new URLSearchParams(), JSON.stringify({ table, sys_id: sysId, fields: sent }), false);
    const allowed = (res as { result?: { allowed?: unknown } } | undefined)?.result?.allowed;
    if (allowed === true) return "allowed";
    if (allowed === false) throw new ServiceNowForbiddenError();
    throw new ServiceNowUnavailableError("ServiceNow sent a write check reply this client cannot read", false);
  }

  /**
   * The fields as they are sent to the instance. ServiceNow works an incident's priority out from its impact and
   * urgency and ignores a priority written directly, so a priority change is sent as the impact and urgency that give
   * it, read against the record's current values (see impactUrgencyFor). The value kept is still checked afterwards.
   */
  private async asSent(who: ActingIdentity, table: string, sysId: string, fields: Record<string, string>): Promise<Record<string, string>> {
    if (table !== "incident" || fields.priority === undefined || fields.impact !== undefined || fields.urgency !== undefined) return fields;
    const current = await this.get(who, table, sysId);
    const pair = impactUrgencyFor(fields.priority, current.impact, await this.priorityLookup(who));
    if (!pair) return fields;
    const { priority: _priority, ...rest } = fields;
    return { ...rest, impact: pair.impact, urgency: pair.urgency };
  }

  /**
   * The instance's priority lookup, read as the person and kept for an hour. A person who may not read it, or a lookup
   * that cannot be read, gets the shipped one; the check after the write catches an instance that differs.
   */
  private async priorityLookup(who: ActingIdentity): Promise<readonly PriorityRule[]> {
    const now = this.clock.now();
    if (this.lookupCache && now - this.lookupCache.at < 3_600_000) return this.lookupCache.rules;
    let rules: readonly PriorityRule[] = SHIPPED_PRIORITY_LOOKUP;
    try {
      const rows = await this.list(who, "dl_u_priority", "active=true", 50, undefined, ["impact", "urgency", "priority"]);
      const read = rows.flatMap((r) => (r.impact && r.urgency && r.priority ? [{ impact: r.impact, urgency: r.urgency, priority: r.priority }] : []));
      if (read.length) rules = read;
    } catch (e) {
      if (!(e instanceof ServiceNowError)) throw e;
    }
    this.lookupCache = { at: now, rules };
    return rules;
  }

  private checkTable(table: string): void {
    if (!TABLE.test(table)) throw new ServiceNowError(400, "Invalid table name");
  }

  private checkValue(v: string): string {
    if (v.length === 0 || v.length > 200 || /[\u0000-\u001f]/.test(v)) throw new ServiceNowError(400, "Invalid value");
    return v;
  }

  private baseParams(): URLSearchParams {
    const p = new URLSearchParams();
    p.set("sysparm_display_value", "false");
    p.set("sysparm_exclude_reference_link", "true");
    return p;
  }

  /** Builds the encoded query: equality terms, then one OR group of LIKE terms for a text search. */
  private encodeQuery(table: string, spec: QuerySpec): string {
    const parts: string[] = [];
    for (const [field, value] of Object.entries(spec.where ?? {})) {
      if (!FIELD.test(field)) throw new ServiceNowError(400, "Invalid field name");
      parts.push(`${field}=${esc(value)}`);
    }
    if (spec.textContains) {
      textColumns(table).forEach((f, i) => parts.push(`${i === 0 ? "" : "OR"}${f}LIKE${esc(spec.textContains!)}`));
    }
    if (spec.orderBySysId) parts.push("ORDERBYsys_id");
    return parts.join("^");
  }

  private async list(who: ActingIdentity, table: string, query: string, limit: number, offset?: number, fields?: string[]): Promise<Row[]> {
    this.checkTable(table);
    const p = this.baseParams();
    if (query) p.set("sysparm_query", query);
    p.set("sysparm_limit", String(limit));
    if (offset) p.set("sysparm_offset", String(offset));
    if (fields) {
      for (const f of fields) if (!FIELD.test(f)) throw new ServiceNowError(400, "Invalid field name");
      p.set("sysparm_fields", fields.join(","));
    }
    const res = await this.call(who, "GET", `/api/now/table/${table}`, p, undefined, false);
    const result = (res as { result?: unknown } | undefined)?.result;
    if (!Array.isArray(result)) throw new ServiceNowUnavailableError("ServiceNow sent a reply this client cannot read", false);
    return result.map(toRow);
  }

  private async sysIdOf(who: ActingIdentity, table: string, idOrNumber: string): Promise<string> {
    const rows = await this.list(who, table, `${keyColumn(table)}=${esc(this.checkValue(idOrNumber))}`, 1, undefined, ["sys_id"]);
    const id = rows[0]?.sys_id;
    if (!id || !SYS_ID.test(id)) throw new ServiceNowNotFoundError();
    return id;
  }

  private writeBody(fields: Record<string, string>, opts: WriteOptions): string {
    const body: Record<string, string> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (k === "__proto__") continue;
      body[k] = v;
    }
    if (opts.correlationId) body[CORRELATION_FIELD] = opts.correlationId;
    return JSON.stringify(body);
  }

  /** After a write has landed: reads its history position when a history table is set. Never fails the write. */
  private async historySeqOf(who: ActingIdentity, correlationId: string | undefined): Promise<number | null> {
    if (!this.historyTable || !correlationId) return null;
    try {
      const rows = await this.list(who, this.historyTable, `fieldname=${CORRELATION_FIELD}^newvalue=${esc(correlationId)}^user=${esc(who.subject)}`, 1);
      const seq = rows[0]?.seq;
      return seq !== undefined && /^\d+$/.test(seq) ? Number(seq) : null;
    } catch {
      return null;
    }
  }

  /** Makes one HTTP call with the person's token, a timeout and no retry, and maps the answer. */
  private async call(who: ActingIdentity, method: "GET" | "POST" | "PATCH", path: string, params: URLSearchParams, body: string | undefined, isWrite: boolean): Promise<unknown> {
    const token = bearerOf(who);
    const now = this.clock.now();
    const until = this.resumeAt.get(who.subject);
    if (until !== undefined) {
      if (until > now) throw new ServiceNowRateLimitedError(Math.max(1, Math.ceil((until - now) / 1000)));
      this.resumeAt.delete(who.subject);
    }
    const url = `${this.base}${path}?${params.toString()}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await this.doFetch(url, { method, headers, ...(body !== undefined ? { body } : {}), redirect: "error", signal: AbortSignal.timeout(isWrite ? this.writeTimeoutMs : this.timeoutMs) });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new ServiceNowUnavailableError(timedOut ? "ServiceNow did not answer in time" : "ServiceNow could not be reached", isWrite);
    }
    const status = res.status;
    if (status >= 200 && status < 300) {
      let text: string;
      try {
        text = await res.text();
      } catch {
        throw new ServiceNowUnavailableError("ServiceNow reply was cut off", isWrite);
      }
      if (text.length > MAX_RESPONSE_CHARS) throw new ServiceNowUnavailableError("ServiceNow reply was too large", isWrite);
      try {
        return text ? JSON.parse(text) : undefined;
      } catch {
        throw new ServiceNowUnavailableError("ServiceNow sent a reply that is not JSON", isWrite);
      }
    }
    if (status === 429) {
      await res.body?.cancel().catch(() => undefined);
      const asked = parseRetryAfter(res.headers.get("retry-after"), this.clock.now()) ?? this.defaultRetry;
      const seconds = Math.min(this.maxRetry, Math.max(1, asked));
      this.resumeAt.set(who.subject, this.clock.now() + seconds * 1000);
      throw new ServiceNowRateLimitedError(seconds);
    }
    if (status >= 500) {
      // Only ServiceNow's own error message goes to the log, scrubbed and cut short. The caller never sees it.
      let detail = "";
      try {
        const j = JSON.parse(await res.text()) as { error?: { message?: unknown } };
        if (typeof j.error?.message === "string") detail = `: ${scrub(j.error.message).slice(0, 160)}`;
      } catch { /* no usable message */ }
      throw new ServiceNowUnavailableError(`ServiceNow failed with status ${status}${detail}`, isWrite);
    }
    await res.body?.cancel().catch(() => undefined);
    if (status === 401) throw new ServiceNowUnauthorizedError();
    if (status === 403) throw new ServiceNowForbiddenError();
    if (status === 404) throw new ServiceNowNotFoundError();
    throw new ServiceNowError(status, "ServiceNow rejected the request");
  }
}
