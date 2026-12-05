import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type QuerySpec, type Row, ServiceNowError } from "../../src/servicenow/client.js";
import type { MockServiceNow } from "../../src/servicenow/mock/instance.js";

/** One request as the fake saw it, kept so tests can inspect everything that was sent. */
export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  authorization: string | undefined;
  body: string;
}

/** A scripted misbehaviour: answer something else, or wait first, for matching requests. */
export interface Fault {
  when: (r: RecordedRequest) => boolean;
  /** Waits this long before doing anything else. */
  delayMs?: number;
  /** Answers with this instead of the normal reply. */
  respond?: { status: number; headers?: Record<string, string>; body?: unknown };
  /** Closes the connection without answering. */
  destroy?: boolean;
  /** How many requests it applies to. Default 1. */
  times?: number;
}

export interface FakeOptions {
  /** Name of the table that lists who made which write. Default sys_audit. */
  historyTable?: string;
  /** Maps a bearer token this fake did not issue to a user name, or undefined when it is not valid. Stands in for ServiceNow validating a token from the identity provider. */
  resolveToken?: (token: string) => Promise<string | undefined> | string | undefined;
}

interface ParsedQuery {
  eq: Record<string, string>;
  like?: { fields: string[]; value: string };
  orderBySysId?: boolean;
}

/** Where the fake serves the write check endpoint. */
export const WRITE_CHECK_PATH = "/api/x_aag/write_check/v1/check";
const TABLE_PATH = /^\/api\/now\/table\/([a-z][a-z0-9_]*)(?:\/([0-9a-f]{32}))?$/;
const TERM = /^(OR)?([a-z][a-z0-9_.]*)(LIKE|=)([\s\S]*)$/;

/** Splits an encoded query on single carets, treating a doubled caret as a literal one. */
function splitTerms(q: string): string[] {
  const terms: string[] = [];
  let cur = "";
  for (let i = 0; i < q.length; i++) {
    const c = q[i]!;
    if (c === "^") {
      if (q[i + 1] === "^") { cur += "^"; i++; continue; }
      terms.push(cur);
      cur = "";
    } else cur += c;
  }
  terms.push(cur);
  return terms.filter((t) => t.length > 0);
}

/** Reads the encoded query forms the client produces: equality terms and one OR group of LIKE terms. Anything else is a 400. */
function parseQuery(q: string | undefined): ParsedQuery {
  const out: ParsedQuery = { eq: {} };
  if (!q) return out;
  let lastWasLike = false;
  for (const term of splitTerms(q)) {
    if (term === "ORDERBYsys_id") { out.orderBySysId = true; continue; }
    const m = TERM.exec(term);
    if (!m) throw new ServiceNowError(400, "Unsupported query term");
    const [, or, field, op, value] = m as unknown as [string, string | undefined, string, string, string];
    if (op === "=") {
      if (or || field in out.eq) throw new ServiceNowError(400, "Unsupported query term");
      out.eq[field] = value;
      lastWasLike = false;
    } else if (or) {
      if (!lastWasLike || !out.like || out.like.value !== value) throw new ServiceNowError(400, "Unsupported query term");
      out.like.fields.push(field);
    } else {
      if (out.like) throw new ServiceNowError(400, "Only one text search is supported");
      out.like = { fields: [field], value };
      lastWasLike = true;
    }
  }
  return out;
}

/** Reads a request body, refusing anything over one megabyte. */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1024 * 1024) throw new ServiceNowError(413, "Body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * A fake ServiceNow that speaks the Table API shape over node:http on an ephemeral port. It is backed by the
 * mock instance: a bearer token maps to the acting person, and every read and write goes through the mock's own
 * access rules. It also serves a read-only history table, listing each person's own writes with their position.
 */
export class FakeServiceNowHttp {
  readonly requests: RecordedRequest[] = [];
  private readonly tokens = new Map<string, string>();
  private readonly adminTokens = new Set<string>();
  private readonly adminStore = new Map<string, Row[]>();
  private readonly faults: Array<Fault & { left: number }> = [];
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly historyTable: string;
  private readonly resolveToken: FakeOptions["resolveToken"];
  private server!: Server;
  url = "";

  private constructor(private readonly mock: MockServiceNow, opts: FakeOptions) {
    this.historyTable = opts.historyTable ?? "sys_audit";
    this.resolveToken = opts.resolveToken;
  }

  /** Starts a fake on an ephemeral local port, backed by the given mock. */
  static async start(mock: MockServiceNow, opts: FakeOptions = {}): Promise<FakeServiceNowHttp> {
    const f = new FakeServiceNowHttp(mock, opts);
    f.server = createServer((req, res) => { void f.handle(req, res); });
    await new Promise<void>((resolve, reject) => { f.server.once("error", reject); f.server.listen(0, "127.0.0.1", resolve); });
    f.url = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
    return f;
  }

  /** Returns an opaque bearer token that this fake maps to the given user name. */
  issueToken(userName: string): string {
    const token = `snow_${randomBytes(24).toString("base64url")}`;
    this.tokens.set(token, userName);
    return token;
  }

  /** Returns a bearer token for an administrator, who reads and writes a separate, initially empty store of any table through the same Table API. */
  issueAdminToken(): string {
    const token = `snow_admin_${randomBytes(24).toString("base64url")}`;
    this.adminTokens.add(token);
    return token;
  }

  /** The rows an administrator has created in a table, for tests to inspect. */
  adminRows(table: string): Row[] {
    return (this.adminStore.get(table) ?? []).map((r) => ({ ...r }));
  }

  /** Changes a stored row directly, as a stand-in for someone editing the instance by hand. */
  adminTamper(table: string, key: string, value: string, fields: Record<string, string>): void {
    const row = (this.adminStore.get(table) ?? []).find((r) => r[key] === value);
    if (!row) throw new Error(`No ${table} row with ${key}=${value}`);
    Object.assign(row, fields);
  }

  /** Removes stored rows that match, as a stand-in for someone deleting them by hand. Returns how many went. */
  adminRemove(table: string, match: (row: Row) => boolean): number {
    const rows = this.adminStore.get(table) ?? [];
    const keep = rows.filter((r) => !match(r));
    this.adminStore.set(table, keep);
    return rows.length - keep.length;
  }

  /** Makes a token stop working. */
  revokeToken(token: string): void {
    this.tokens.delete(token);
    this.adminTokens.delete(token);
  }

  /** Adds a scripted misbehaviour for matching requests. */
  addFault(fault: Fault): void {
    this.faults.push({ ...fault, left: fault.times ?? 1 });
  }

  /** Stops the server and any pending delays. */
  async close(): Promise<void> {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    await new Promise<void>((resolve) => { this.server.close(() => resolve()); this.server.closeAllConnections(); });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.timers.delete(t); resolve(); }, ms);
      this.timers.add(t);
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://fake.invalid");
      const rec: RecordedRequest = {
        method: req.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams),
        authorization: req.headers.authorization, body: await readBody(req),
      };
      this.requests.push(rec);
      const fault = this.faults.find((f) => f.left > 0 && f.when(rec));
      if (fault) {
        fault.left--;
        if (fault.delayMs) await this.sleep(fault.delayMs);
        if (fault.destroy) { req.socket.destroy(); return; }
        if (fault.respond) return send(res, fault.respond.status, fault.respond.body ?? {}, fault.respond.headers);
      }
      const m = /^Bearer (\S+)$/.exec(rec.authorization ?? "");
      if (m && this.adminTokens.has(m[1]!)) return this.handleAdmin(res, rec);
      let user = m ? this.tokens.get(m[1]!) : undefined;
      if (!user && m && this.resolveToken) user = await this.resolveToken(m[1]!);
      if (!user) throw new ServiceNowError(401, "User Not Authenticated");
      const who = await this.mock.forSubject(user);
      if (rec.path === WRITE_CHECK_PATH) {
        // Stands in for the scripted REST endpoint in deploy/servicenow/write-check.md: answers, as the caller, whether
        // the update would be allowed, and writes nothing. A record the caller cannot see is a 404, as on a real instance.
        if (rec.method !== "POST") throw new ServiceNowError(405, "Method not allowed");
        const body = JSON.parse(rec.body || "{}") as { table?: unknown; sys_id?: unknown; fields?: unknown };
        if (typeof body.table !== "string" || typeof body.sys_id !== "string" || !body.fields || typeof body.fields !== "object") throw new ServiceNowError(400, "Bad request");
        try {
          await this.mock.checkWrite(who, body.table, body.sys_id, body.fields as Record<string, string>);
          return send(res, 200, { result: { allowed: true } });
        } catch (e) {
          if (e instanceof ServiceNowError && (e.status === 403 || e.status === 400)) return send(res, 200, { result: { allowed: false } });
          throw e;
        }
      }
      const route = TABLE_PATH.exec(rec.path);
      if (!route) throw new ServiceNowError(404, "Requested URI does not represent any resource");
      const [, table, sysId] = route as unknown as [string, string, string | undefined];

      if (table === this.historyTable) {
        if (rec.method !== "GET" || sysId) throw new ServiceNowError(405, "Method not allowed");
        return send(res, 200, { result: this.historyRows(user, rec.query) });
      }
      if (rec.method === "GET" && !sysId) {
        const q = parseQuery(rec.query.sysparm_query);
        const keyColumn = table === "sys_user" ? "user_name" : table === "sys_user_group" ? "name" : "number";
        const keys = Object.keys(q.eq);
        if (!q.like && keys.length === 1 && keys[0] === keyColumn && rec.query.sysparm_limit === "1" && !rec.query.sysparm_offset) {
          // A one-row lookup by the table's key is served as a single-record read, which is what it means.
          try {
            const row = await this.mock.get(who, table, q.eq[keyColumn]!);
            const wanted = rec.query.sysparm_fields?.split(",");
            return send(res, 200, { result: [wanted ? Object.fromEntries(wanted.filter((f) => row[f] !== undefined).map((f) => [f, row[f]])) : row] });
          } catch (e) {
            if (e instanceof ServiceNowError && e.status === 404) return send(res, 200, { result: [] });
            throw e;
          }
        }
        const spec: QuerySpec = { where: q.eq, limit: Number(rec.query.sysparm_limit ?? "100"), offset: Number(rec.query.sysparm_offset ?? "0") };
        if (q.like) spec.textContains = q.like.value;
        if (q.orderBySysId) spec.orderBySysId = true;
        if (rec.query.sysparm_fields) spec.fields = rec.query.sysparm_fields.split(",");
        return send(res, 200, { result: await this.mock.query(who, table, spec) });
      }
      if (rec.method === "GET" && sysId) return send(res, 200, { result: await this.mock.get(who, table, sysId) });
      if (rec.method === "POST" && !sysId) {
        const { fields, correlationId } = this.writeBody(rec.body);
        const w = await this.mock.create(who, table, fields, correlationId ? { correlationId } : {});
        return send(res, 201, { result: w.record });
      }
      if (rec.method === "PATCH" && sysId) {
        const { fields, correlationId } = this.writeBody(rec.body);
        const w = await this.mock.update(who, table, sysId, fields, correlationId ? { correlationId } : {});
        return send(res, 200, { result: w.record });
      }
      throw new ServiceNowError(405, "Method not allowed");
    } catch (e) {
      if (res.writableEnded) return;
      if (e instanceof ServiceNowError) return send(res, e.status, { error: { message: e.message, detail: "fake" }, status: "failure" });
      send(res, 500, { error: { message: e instanceof Error ? e.message : "error", detail: "fake" }, status: "failure" });
    }
  }

  /** Serves an administrator: plain create, read and update on any table, with unique keys, kept apart from the mock. */
  private handleAdmin(res: ServerResponse, rec: RecordedRequest): void {
    const route = TABLE_PATH.exec(rec.path);
    if (!route) throw new ServiceNowError(404, "Requested URI does not represent any resource");
    const [, table, sysId] = route as unknown as [string, string, string | undefined];
    const rows = this.adminStore.get(table) ?? [];
    this.adminStore.set(table, rows);
    const unique = ["sys_id", "number", "user_name", "name"];
    if (rec.method === "GET" && !sysId) {
      const q = parseQuery(rec.query.sysparm_query);
      let hits = rows.filter((r) => Object.entries(q.eq).every(([k, v]) => r[k] === v));
      if (q.orderBySysId) hits = [...hits].sort((a, b) => (a.sys_id ?? "").localeCompare(b.sys_id ?? ""));
      hits = hits.slice(Number(rec.query.sysparm_offset ?? "0"), Number(rec.query.sysparm_offset ?? "0") + Number(rec.query.sysparm_limit ?? "100"));
      const wanted = rec.query.sysparm_fields?.split(",");
      return send(res, 200, { result: hits.map((r) => (wanted ? Object.fromEntries(wanted.filter((f) => r[f] !== undefined).map((f) => [f, r[f]])) : { ...r })) });
    }
    if (rec.method === "GET" && sysId) {
      const row = rows.find((r) => r.sys_id === sysId);
      if (!row) throw new ServiceNowError(404, "No Record found");
      return send(res, 200, { result: { ...row } });
    }
    if (rec.method === "POST" && !sysId) {
      const { fields, correlationId } = this.writeBody(rec.body);
      if (correlationId !== undefined) fields.correlation_id = correlationId;
      const row: Row = { sys_id: randomBytes(16).toString("hex"), ...fields };
      for (const k of unique) if (row[k] !== undefined && rows.some((r) => r[k] === row[k])) throw new ServiceNowError(400, "Unique key violation");
      rows.push(row);
      return send(res, 201, { result: { ...row } });
    }
    if (rec.method === "PATCH" && sysId) {
      const row = rows.find((r) => r.sys_id === sysId);
      if (!row) throw new ServiceNowError(404, "No Record found");
      const { fields, correlationId } = this.writeBody(rec.body);
      if (correlationId !== undefined) fields.correlation_id = correlationId;
      Object.assign(row, fields);
      return send(res, 200, { result: { ...row } });
    }
    throw new ServiceNowError(405, "Method not allowed");
  }

  /** Reads a write body: string fields, with correlation_id lifted out the way the history table records it. */
  private writeBody(text: string): { fields: Record<string, string>; correlationId: string | undefined } {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new ServiceNowError(400, "Invalid JSON"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ServiceNowError(400, "Invalid body");
    const fields: Record<string, string> = {};
    let correlationId: string | undefined;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== "string") throw new ServiceNowError(400, "Values must be strings");
      if (k === "correlation_id") correlationId = v;
      else fields[k] = v;
    }
    return { fields, correlationId };
  }

  /** The acting person's own writes, as rows of the history table. */
  private historyRows(user: string, query: Record<string, string>): Row[] {
    const q = parseQuery(query.sysparm_query);
    const rows: Row[] = this.mock.history()
      .filter((e) => e.actor === user && e.correlationId !== null)
      .map((e) => ({ sys_id: String(e.seq), seq: String(e.seq), tablename: e.table, documentkey: e.sysId, number: e.number, fieldname: "correlation_id", newvalue: e.correlationId!, user: e.actor, sys_created_on: e.at }));
    const hits = rows.filter((r) => Object.entries(q.eq).every(([k, v]) => r[k] === v));
    return hits.slice(0, Number(query.sysparm_limit ?? "100"));
  }
}

/** Sends a JSON reply. */
function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}
