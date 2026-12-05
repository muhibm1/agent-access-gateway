import { type ActingIdentity, type Row, type ServiceNowClient, ServiceNowError } from "../servicenow/client.js";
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
  /** Rows the instance refused to create, as "table key". The rest of the world is still created. */
  refused: string[];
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

/**
 * Reads every row of a table, a page at a time, with only the named fields (or all of them when none are named).
 * Pages are sorted by sys_id so offsets are stable. A live instance drops rows the reader may not see after it has
 * cut the page, so a short page does not mean the end: only an empty page does.
 */
export async function listAll(client: ServiceNowClient, who: ActingIdentity, table: string, fields?: string[]): Promise<Row[]> {
  const out: Row[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await client.query(who, table, { limit: PAGE, offset, orderBySysId: true, ...(fields ? { fields } : {}) });
    out.push(...page);
    if (page.length === 0) return out;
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
  const refused: string[] = [];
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
      try {
        const made = await client.create(admin, table, row);
        into?.set(key, made.record.sys_id ?? row.sys_id ?? "");
      } catch (e) {
        // A real instance can refuse one row (a business rule, a data policy, a number already taken by demo data).
        // Say which, and carry on with the rest.
        if (!(e instanceof ServiceNowError && e.status === 403)) throw e;
        created--;
        refused.push(`${table} ${row.number ?? key}`);
        log(`${table}: the instance refused ${row.number ?? key}`);
      }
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

  // A real instance may number articles and change requests itself and will not let the number be changed afterwards,
  // so these two tables are matched by their fixed sys_id. The check matches them the same way.
  await ensure("kb_knowledge", "sys_id", [
    ...data.kb.map((r) => instanceRow("kb_knowledge", r, ids)),
    ...world.aclNotes.map((r) => instanceRow("kb_knowledge", { sys_id: sysIdFor("kb_knowledge", r.number!), ...r }, ids, "svc.agent-gateway")),
  ]);
  await ensure("change_request", "sys_id", data.changes.map((r) => instanceRow("change_request", r, ids)));
  await ensure("incident", "number", data.incidents.map((r) => instanceRow("incident", r, ids)));

  const total = tables.reduce((n, t) => n + t.created, 0);
  log(dryRun ? `Dry run finished: ${total} rows would be created.` : `Finished: ${total} rows created.`);
  if (refused.length) log(`The instance refused ${refused.length} row(s): ${refused.join(", ")}.`);
  return { dryRun, tables, refused };
}
