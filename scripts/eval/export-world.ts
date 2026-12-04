import { writeFileSync } from "node:fs";
import { fixturesFor, isMain, PERSONS } from "./common.js";

/** Builds the seeded world every run starts from, as plain data: people, groups, roles, incidents, articles and change requests. */
export function worldData(): Record<string, unknown> {
  const f = fixturesFor("A");
  return {
    note: "Invented data. Every eval run starts from exactly this state; the first incident created in a run is INC0010061.",
    test_people: PERSONS.map((p) => ({ id: p.id, user_name: p.user, name: p.name, role: p.role, groups: p.groups })),
    users: f.users, groups: f.groups, memberships: f.members, roles: f.roles,
    incidents: f.incidents, knowledge_articles: f.kb, change_requests: f.changes,
  };
}

/** The command line: export-world.ts <output file>. */
function main(): void {
  const out = process.argv[2];
  if (!out) {
    process.stderr.write("usage: export-world.ts <output json file>\n");
    process.exitCode = 2;
    return;
  }
  writeFileSync(out, `${JSON.stringify(worldData(), null, 2)}\n`);
  process.stdout.write(`${out}\n`);
}

if (isMain(import.meta.url)) main();
