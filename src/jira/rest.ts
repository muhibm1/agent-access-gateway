import { type Clock, systemClock } from "../clock.js";
import { type ActingIdentity, type QuerySpec, type Row, ServiceNowError, type ServiceNowClient, type WriteHint, type WriteOptions, type WriteResult } from "../servicenow/client.js";
import { ServiceNowRateLimitedError, ServiceNowUnavailableError } from "../servicenow/rest.js";

/**
 * Jira Cloud behind the same contract the gateway uses for ServiceNow, so the rulebook, approvals, limits and audit
 * apply to Jira unchanged. The gateway sees one table, `jira_issue`. Every call is made as the acting person, with
 * that person's own Jira credential, so Jira's own project permissions and issue security still apply.
 *
 * Writes carry their correlation id inside the same request that makes the change, so a lost reply can be checked
 * before any retry: a created issue gets the label `aag-<id>`, and an edit, comment or transition sets the issue
 * property `aag.write.<id>`. Jira applies the property with the change or not at all.
 */
export const JIRA_TABLE = "jira_issue";

/** The fields a row carries, read from Jira's issue fields. */
const READ_FIELDS = ["summary", "status", "priority", "assignee", "reporter", "project", "issuetype", "labels", "updated", "description"];

/** A person's Jira credential: the account email and an API token. The token is hidden from JSON and enumeration. */
export interface JiraCredential extends ActingIdentity {
  readonly email: string;
  readonly apiToken: string;
}

/** Builds a Jira credential whose token never appears in JSON, logs or string conversion. */
export function makeJiraCredential(subject: string, email: string, apiToken: string): JiraCredential {
  const cred = { subject, email } as { subject: string; email: string; apiToken?: string };
  Object.defineProperty(cred, "apiToken", { value: apiToken, enumerable: false, writable: false });
  Object.defineProperty(cred, "toJSON", { value: () => ({ subject, email }), enumerable: false });
  return Object.freeze(cred) as unknown as JiraCredential;
}

/** Jira did not accept the person's credential (HTTP 401). */
export class JiraUnauthorizedError extends ServiceNowError {
  constructor() { super(401, "Jira did not accept the person's credential"); this.name = "JiraUnauthorizedError"; }
}
/** Jira does not let the person do this (HTTP 403, or a permission check that said no). */
export class JiraForbiddenError extends ServiceNowError {
  constructor() { super(403, "Jira does not allow the person to do this"); this.name = "JiraForbiddenError"; }
}
/**
 * The issue's workflow has no step from its current status to the asked status (HTTP 409). This is the project's
 * workflow, not the person's permission: a status can exist in a project and still have no way into it.
 */
export class JiraNoTransitionError extends ServiceNowError {
  constructor() { super(409, "The issue's workflow has no step to that status"); this.name = "JiraNoTransitionError"; }
}
/** No such issue, or the person may not see it (HTTP 404). */
export class JiraNotFoundError extends ServiceNowError {
  constructor() { super(404, "Jira has no such issue for the person"); this.name = "JiraNotFoundError"; }
}

export interface JiraClientOptions {
  /** The site, for example https://example.atlassian.net. Must be https unless allowInsecureHttp is set. */
  baseUrl: string;
  allowInsecureHttp?: boolean;
  timeoutMs?: number;
  writeTimeoutMs?: number;
  fetch?: typeof fetch;
  clock?: Clock;
}

const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,19}-\d{1,9}$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,19}$/;
const CORRELATION = /^[A-Za-z0-9_.-]{1,128}$/;
const MAX_RESPONSE_CHARS = 8 * 1024 * 1024;
const PROPERTY_PREFIX = "aag.write.";

/** Quotes a value for JQL, escaping backslashes and double quotes. */
function jqlString(v: string): string {
  if (v.length === 0 || v.length > 200 || /[\u0000-\u001f]/.test(v)) throw new ServiceNowError(400, "Invalid value");
  return `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** Turns a plain string into the Atlassian Document Format Jira Cloud expects for rich text. */
export function adf(text: string): unknown {
  return { type: "doc", version: 1, content: text.split(/\n{2,}/).map((p) => ({ type: "paragraph", content: p ? [{ type: "text", text: p }] : [] })) };
}

/** Flattens Atlassian Document Format back to plain text. */
export function adfText(node: unknown): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  const n = node as { type?: unknown; text?: unknown; content?: unknown };
  if (typeof n.text === "string") return n.text;
  const kids = Array.isArray(n.content) ? n.content.map(adfText) : [];
  return kids.join(n.type === "doc" ? "\n\n" : "");
}

/** Reads a named field out of an object-valued Jira field ({name}, {displayName}, {key}). */
function named(v: unknown, prop: "name" | "displayName" | "key"): string {
  return v && typeof v === "object" && typeof (v as Record<string, unknown>)[prop] === "string" ? (v as Record<string, string>)[prop]! : "";
}

/** Turns one Jira issue into the flat row of strings the gateway works with. */
export function issueRow(raw: unknown): Row {
  const out: Row = {};
  if (!raw || typeof raw !== "object") return out;
  const r = raw as { id?: unknown; key?: unknown; fields?: Record<string, unknown> };
  const f = r.fields ?? {};
  if (typeof r.id === "string") out.sys_id = r.id;
  if (typeof r.key === "string") { out.number = r.key; out.key = r.key; }
  if (typeof f.summary === "string") out.summary = f.summary;
  if (f.status) { out.status = named(f.status, "name"); out.status_category = named((f.status as { statusCategory?: unknown }).statusCategory, "key"); }
  if (f.priority) out.priority = named(f.priority, "name");
  if ("assignee" in f) out.assignee = named(f.assignee, "displayName");
  if (f.reporter) out.reporter = named(f.reporter, "displayName");
  if (f.project) out.project = named(f.project, "key");
  if (f.issuetype) out.issuetype = named(f.issuetype, "name");
  if (Array.isArray(f.labels)) out.labels = f.labels.filter((l) => typeof l === "string" && !l.startsWith("aag-")).join(",");
  // Jira keeps no edit counter, so the last-updated time is the record's version: an approval is bound to it, and any
  // edit made after the request (a comment, a field change, a transition) moves it and voids the approval.
  if (typeof f.updated === "string") { out.updated = f.updated; out.sys_mod_count = f.updated; }
  if (f.description) out.description = adfText(f.description);
  return out;
}

/** Reads the basic auth pair off the identity, or throws 401 when there is none. */
function basicOf(who: ActingIdentity): string {
  const c = who as Partial<JiraCredential>;
  if (typeof c.email !== "string" || typeof c.apiToken !== "string" || !c.email || !c.apiToken) throw new JiraUnauthorizedError();
  return Buffer.from(`${c.email}:${c.apiToken}`).toString("base64");
}

/**
 * The Jira Cloud client (REST API v3). Reads use enhanced JQL search and issue reads; writes are one request each
 * (create, edit with comment, or transition), never retried, with the correlation id inside the same request.
 */
export class RestJiraClient implements ServiceNowClient {
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private readonly clock: Clock;
  private readonly timeoutMs: number;
  private readonly writeTimeoutMs: number;
  private readonly resumeAt = new Map<string, number>();

  /** Checks the site address and keeps the options. */
  constructor(opts: JiraClientOptions) {
    const u = new URL(opts.baseUrl);
    if (u.username || u.password) throw new Error("The Jira address must not carry credentials.");
    if (u.protocol !== "https:" && !(u.protocol === "http:" && opts.allowInsecureHttp === true)) throw new Error("The Jira address must be https.");
    this.base = `${u.protocol}//${u.host}`;
    this.doFetch = opts.fetch ?? fetch;
    this.clock = opts.clock ?? systemClock;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.writeTimeoutMs = opts.writeTimeoutMs ?? 15_000;
  }

  /** Searches issues as the person with JQL built from the spec. Supported filters: project, open, mine. */
  async query(who: ActingIdentity, table: string, spec: QuerySpec): Promise<Row[]> {
    this.checkTable(table);
    const terms: string[] = [];
    for (const [k, v] of Object.entries(spec.where ?? {})) {
      if (k === "project") { if (!PROJECT_KEY.test(v)) throw new ServiceNowError(400, "Invalid project key"); terms.push(`project = ${jqlString(v)}`); }
      else if (k === "active") terms.push(v === "true" ? "statusCategory != Done" : "statusCategory = Done");
      else if (k === "assignee" && v === "javascript:gs.getUserID()") terms.push("assignee = currentUser()");
      else if (k === "reporter" && v === "javascript:gs.getUserID()") terms.push("reporter = currentUser()");
      else if (k === "labels") terms.push(`labels = ${jqlString(v)}`);
      else throw new ServiceNowError(400, "Unsupported filter");
    }
    if (spec.textContains) terms.push(`text ~ ${jqlString(spec.textContains)}`);
    // Enhanced search refuses an unbounded query, so an empty filter is bounded by recent activity.
    const jql = `${terms.length ? terms.join(" AND ") : "updated >= -365d"} ORDER BY ${spec.orderBySysId ? "key ASC" : "updated DESC"}`;
    const max = Math.min(Math.max(spec.limit ?? 50, 1), 100);
    const res = await this.call(who, "POST", "/rest/api/3/search/jql", JSON.stringify({ jql, maxResults: max, fields: spec.fields?.length ? spec.fields.filter((f) => READ_FIELDS.includes(f)) : READ_FIELDS }), false);
    const issues = (res as { issues?: unknown } | undefined)?.issues;
    if (!Array.isArray(issues)) throw new ServiceNowUnavailableError("Jira sent a reply this client cannot read", false);
    return issues.map(issueRow);
  }

  /** Reads one issue by key or id; an issue the person may not see answers 404. */
  async get(who: ActingIdentity, table: string, idOrKey: string): Promise<Row> {
    this.checkTable(table);
    const res = await this.call(who, "GET", `/rest/api/3/issue/${this.issueRef(idOrKey)}?fields=${READ_FIELDS.join(",")}`, undefined, false);
    return issueRow(res);
  }

  /** Creates an issue as the person, labelled with the correlation id in the same request. */
  async create(who: ActingIdentity, table: string, fields: Record<string, string>, opts: WriteOptions = {}): Promise<WriteResult> {
    this.checkTable(table);
    const project = fields.project ?? "";
    if (!PROJECT_KEY.test(project)) throw new ServiceNowError(400, "Invalid project key");
    const f: Record<string, unknown> = { project: { key: project }, issuetype: { name: fields.issuetype ?? "Task" }, summary: fields.summary ?? "" };
    if (fields.description) f.description = adf(fields.description);
    if (fields.priority) f.priority = { name: fields.priority };
    const body: Record<string, unknown> = { fields: f };
    if (opts.correlationId) { this.checkCorrelation(opts.correlationId); f.labels = [`aag-${opts.correlationId}`]; }
    const res = await this.call(who, "POST", "/rest/api/3/issue", JSON.stringify(body), true);
    const r = res as { id?: unknown; key?: unknown } | undefined;
    if (typeof r?.id !== "string" || typeof r.key !== "string") throw new ServiceNowUnavailableError("Jira sent a create reply this client cannot read", true);
    return { record: { sys_id: r.id, number: r.key, key: r.key, summary: fields.summary ?? "" }, historySeq: null };
  }

  /**
   * Changes an issue as the person. `status` moves it through the workflow transition that leads to that status;
   * `comment` adds a comment; `summary` and `priority` are edited. One request either way, carrying the correlation
   * property, so the change and its marker land together.
   */
  async update(who: ActingIdentity, table: string, idOrKey: string, fields: Record<string, string>, opts: WriteOptions = {}): Promise<WriteResult> {
    this.checkTable(table);
    const ref = this.issueRef(idOrKey);
    const properties = opts.correlationId ? (this.checkCorrelation(opts.correlationId), [{ key: `${PROPERTY_PREFIX}${opts.correlationId}`, value: { at: new Date(this.clock.now()).toISOString() } }]) : [];
    const update: Record<string, unknown> = {};
    if (fields.comment) update.comment = [{ add: { body: adf(fields.comment) } }];
    const edit: Record<string, unknown> = {};
    if (fields.summary !== undefined) edit.summary = fields.summary;
    if (fields.priority !== undefined) edit.priority = { name: fields.priority };
    if (fields.status !== undefined) {
      const transition = await this.transitionTo(who, ref, fields.status);
      await this.call(who, "POST", `/rest/api/3/issue/${ref}/transitions`, JSON.stringify({ transition: { id: transition }, ...(Object.keys(update).length ? { update } : {}), ...(Object.keys(edit).length ? { fields: edit } : {}), properties }), true);
    } else {
      await this.call(who, "PUT", `/rest/api/3/issue/${ref}`, JSON.stringify({ ...(Object.keys(edit).length ? { fields: edit } : {}), ...(Object.keys(update).length ? { update } : {}), properties }), true);
    }
    const after = await this.get(who, table, ref);
    if (fields.status !== undefined && after.status !== fields.status) throw new ServiceNowError(422, "Jira did not move the issue to that status");
    return { record: after, historySeq: null };
  }

  /**
   * Finds an earlier write by correlation id. With the issue known, reads the marker property; otherwise looks for a
   * created issue carrying the marker label.
   */
  async findWriteByCorrelation(who: ActingIdentity, correlationId: string, hint?: WriteHint): Promise<WriteResult | null> {
    if (!CORRELATION.test(correlationId)) return null;
    if (hint?.recordId && (ISSUE_KEY.test(hint.recordId) || /^\d{1,18}$/.test(hint.recordId))) {
      try {
        await this.call(who, "GET", `/rest/api/3/issue/${hint.recordId}/properties/${PROPERTY_PREFIX}${correlationId}`, undefined, false);
        const row = await this.get(who, JIRA_TABLE, hint.recordId);
        return { record: row, historySeq: null };
      } catch (e) {
        if (!(e instanceof JiraNotFoundError)) throw e;
      }
    }
    const rows = await this.query(who, JIRA_TABLE, { where: { labels: `aag-${correlationId}` }, limit: 1 });
    return rows[0] ? { record: rows[0], historySeq: null } : null;
  }

  /** Asks Jira, as the person, whether this change would be allowed on this issue, without writing. */
  async checkWrite(who: ActingIdentity, table: string, idOrKey: string, fields: Record<string, string>): Promise<"allowed" | "unknown"> {
    this.checkTable(table);
    const ref = this.issueRef(idOrKey);
    const need = new Set<string>();
    if (fields.comment) need.add("ADD_COMMENTS");
    if (fields.summary !== undefined || fields.priority !== undefined) need.add("EDIT_ISSUES");
    if (fields.status !== undefined) need.add("TRANSITION_ISSUES");
    if (need.size === 0) return "unknown";
    const res = await this.call(who, "GET", `/rest/api/3/mypermissions?issueKey=${ref}&permissions=${[...need].join(",")}`, undefined, false);
    const perms = (res as { permissions?: Record<string, { havePermission?: unknown }> } | undefined)?.permissions ?? {};
    for (const p of need) if (perms[p]?.havePermission !== true) throw new JiraForbiddenError();
    if (fields.status !== undefined) {
      // Already there (an approved move asked about again): nothing to move, and the approval record answers the repeat.
      const now = await this.get(who, table, ref);
      if ((now.status ?? "").toLowerCase() !== fields.status.toLowerCase()) await this.transitionTo(who, ref, fields.status);
    }
    return "allowed";
  }

  /** Finds the id of the transition, available to the person now, that leads to the named status. */
  private async transitionTo(who: ActingIdentity, ref: string, status: string): Promise<string> {
    const res = await this.call(who, "GET", `/rest/api/3/issue/${ref}/transitions`, undefined, false);
    const list = (res as { transitions?: Array<{ id?: unknown; to?: { name?: unknown } }> } | undefined)?.transitions ?? [];
    const t = list.find((x) => typeof x.id === "string" && typeof x.to?.name === "string" && x.to.name.toLowerCase() === status.toLowerCase());
    if (t) return t.id as string;
    // An empty list means the person may not move this issue at all; otherwise the workflow has no path there.
    if (list.length === 0) throw new JiraForbiddenError();
    throw new JiraNoTransitionError();
  }

  private checkTable(table: string): void {
    if (table !== JIRA_TABLE) throw new ServiceNowError(400, "Invalid table name");
  }

  private checkCorrelation(id: string): void {
    if (!CORRELATION.test(id)) throw new ServiceNowError(400, "Invalid correlation id");
  }

  private issueRef(idOrKey: string): string {
    if (ISSUE_KEY.test(idOrKey) || /^\d{1,18}$/.test(idOrKey)) return idOrKey;
    throw new ServiceNowError(400, "Invalid issue key");
  }

  /** Makes one HTTP call as the person, with a timeout and no retry, and maps the answer without echoing bodies. */
  private async call(who: ActingIdentity, method: "GET" | "POST" | "PUT", path: string, body: string | undefined, isWrite: boolean): Promise<unknown> {
    const auth = basicOf(who);
    const now = this.clock.now();
    const until = this.resumeAt.get(who.subject);
    if (until !== undefined) {
      if (until > now) throw new ServiceNowRateLimitedError(Math.max(1, Math.ceil((until - now) / 1000)));
      this.resumeAt.delete(who.subject);
    }
    const headers: Record<string, string> = { Authorization: `Basic ${auth}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await this.doFetch(`${this.base}${path}`, { method, headers, ...(body !== undefined ? { body } : {}), redirect: "error", signal: AbortSignal.timeout(isWrite ? this.writeTimeoutMs : this.timeoutMs) });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new ServiceNowUnavailableError(timedOut ? "Jira did not answer in time" : "Jira could not be reached", isWrite);
    }
    const status = res.status;
    if (status >= 200 && status < 300) {
      const text = await res.text().catch(() => { throw new ServiceNowUnavailableError("Jira reply was cut off", isWrite); });
      if (text.length > MAX_RESPONSE_CHARS) throw new ServiceNowUnavailableError("Jira reply was too large", isWrite);
      try { return text ? JSON.parse(text) : undefined; } catch { throw new ServiceNowUnavailableError("Jira sent a reply that is not JSON", isWrite); }
    }
    await res.body?.cancel().catch(() => undefined);
    if (status === 429) {
      const ra = Number(res.headers.get("retry-after"));
      const seconds = Math.min(3600, Math.max(1, Number.isFinite(ra) && ra > 0 ? ra : 5));
      this.resumeAt.set(who.subject, this.clock.now() + seconds * 1000);
      throw new ServiceNowRateLimitedError(seconds);
    }
    if (status >= 500) throw new ServiceNowUnavailableError(`Jira failed with status ${status}`, isWrite);
    if (status === 401) throw new JiraUnauthorizedError();
    if (status === 403) throw new JiraForbiddenError();
    if (status === 404) throw new JiraNotFoundError();
    throw new ServiceNowError(status, "Jira rejected the request");
  }
}
