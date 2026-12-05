import { type ActingIdentity, type Row, type ServiceNowClient, ServiceNowError } from "../servicenow/client.js";
import { MockServiceNow } from "../servicenow/mock/instance.js";
import { PEOPLE, sysIdFor } from "../servicenow/mock/fixtures.js";
import { listAll } from "./seed.js";
import { ADMIN_ROLES, REF_FIELDS, SERVICE_ROLE, SERVICE_USER, type SeedWorld } from "./world.js";

/** One thing to put right on the instance. */
export interface Fix {
  who: string;
  check: string;
  found: string;
  fix: string;
}

export interface CheckRun {
  client: ServiceNowClient;
  /** The administrator's credential, used only to read people, groups and roles. */
  admin: ActingIdentity;
  /** Each test person's own credential, by user name. */
  people: Record<string, ActingIdentity>;
  /** What the instance is supposed to look like. */
  world: SeedWorld;
  /** The gateway's integration account, which must not be an administrator. */
  gatewayUser: string;
  /** How many reads to compare per person and table, and how many reads that should be refused. Default 40. */
  sample?: number;
  log: (line: string) => void;
}

export interface CheckReport {
  ok: boolean;
  fixes: Fix[];
  /** How many reads were compared, for the summary. */
  reads: number;
}

const READ_TABLES = ["incident", "kb_knowledge", "change_request", "sys_user"] as const;
/** Articles and change requests are matched by sys_id: a real instance numbers them itself (see the seed). */
const KEY: Record<string, string> = { incident: "number", kb_knowledge: "sys_id", change_request: "sys_id", sys_user: "user_name" };
const COMPARE: Record<string, string[]> = {
  incident: ["number", "short_description", "category", "state", "priority", "assignment_group", "caller_id", "assigned_to", "close_code"],
  kb_knowledge: ["short_description", "text", "workflow_state"],
  change_request: ["short_description", "state", "requested_by"],
  sys_user: ["user_name", "name"],
};
const MAX_LISTED = 5;

/** Lists up to a few items and says how many more there are. */
function some(items: string[]): string {
  return items.length <= MAX_LISTED ? items.join(", ") : `${items.slice(0, MAX_LISTED).join(", ")} and ${items.length - MAX_LISTED} more`;
}

/** Picks about n evenly spaced items from a list, so the sample covers the whole of it. */
function spread<T>(items: T[], n: number): T[] {
  if (items.length <= n) return items;
  const step = items.length / n;
  return Array.from({ length: n }, (_, i) => items[Math.floor(i * step)]!);
}

/**
 * Checks a seeded instance against what the world says each person should see. As the administrator it reads people,
 * groups, roles and memberships. As each test person, with that person's own credential, it lists what they can see,
 * compares a sample of records field by field, tries a sample of records they must not see, and checks that
 * contractors get no contact fields. It also checks the gateway's integration account is not an administrator.
 * Anything wrong becomes a row in the list of fixes.
 */
export async function runCheck(run: CheckRun): Promise<CheckReport> {
  const { client, admin, world, log } = run;
  const sample = run.sample ?? 40;
  const fixes: Fix[] = [];
  let reads = 0;
  const add = (who: string, check: string, found: string, fix: string) => fixes.push({ who, check, found, fix });

  // The administrator's view of people, groups and roles. A failure here means the instance cannot be checked at all.
  const userRows = await listAll(client, admin, "sys_user", ["sys_id", "user_name"]);
  const groupRows = await listAll(client, admin, "sys_user_group", ["sys_id", "name"]);
  const roleRows = await listAll(client, admin, "sys_user_role", ["sys_id", "name"]);
  const userName = new Map(userRows.map((r) => [r.sys_id ?? "", r.user_name ?? ""]));
  const groupName = new Map(groupRows.map((r) => [r.sys_id ?? "", r.name ?? ""]));
  const roleName = new Map(roleRows.map((r) => [r.sys_id ?? "", r.name ?? ""]));
  const rolesOf = new Map<string, Set<string>>();
  for (const r of await listAll(client, admin, "sys_user_has_role", ["user", "role"])) {
    const u = userName.get(r.user ?? "");
    if (!u) continue;
    (rolesOf.get(u) ?? rolesOf.set(u, new Set()).get(u)!).add(roleName.get(r.role ?? "") ?? r.role ?? "");
  }
  const groupsOf = new Map<string, Set<string>>();
  for (const r of await listAll(client, admin, "sys_user_grmember", ["user", "group"])) {
    const u = userName.get(r.user ?? "");
    if (!u) continue;
    (groupsOf.get(u) ?? groupsOf.set(u, new Set()).get(u)!).add(groupName.get(r.group ?? "") ?? r.group ?? "");
  }
  const resolve = (table: string, field: string, value: string): string => {
    const kind = REF_FIELDS[table]?.[field];
    return kind === "user" ? (userName.get(value) ?? value) : kind === "group" ? (groupName.get(value) ?? value) : value;
  };
  const normalise = (table: string, row: Row): Row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, resolve(table, k, v)]));

  // Roles and groups: each test person has exactly the roles and groups the world gives them.
  const wantRoles = new Map<string, Set<string>>();
  for (const r of [...world.data.roles, ...world.extraRoleGrants]) (wantRoles.get(r.user_name) ?? wantRoles.set(r.user_name, new Set()).get(r.user_name)!).add(r.role);
  const wantGroups = new Map<string, Set<string>>();
  for (const m of world.data.members) (wantGroups.get(m.user_name) ?? wantGroups.set(m.user_name, new Set()).get(m.user_name)!).add(m.group);
  for (const person of Object.values(PEOPLE)) {
    if (![...userName.values()].includes(person)) { add(person, "person exists", "no such user", `Create the user ${person} (run the seed script).`); continue; }
    const have = rolesOf.get(person) ?? new Set<string>();
    const want = wantRoles.get(person) ?? new Set<string>();
    const missing = [...want].filter((x) => !have.has(x));
    const extra = [...have].filter((x) => !want.has(x));
    if (missing.length) add(person, "roles", `missing ${missing.join(", ")}`, `Grant ${missing.join(", ")} to ${person}.`);
    if (extra.length) add(person, "roles", `has extra ${extra.join(", ")}`, `Remove ${extra.join(", ")} from ${person}; the test world gives this person ${[...want].join(", ") || "no roles"}.`);
    const haveG = groupsOf.get(person) ?? new Set<string>();
    const wantG = wantGroups.get(person) ?? new Set<string>();
    const gMissing = [...wantG].filter((x) => !haveG.has(x));
    const gExtra = [...haveG].filter((x) => !wantG.has(x));
    if (gMissing.length) add(person, "groups", `missing ${gMissing.join(", ")}`, `Add ${person} to ${gMissing.join(", ")}.`);
    if (gExtra.length) add(person, "groups", `in extra ${gExtra.join(", ")}`, `Remove ${person} from ${gExtra.join(", ")}.`);
  }

  // The gateway's own account must exist, may call the Table API, and must not be an administrator.
  if (![...userName.values()].includes(run.gatewayUser)) {
    add(run.gatewayUser, "gateway account", "no such user", `Create the integration account ${run.gatewayUser} (run the seed script).`);
  } else {
    const have = rolesOf.get(run.gatewayUser) ?? new Set<string>();
    const adminHeld = ADMIN_ROLES.filter((r) => have.has(r));
    if (adminHeld.length) add(run.gatewayUser, "gateway account is not an admin", `holds ${adminHeld.join(", ")}`, `Remove ${adminHeld.join(" and ")} from ${run.gatewayUser}. The gateway acts as each person and must not carry administrator rights.`);
    if (!have.has(SERVICE_ROLE)) add(run.gatewayUser, "gateway account can use the API", `lacks ${SERVICE_ROLE}`, `Grant ${SERVICE_ROLE} to ${run.gatewayUser}.`);
    if (SERVICE_USER !== run.gatewayUser) log(`Note: checking ${run.gatewayUser} as the gateway account.`);
  }

  // What each person sees, compared with what the mock's own access rules say they should.
  const truth = new MockServiceNow(undefined, world.data);
  const inWorld = new Map<string, Set<string>>([
    ["incident", new Set(world.data.incidents.map((r) => r.number!))],
    ["kb_knowledge", new Set([...world.data.kb.map((r) => r.sys_id!), ...world.aclNotes.map((r) => sysIdFor("kb_knowledge", r.number!))])],
    ["change_request", new Set(world.data.changes.map((r) => r.sys_id!))],
    ["sys_user", new Set([...world.data.users, ...world.extraUsers].map((r) => r.user_name!))],
  ]);
  for (const person of Object.values(PEOPLE)) {
    const who = run.people[person];
    if (!who) { add(person, "credential", "no credential supplied", `Put ${person}'s token in the people token folder.`); continue; }
    log(`Checking what ${person} sees...`);
    for (const table of READ_TABLES) {
      const key = KEY[table]!;
      const want = new Map(truth.directView(person, table).map((r) => [r[key]!, r]));
      let actual: Row[];
      try {
        actual = (await listAll(client, who, table)).map((r) => normalise(table, r));
      } catch (e) {
        if (e instanceof ServiceNowError) { add(person, `${table}: list`, `refused with ${e.status}`, `Check ${person}'s credential and read access to ${table}.`); continue; }
        throw e;
      }
      reads++;
      // Only the test world's own records have an expected answer; anything else on the instance (such as demo data)
      // is left out of the comparison.
      const got = new Map(actual.filter((r) => inWorld.get(table)!.has(r[key]!)).map((r) => [r[key]!, r]));
      const hidden = [...want.keys()].filter((k) => !got.has(k));
      const leaked = [...got.keys()].filter((k) => !want.has(k));
      if (leaked.length) add(person, `${table}: sees too much`, `can see ${some(leaked)}`, `Tighten read access on ${table} for ${person}: these records should be hidden (see the ACL notes).`);
      if (hidden.length) add(person, `${table}: sees too little`, `cannot see ${some(hidden)}`, `Allow ${person} to read ${some(hidden)} in ${table}.`);

      // A sample of records they should see, compared field by field.
      for (const k of spread([...want.keys()].filter((x) => got.has(x)), sample)) {
        const expected = want.get(k)!;
        let real: Row;
        try { real = normalise(table, await client.get(who, table, k)); } catch (e) {
          if (e instanceof ServiceNowError) { add(person, `${table} ${k}: read`, `refused with ${e.status}`, `Allow ${person} to read ${k}.`); continue; }
          throw e;
        }
        reads++;
        const diffs = (COMPARE[table] ?? []).filter((f) => expected[f] !== undefined && real[f] !== expected[f]);
        if (diffs.length) add(person, `${table} ${k}: fields`, diffs.map((f) => `${f} is "${real[f] ?? ""}", expected "${expected[f]}"`).join("; "), `Correct ${diffs.join(", ")} on ${k}, or re-run the seed on a clean instance.`);
      }
      // A sample of records they must not see: the read has to be refused.
      if (table === "incident") {
        const all = world.data.incidents.map((r) => r.number!).filter((n) => !want.has(n));
        for (const k of spread(all, sample)) {
          try {
            await client.get(who, table, k);
            add(person, `${table} ${k}: must be hidden`, "the read succeeded", `Hide ${k} from ${person} (see the ACL notes for incident read).`);
          } catch (e) {
            if (!(e instanceof ServiceNowError)) throw e;
          }
          reads++;
        }
        if ((rolesOf.get(person) ?? new Set()).has("contractor") || wantRoles.get(person)?.has("contractor")) {
          const withContact = actual.filter((r) => r.caller_phone !== undefined || r.caller_email !== undefined).map((r) => r.number!);
          if (withContact.length) add(person, "incident: contact fields", `caller_phone or caller_email present on ${some(withContact)}`, `Hide caller_phone and caller_email from the contractor role.`);
        }
      }
    }
  }
  // The write check the gateway asks before it queues a change for approval must agree with the access rules.
  await checkWriteCheck(run, truth, sample, add);

  const report = { ok: fixes.length === 0, fixes, reads };
  log(report.ok ? `All checks passed (${reads} reads compared).` : `${fixes.length} thing(s) to fix (${reads} reads compared).`);
  return report;
}

/** The change the write check is tried with: resolving an incident, which always needs approval. */
const PROBE_CHANGE = { state: "6", close_code: "Solved (Permanently)", close_notes: "Instance check, nothing is written." };

/**
 * Asks the instance's write check, as each person, whether they could resolve a sample of the incidents they can see,
 * and compares the answer with the access rules. Skipped with a note when no write check is configured.
 */
async function checkWriteCheck(run: CheckRun, truth: MockServiceNow, sample: number, add: (who: string, check: string, found: string, fix: string) => void): Promise<void> {
  const { client, log } = run;
  if (!client.checkWrite) { log("Note: this client has no write check; changes will be queued for approval without asking ServiceNow first."); return; }
  for (const person of Object.values(PEOPLE)) {
    const who = run.people[person];
    if (!who) continue;
    const truthWho = await truth.forSubject(person);
    for (const number of spread(truth.directView(person, "incident").map((r) => r.number!), Math.min(sample, 10))) {
      let want: boolean;
      try { await truth.checkWrite(truthWho, "incident", number, PROBE_CHANGE); want = true; } catch { want = false; }
      let got: "allowed" | "unknown" | "refused";
      try { got = await client.checkWrite(who, "incident", number, PROBE_CHANGE); } catch (e) {
        if (!(e instanceof ServiceNowError)) throw e;
        got = "refused";
      }
      if (got === "unknown") { log("Note: SERVICENOW_WRITE_CHECK_PATH is not set; changes will be queued for approval without asking ServiceNow first."); return; }
      if (want && got === "refused") add(person, `write check ${number}`, "refused a change the person may make", `Check the write check endpoint and ${person}'s write access to ${number} (see deploy/servicenow/write-check.md).`);
      if (!want && got === "allowed") add(person, `write check ${number}`, "allowed a change the person may not make", `Tighten write access on incident for ${person}, or fix the write check endpoint (see deploy/servicenow/write-check.md).`);
    }
  }
}

/** Lays rows out as a plain text table, wrapping nothing: long cells are cut with an ellipsis. */
export function formatFixes(fixes: Fix[]): string {
  if (fixes.length === 0) return "No fixes needed.";
  const heads = ["Who", "Check", "Found", "Fix"];
  const cap = [18, 30, 52, 70];
  const cell = (s: string, w: number) => (s.length > w ? `${s.slice(0, w - 3)}...` : s);
  const rows = fixes.map((f) => [f.who, f.check, f.found, f.fix].map((c, i) => cell(c, cap[i]!)));
  const width = heads.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cols: string[]) => cols.map((c, i) => c.padEnd(width[i]!)).join("  ").trimEnd();
  return [line(heads), line(width.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}
