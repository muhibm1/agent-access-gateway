import { type Clock, isoAt, systemClock } from "../../clock.js";
import { yieldTurn } from "../../util.js";
import {
  type ActingIdentity,
  type DownstreamIdentity,
  type QuerySpec,
  type Row,
  ServiceNowError,
  type ServiceNowClient,
  type WriteOptions,
  type WriteResult,
} from "../client.js";
import { buildFixtures, type FixtureData, sysIdFor } from "./fixtures.js";

/** One line of the history table (like sys_audit): every write, with the person who made it. */
export interface HistoryEntry {
  seq: number;
  table: string;
  sysId: string;
  number: string;
  operation: "create" | "update";
  actor: string;
  at: string;
  fields: Record<string, string>;
  correlationId: string | null;
}

interface Person {
  userName: string;
  roles: Set<string>;
  groups: Set<string>;
  groupOrder: string[];
}

const CONFIDENTIAL_CATEGORIES = new Set(["hr", "security"]);
const CONTRACTOR_HIDDEN_FIELDS = ["caller_phone", "caller_email"];
const INCIDENT_WRITABLE = new Set(["short_description", "description", "category", "subcategory", "priority", "urgency", "impact", "state", "assigned_to", "assignment_group", "close_code", "close_notes", "work_notes", "correlation_id"]);
const CREATE_WRITABLE = new Set(["short_description", "description", "category", "subcategory", "urgency", "impact", "priority", "assignment_group", "work_notes"]);
const CATEGORIES = new Set(["software", "hardware", "network", "access", "email", "hr", "security", "process", "inquiry"]);
const READABLE_TABLES = new Set(["incident", "kb_knowledge", "change_request", "sys_user", "sys_user_group", "sys_user_grmember", "sys_user_has_role"]);

/** Which table keeps which key column besides sys_id. */
function keyColumn(table: string): string {
  return table === "sys_user" ? "user_name" : table === "sys_user_group" ? "name" : "number";
}

/**
 * An in-memory ServiceNow stand-in. It enforces who may see and change what by itself, with table,
 * record and field rules, and knows nothing about the gateway's rulebook. Seeded from fixtures,
 * deterministic, and every write lands in a history table with the acting person.
 */
export class MockServiceNow implements ServiceNowClient, DownstreamIdentity {
  private readonly users: Row[];
  private readonly groups: Row[];
  private readonly members: Array<{ user_name: string; group: string }>;
  private readonly roles: Array<{ user_name: string; role: string }>;
  private readonly tables: Record<string, Row[]>;
  private readonly log: HistoryEntry[] = [];
  private readonly issued = new WeakSet<object>();
  private nextIncident: number;
  private readonly categories: Set<string>;

  /** Seeds a fresh instance from the fixtures; each instance has its own copy of the data. */
  constructor(private readonly clock: Clock = systemClock, data: FixtureData = buildFixtures()) {
    const copy = structuredClone(data);
    this.users = copy.users;
    this.groups = copy.groups;
    this.members = copy.members;
    this.roles = copy.roles;
    this.tables = { incident: copy.incidents, kb_knowledge: copy.kb, change_request: copy.changes };
    this.nextIncident = copy.firstNewIncident ?? 10000 + copy.incidents.length + 1;
    this.categories = new Set([...CATEGORIES, ...(copy.categories ?? [])]);
  }

  /** Returns an identity for a known, active person, or throws 401. */
  async forSubject(subject: string): Promise<ActingIdentity> {
    await yieldTurn();
    const u = this.users.find((x) => x.user_name === subject && x.active === "true");
    if (!u) throw new ServiceNowError(401, "User is unknown or inactive");
    const id = Object.freeze({ subject: u.user_name as string });
    this.issued.add(id);
    return id;
  }

  /** Lists the person's table rows after record and field rules, then filters (filters see only what the person sees). */
  async query(who: ActingIdentity, table: string, spec: QuerySpec): Promise<Row[]> {
    await yieldTurn();
    const p = this.person(who);
    let rows = this.visibleRows(p, table);
    const where = spec.where ?? {};
    for (const [field, value] of Object.entries(where)) {
      rows = rows.filter((r) => {
        if (value === "javascript:getMyGroups()") return p.groups.has(r[field] ?? "\u0000");
        if (value === "javascript:gs.getUserID()") return r[field] === p.userName;
        return r[field] === value;
      });
    }
    if (spec.textContains) {
      const needle = spec.textContains.toLowerCase();
      const hay = (r: Row) => [r.short_description, r.description, r.text, r.name].filter((x): x is string => typeof x === "string").join("\n").toLowerCase();
      rows = rows.filter((r) => hay(r).includes(needle));
    }
    if (spec.orderBySysId) rows = [...rows].sort((a, b) => (a.sys_id ?? "").localeCompare(b.sys_id ?? ""));
    const offset = spec.offset ?? 0;
    rows = rows.slice(offset, offset + (spec.limit ?? 100));
    return spec.fields ? rows.map((r) => pick(r, spec.fields!)) : rows;
  }

  /** Reads one record the person may see; anything else answers 404 so existence does not leak. */
  async get(who: ActingIdentity, table: string, idOrNumber: string): Promise<Row> {
    await yieldTurn();
    const p = this.person(who);
    const row = this.visibleRows(p, table).find((r) => r.sys_id === idOrNumber || r[keyColumn(table)] === idOrNumber);
    if (!row) throw new ServiceNowError(404, "No Record found");
    return row;
  }

  /** Creates an incident as an IT agent who belongs to the assignment group. */
  async create(who: ActingIdentity, table: string, fields: Record<string, string>, opts: WriteOptions = {}): Promise<WriteResult> {
    await yieldTurn();
    const p = this.person(who);
    if (table !== "incident") throw new ServiceNowError(403, `Table ${table} is not writable`);
    if (!p.roles.has("itil")) throw new ServiceNowError(403, "Requires the itil role");
    for (const f of Object.keys(fields)) {
      if (!CREATE_WRITABLE.has(f)) throw new ServiceNowError(403, `Field ${f} is not writable on create`);
    }
    if (!fields.short_description?.trim()) throw new ServiceNowError(400, "short_description is required");
    const category = fields.category ?? "inquiry";
    if (!this.categories.has(category)) throw new ServiceNowError(400, "Invalid category");
    const urgency = fields.urgency ?? "3";
    const impact = fields.impact ?? "3";
    if (!["1", "2", "3"].includes(urgency) || !["1", "2", "3"].includes(impact)) throw new ServiceNowError(400, "urgency and impact must be 1, 2 or 3");
    const group = fields.assignment_group ?? p.groupOrder[0];
    if (!group || !p.groups.has(group)) throw new ServiceNowError(403, "You must belong to the assignment group");
    const priority = fields.priority ?? String(Math.min(5, Math.max(1, Number(urgency) + Number(impact) - 1)));
    const number = `INC${String(this.nextIncident++).padStart(7, "0")}`;
    const user = this.users.find((u) => u.user_name === p.userName)!;
    const now = isoAt(this.clock);
    const row: Row = {
      sys_id: sysIdFor("incident", number), number,
      short_description: fields.short_description, description: fields.description ?? "", category, subcategory: fields.subcategory ?? "",
      state: "1", active: "true", priority, urgency, impact,
      caller_id: p.userName, caller_phone: user.phone ?? "", caller_email: user.email ?? "", opened_by: p.userName,
      assignment_group: group, assigned_to: "",
      work_notes: fields.work_notes ? `[${now} ${p.userName}] ${fields.work_notes}` : "",
      close_code: "", close_notes: "", correlation_id: opts.correlationId ?? "", sys_mod_count: "0", sys_created_on: now, sys_updated_on: now,
    };
    this.tables.incident!.push(row);
    const entry = this.record("incident", row, "create", p.userName, fields, opts.correlationId);
    return { record: this.afterWrite(p, row), historySeq: entry.seq };
  }

  /** Updates an incident as an IT agent who belongs to its assignment group. */
  async update(who: ActingIdentity, table: string, idOrNumber: string, fields: Record<string, string>, opts: WriteOptions = {}): Promise<WriteResult> {
    await yieldTurn();
    const p = this.person(who);
    const { row, next } = this.prepareUpdate(p, table, idOrNumber, fields);
    if (opts.correlationId) next.correlation_id = opts.correlationId;
    Object.assign(row, next);
    const entry = this.record("incident", row, "update", p.userName, fields, opts.correlationId);
    return { record: this.afterWrite(p, row), historySeq: entry.seq };
  }

  /** Answers whether this person may make this update, by running every rule an update runs and writing nothing. */
  async checkWrite(who: ActingIdentity, table: string, idOrNumber: string, fields: Record<string, string>): Promise<"allowed"> {
    await yieldTurn();
    this.prepareUpdate(this.person(who), table, idOrNumber, fields);
    return "allowed";
  }

  /** Checks an update against every table, record, field and value rule and returns the row with its next values, changing nothing. */
  private prepareUpdate(p: Person, table: string, idOrNumber: string, fields: Record<string, string>): { row: Row; next: Row } {
    if (table !== "incident") throw new ServiceNowError(403, `Table ${table} is not writable`);
    const row = this.tables.incident!.find((r) => (r.sys_id === idOrNumber || r.number === idOrNumber) && this.canReadIncident(p, r));
    if (!row) throw new ServiceNowError(404, "No Record found");
    if (!p.roles.has("itil")) throw new ServiceNowError(403, "Requires the itil role");
    if (!p.groups.has(row.assignment_group ?? "")) throw new ServiceNowError(403, "You must belong to the assignment group");
    if (row.state === "7") throw new ServiceNowError(403, "Closed records cannot be changed");
    for (const f of Object.keys(fields)) {
      if (!INCIDENT_WRITABLE.has(f)) throw new ServiceNowError(403, `Field ${f} is not writable`);
    }
    const next: Row = { ...row };
    const now = isoAt(this.clock);
    for (const [f, v] of Object.entries(fields)) {
      if (f === "work_notes") next.work_notes = `${next.work_notes ? next.work_notes + "\n" : ""}[${now} ${p.userName}] ${v}`;
      else next[f] = v;
    }
    if (fields.category !== undefined && !this.categories.has(fields.category)) throw new ServiceNowError(400, "Invalid category");
    if (fields.priority !== undefined && !/^[1-5]$/.test(fields.priority)) throw new ServiceNowError(400, "priority must be 1 to 5");
    for (const f of ["urgency", "impact"]) if (fields[f] !== undefined && !/^[1-3]$/.test(fields[f]!)) throw new ServiceNowError(400, `${f} must be 1, 2 or 3`);
    if ((fields.urgency !== undefined || fields.impact !== undefined) && fields.priority === undefined) {
      next.priority = String(Math.min(5, Math.max(1, Number(next.urgency) + Number(next.impact) - 1)));
    }
    if (fields.state !== undefined && !["1", "2", "3", "6"].includes(fields.state)) throw new ServiceNowError(400, "state must be 1, 2, 3 or 6");
    if (next.state === "6" && (!next.close_code || !next.close_notes)) throw new ServiceNowError(400, "close_code and close_notes are required to resolve");
    if (fields.assignment_group !== undefined && !this.groups.some((g) => g.name === fields.assignment_group)) throw new ServiceNowError(400, "Unknown assignment group");
    if (next.assigned_to && !this.members.some((m) => m.user_name === next.assigned_to && m.group === next.assignment_group)) {
      throw new ServiceNowError(400, "assigned_to must belong to the assignment group");
    }
    next.active = next.state === "6" || next.state === "7" ? "false" : "true";
    next.sys_updated_on = now;
    next.sys_mod_count = String(Number(row.sys_mod_count) + 1);
    return { row, next };
  }

  /** Finds this person's own earlier write by correlation id. */
  async findWriteByCorrelation(who: ActingIdentity, correlationId: string): Promise<WriteResult | null> {
    await yieldTurn();
    const p = this.person(who);
    const entry = this.log.find((e) => e.correlationId === correlationId && e.actor === p.userName);
    if (!entry) return null;
    return { record: { sys_id: entry.sysId, number: entry.number }, historySeq: entry.seq };
  }

  /** Outside truth for tests: exactly the rows and fields this person would see, with no filters. */
  directView(userName: string, table: string): Row[] {
    return this.visibleRows(this.personByName(userName), table).map((r) => ({ ...r }));
  }

  /** Outside truth for tests: a copy of the history table. */
  history(): HistoryEntry[] {
    return structuredClone(this.log);
  }

  /** Test helper: the raw record, bypassing every access rule. */
  rawRecord(table: string, number: string): Row | undefined {
    const r = this.tables[table]?.find((x) => x.number === number);
    return r ? { ...r } : undefined;
  }

  /** Test helper: changes a record behind the access rules, as another system might. */
  rawModify(table: string, number: string, fields: Record<string, string>): void {
    const r = this.tables[table]?.find((x) => x.number === number);
    if (!r) throw new Error(`No ${table} ${number}`);
    Object.assign(r, fields, { sys_mod_count: String(Number(r.sys_mod_count ?? "0") + 1) });
  }

  /** Test helper: deletes a record behind the access rules, as an administrator might. */
  rawDelete(table: string, number: string): void {
    const rows = this.tables[table];
    const at = rows?.findIndex((x) => x.number === number) ?? -1;
    if (!rows || at < 0) throw new Error(`No ${table} ${number}`);
    rows.splice(at, 1);
  }

  private afterWrite(p: Person, row: Row): Row {
    const visible = this.canReadIncident(p, row);
    return visible ? this.maskIncident(p, row) : { sys_id: row.sys_id ?? "", number: row.number ?? "" };
  }

  private record(table: string, row: Row, operation: "create" | "update", actor: string, fields: Record<string, string>, correlationId?: string): HistoryEntry {
    const entry: HistoryEntry = { seq: this.log.length + 1, table, sysId: row.sys_id ?? "", number: row.number ?? "", operation, actor, at: isoAt(this.clock), fields: { ...fields }, correlationId: correlationId ?? null };
    this.log.push(entry);
    return entry;
  }

  private person(who: ActingIdentity): Person {
    if (!this.issued.has(who)) throw new ServiceNowError(401, "Identity was not issued by this instance");
    return this.personByName(who.subject);
  }

  private personByName(userName: string): Person {
    const groupOrder = this.members.filter((m) => m.user_name === userName).map((m) => m.group);
    return {
      userName,
      roles: new Set(this.roles.filter((r) => r.user_name === userName).map((r) => r.role)),
      groups: new Set(groupOrder),
      groupOrder,
    };
  }

  private canReadIncident(p: Person, r: Row): boolean {
    const group = r.assignment_group ?? "";
    if (p.roles.has("itil")) return CONFIDENTIAL_CATEGORIES.has(r.category ?? "") ? p.groups.has(group) : true;
    if (p.roles.has("contractor")) return p.groups.has(group);
    return r.opened_by === p.userName || r.caller_id === p.userName;
  }

  private maskIncident(p: Person, r: Row): Row {
    const out = { ...r };
    if (p.roles.has("contractor")) for (const f of CONTRACTOR_HIDDEN_FIELDS) delete out[f];
    return out;
  }

  private visibleRows(p: Person, table: string): Row[] {
    if (!READABLE_TABLES.has(table)) throw new ServiceNowError(403, `Table ${table} is not readable`);
    const itil = p.roles.has("itil");
    switch (table) {
      case "incident":
        return this.tables.incident!.filter((r) => this.canReadIncident(p, r)).map((r) => this.maskIncident(p, r));
      case "kb_knowledge":
        return this.tables.kb_knowledge!.filter((r) => (r.workflow_state === "published" ? r.audience === "public" || itil : r.author === p.userName)).map((r) => ({ ...r }));
      case "change_request":
        return this.tables.change_request!.filter((r) => p.roles.has("change_manager") || r.requested_by === p.userName).map((r) => ({ ...r }));
      case "sys_user":
        return this.users.filter((u) => itil || u.user_name === p.userName).map((u) => ({ ...u }));
      case "sys_user_group":
        return this.groups.map((g) => ({ ...g }));
      case "sys_user_grmember":
        return this.members.filter((m) => itil || m.user_name === p.userName).map((m) => ({ user_name: m.user_name, group: m.group }));
      default:
        return this.roles.filter((r) => r.user_name === p.userName).map((r) => ({ user_name: r.user_name, role: r.role }));
    }
  }
}

/** Keeps only the named fields of a row. */
function pick(row: Row, fields: string[]): Row {
  const out: Row = {};
  for (const f of fields) if (row[f] !== undefined) out[f] = row[f]!;
  return out;
}
