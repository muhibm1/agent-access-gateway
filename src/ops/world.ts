import { buildFixtures, type FixtureData, sysIdFor } from "../servicenow/mock/fixtures.js";
import type { Row } from "../servicenow/client.js";

/** The gateway's own account in ServiceNow. It is a plain integration user and must never hold the admin role. */
export const SERVICE_USER = "svc.agent-gateway";
/** The one role the gateway's account needs: permission to call the Table API. */
export const SERVICE_ROLE = "snc_platform_rest_api_access";
/** Roles that make an account an administrator; the gateway's account must hold none of them. */
export const ADMIN_ROLES = ["admin", "security_admin"];

export interface WorldOptions {
  /** Seed for the generated incidents. Default 1. */
  seed?: number;
  /** How many incidents. Default 300. */
  incidents?: number;
}

/** Everything the seed script creates and the check script compares against. All names and data are invented. */
export interface SeedWorld {
  seed: number;
  incidents: number;
  /** The people, groups, roles, memberships, incidents, articles and change requests, in the shape the mock uses. */
  data: FixtureData;
  /** Users who are not part of the mock's fixtures: the gateway's integration account. */
  extraUsers: Row[];
  /** Every role name the world refers to, with a short description used if the role has to be created. */
  roles: Array<{ name: string; description: string }>;
  /** Role grants beyond the fixtures'. */
  extraRoleGrants: Array<{ user_name: string; role: string }>;
  /** Notes describing the access rules an administrator must configure by hand, stored as draft articles nobody in the test world can read. */
  aclNotes: Row[];
}

/** Builds the seed world. The same options always give the same world. */
export function buildSeedWorld(opts: WorldOptions = {}): SeedWorld {
  const seed = opts.seed ?? 1;
  const incidents = opts.incidents ?? 300;
  const data = buildFixtures({ incidents, seed });
  const roleNames = [...new Set([...data.roles.map((r) => r.role), SERVICE_ROLE])].sort();
  const describe: Record<string, string> = {
    itil: "IT support staff: may read incidents and work them within their own groups.",
    change_manager: "May read every change request.",
    contractor: "External staff: sees only their own groups' incidents, without contact details.",
    [SERVICE_ROLE]: "Allows the gateway's integration account to call the Table API.",
  };
  return {
    seed, incidents, data,
    extraUsers: [{ user_name: SERVICE_USER, name: "Agent Gateway Service", title: "Integration account", department: "IT Operations", email: "svc.agent-gateway@example.test", phone: "", active: "true" }],
    roles: roleNames.map((name) => ({ name, description: describe[name] ?? name })),
    extraRoleGrants: [{ user_name: SERVICE_USER, role: SERVICE_ROLE }],
    aclNotes: aclNotes(),
  };
}

/** The rules the mock enforces in code, written as notes for whoever configures access on a real instance. */
function aclNotes(): Row[] {
  const notes: Array<[string, string]> = [
    ["incident read", "IT staff (itil) read every incident except those in the hr or security categories, which only members of the assignment group read. Contractors read only incidents assigned to their own groups, and never see caller_phone or caller_email. Everyone else reads only incidents they opened or are the caller on."],
    ["incident write", "Creating or changing an incident needs the itil role and membership of the assignment group. Closed incidents cannot be changed. Writable fields: short_description, description, category, subcategory, priority, urgency, impact, state, assigned_to, assignment_group, close_code, close_notes, work_notes, correlation_id."],
    ["knowledge read", "Published public articles are readable by everyone. Published articles for IT staff only (such as KB0000007 and KB0000008) are readable by itil. Draft articles are readable only by their author."],
    ["change request read", "The change_manager role reads every change request. Everyone else reads only the change requests they requested."],
    ["people, groups and roles read", "IT staff read every user and group membership. Everyone else reads only their own user record, own memberships and own roles. Groups are readable by everyone."],
    ["gateway account", `The account ${SERVICE_USER} holds only ${SERVICE_ROLE}. It must not hold admin or security_admin, because the gateway acts as each person with that person's own credential and the integration account is never used to read or write incident data.`],
  ];
  return notes.map(([title, text], i) => ({ number: `KB${String(9000001 + i)}`, short_description: `ACL note: ${title}`, text, category: "process", workflow_state: "draft" }));
}

/** The sys_ids the references in instance rows point at. Defaults to the deterministic ids the seed script asks for. */
export interface IdMap {
  user: Map<string, string>;
  group: Map<string, string>;
  role: Map<string, string>;
}

/** Fields that hold a reference, and what they refer to, per table. */
export const REF_FIELDS: Record<string, Record<string, "user" | "group">> = {
  incident: { caller_id: "user", opened_by: "user", assigned_to: "user", assignment_group: "group" },
  kb_knowledge: { author: "user" },
  change_request: { requested_by: "user", assignment_group: "group" },
};

/** Fields the instance works out itself, or that only the mock has, which are never sent. */
const NOT_SENT: Record<string, string[]> = {
  incident: ["sys_created_on", "sys_updated_on", "sys_mod_count", "active", "caller_phone", "caller_email"],
  kb_knowledge: ["sys_created_on", "audience"],
  change_request: ["sys_created_on"],
};

/** Turns a mock-shaped row into the row to send: references become sys_ids, derived and mock-only fields are dropped, empty values are left out. */
export function instanceRow(table: string, row: Row, ids: IdMap, authorFallback?: string): Row {
  const refs = REF_FIELDS[table] ?? {};
  const drop = new Set(NOT_SENT[table] ?? []);
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (drop.has(k) || v === "") continue;
    const kind = refs[k];
    out[k] = kind ? (ids[kind].get(v) ?? sysIdFor(kind === "user" ? "sys_user" : "sys_user_group", v)) : v;
  }
  if (table === "kb_knowledge" && out.author === undefined && authorFallback) out.author = ids.user.get(authorFallback) ?? sysIdFor("sys_user", authorFallback);
  return out;
}
