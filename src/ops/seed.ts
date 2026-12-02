import type { ActingIdentity, Row, ServiceNowClient } from "../servicenow/client.js";
import { sysIdFor } from "../servicenow/mock/fixtures.js";
import { type IdMap, instanceRow, type SeedWorld } from "./world.js";

/** What one table needed: how many rows the world wants, how many were already there, and how many were (or would be) created. */
export interface TableReport {
  table: string;
  wanted: number;
  existing: number;
  created: number;
}

export interface SeedReport {
  dryRun: boolean;
  tables: TableReport[];
}

export interface SeedRun {
  /** Any ServiceNow client; the seed only lists and creates. */
  client: ServiceNowClient;
  /** The administrator's credential. */
  admin: ActingIdentity;
  world: SeedWorld;
  /** Reads what exists and prints the plan, writing nothing. */
  dryRun: boolean;
  log: (line: string) => void;
}

const PAGE = 500;

/** Reads every row of a table, a page at a time, with only the named fields (or all of them when none are named). */
export async function listAll(client: ServiceNowClient, who: ActingIdentity, table: string, fields?: string[]): Promise<Row[]> {
  const out: Row[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await client.query(who, table, { limit: PAGE, offset, ...(fields ? { fields } : {}) });
    out.push(...page);
    if (page.length < PAGE) return out;
  }
}

/**
 * Creates the test world on an instance through the administrator's Table API, and does nothing for what is already
 * there, so running it again creates nothing new. Each row is looked up by its natural key (user name, group name,
 * role name, article or ticket number, or a user and group pair) before it is created. With dryRun it reads what exists
 * and prints what it would create, and writes nothing.
 */
export async function runSeed(run: SeedRun): Promise<SeedReport> {
  const { client, admin, world, dryRun, log } = run;
  const ids: IdMap = { user: new Map(), group: new Map(), role: new Map() };
  const tables: TableReport[] = [];
  log(`${dryRun ? "Plan (dry run, nothing will be written)" : "Seeding"}: seed ${world.seed}, ${world.incidents} incidents`);

  /** Makes sure each wanted row exists, keyed by one field, and records every row's sys_id under its key. */
  async function ensure(table: string, keyField: string, wanted: Row[], into?: Map<string, string>): Promise<void> {
    const present = new Map((await listAll(client, admin, table, ["sys_id", keyField])).map((r) => [r[keyField] ?? "", r.sys_id ?? ""]));
    let created = 0;
    let existing = 0;
    for (const row of wanted) {
      const key = row[keyField]!;
      const found = present.get(key);
      if (found) { existing++; into?.set(key, found); continue; }
      created++;
      if (dryRun) { into?.set(key, row.sys_id ?? ""); continue; }
      const made = await client.create(admin, table, row);
      into?.set(key, made.record.sys_id ?? row.sys_id ?? "");
    }
    tables.push({ table, wanted: wanted.length, existing, created });
    log(`${table}: ${wanted.length} wanted, ${existing} already there, ${created} ${dryRun ? "to create" : "created"}`);
  }

  /** Makes sure each wanted pair exists, such as a user in a group or a user holding a role. */
  async function ensurePairs(table: string, a: string, b: string, wanted: Array<[string, string]>): Promise<void> {
    const present = new Set((await listAll(client, admin, table, [a, b])).map((r) => `${r[a]}\u0000${r[b]}`));
    let created = 0;
    let existing = 0;
    for (const [x, y] of wanted) {
      if (present.has(`${x}\u0000${y}`)) { existing++; continue; }
      created++;
      if (!dryRun) await client.create(admin, table, { [a]: x, [b]: y });
    }
    tables.push({ table, wanted: wanted.length, existing, created });
    log(`${table}: ${wanted.length} wanted, ${existing} already there, ${created} ${dryRun ? "to create" : "created"}`);
  }

  const { data } = world;
  const users = [...data.users, ...world.extraUsers].map((u) => ({ ...u, sys_id: u.sys_id ?? sysIdFor("sys_user", u.user_name!) }));
  await ensure("sys_user_role", "name", world.roles.map((r) => ({ sys_id: sysIdFor("sys_user_role", r.name), ...r })), ids.role);
  await ensure("sys_user", "user_name", users, ids.user);
  await ensure("sys_user_group", "name", data.groups, ids.group);

  const userId = (n: string) => ids.user.get(n) ?? sysIdFor("sys_user", n);
  const groupId = (n: string) => ids.group.get(n) ?? sysIdFor("sys_user_group", n);
  const roleId = (n: string) => ids.role.get(n) ?? sysIdFor("sys_user_role", n);
  await ensurePairs("sys_user_grmember", "user", "group", data.members.map((m) => [userId(m.user_name), groupId(m.group)]));
  await ensurePairs("sys_user_has_role", "user", "role", [...data.roles, ...world.extraRoleGrants].map((r) => [userId(r.user_name), roleId(r.role)]));

  await ensure("kb_knowledge", "number", [
    ...data.kb.map((r) => instanceRow("kb_knowledge", r, ids)),
    ...world.aclNotes.map((r) => instanceRow("kb_knowledge", { sys_id: sysIdFor("kb_knowledge", r.number!), ...r }, ids, "svc.agent-gateway")),
  ]);
  await ensure("change_request", "number", data.changes.map((r) => instanceRow("change_request", r, ids)));
  await ensure("incident", "number", data.incidents.map((r) => instanceRow("incident", r, ids)));

  const total = tables.reduce((n, t) => n + t.created, 0);
  log(dryRun ? `Dry run finished: ${total} rows would be created.` : `Finished: ${total} rows created.`);
  return { dryRun, tables };
}
