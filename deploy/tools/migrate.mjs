// Applies the gateway's database migrations once, as the database owner, then exits. Run inside the gateway image:
//
//   node /app/tools/migrate.mjs
//
// Reads GATEWAY_DATABASE_URL (the owner's login, no password in it) and GATEWAY_DATABASE_PASSWORD_FILE. The
// gateway and the approval page then run as a separate login that is only a member of the aag_app role
// (made by the database's first start, see deploy/compose/gateway-db-init/), so they cannot change audit rows.
// Prints the migration versions applied now (an empty list when there was nothing to do).
import { existsSync, readFileSync } from "node:fs";
import { migrate, openDatabase } from "/app/dist/store/db.js";

const url = process.env.GATEWAY_DATABASE_URL;
if (!url) { console.error("GATEWAY_DATABASE_URL is required"); process.exit(2); }
const file = process.env.GATEWAY_DATABASE_PASSWORD_FILE;
const password = file && existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
const db = await openDatabase({ connectionString: url, ...(password ? { password } : {}), max: 1 });
try {
  const applied = await migrate(db);
  const all = (await db.pool.query("SELECT version, name FROM schema_migrations ORDER BY version")).rows;
  console.log(JSON.stringify({ applied_now: applied, recorded: all.map((r) => r.name) }));
} finally {
  await db.close();
}
