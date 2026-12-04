// Operator tool for the audit trail, run inside the gateway image (it uses the gateway's own verifier).
//
// <source> is either an audit file (the exported copy, or the record itself when there is no database) or the
// word "db": the audit_log table in the database named by GATEWAY_DATABASE_URL, which is the system of record
// whenever a database is configured. The database login only needs to read that table.
//
//   node audit-trail.mjs verify <source> [records head]   checks the keyed chain; with an anchor, also checks nothing was cut off the end
//   node audit-trail.mjs find <source> <text>             prints the records whose request id, correlation id,
//                                                              record id, person or proposal id equals <text>, plus the
//                                                              other records of the same requests
//   node audit-trail.mjs summary <source>                      counts by stage, verdict and rule
//   node audit-trail.mjs verify-keys <source> <key file> [<key file> ...]
//                                                              checks a chain that spans audit key rotations: list
//                                                              the key files oldest first (the retired ones, then
//                                                              the current one); each record must be signed with
//                                                              the same key as the one before it or a later one,
//                                                              and every link must hold. Reports where each key
//                                                              starts. The key files are read, never printed.
//   node audit-trail.mjs try-change db                         tries to change and remove an audit row with this
//                                                              login, inside a transaction it always rolls back,
//                                                              and reports what the database said (expect refused)
//
// The key is read from the file named by GATEWAY_AUDIT_KEY_FILE, never from the command line.
import { existsSync, readFileSync } from "node:fs";
import { verifyChain } from "/app/dist/audit.js";
import { parseAuditKey } from "/app/dist/auditkey.js";

const [cmd, path, a, b] = process.argv.slice(2);

/** Opens one connection to the database named by GATEWAY_DATABASE_URL. */
async function connect() {
  const { default: pg } = await import("pg");
  const file = process.env.GATEWAY_DATABASE_PASSWORD_FILE;
  const password = file && existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
  // Pass the password as its own setting and not in the address (see the note on PGPASSFILE in the deploy kit).
  const client = new pg.Client({ ...pgParts(process.env.GATEWAY_DATABASE_URL), ...(password ? { password } : {}) });
  await client.connect();
  return client;
}

if (cmd === "try-change") {
  const client = await connect();
  const out = { login: (await client.query("SELECT current_user AS u")).rows[0].u };
  for (const [name, sql] of [["update", "UPDATE audit_log SET line = line WHERE seq = 1"], ["delete", "DELETE FROM audit_log WHERE seq = 1"], ["truncate", "TRUNCATE audit_log"]]) {
    await client.query("BEGIN");
    try { await client.query(sql); out[name] = "ALLOWED"; } catch (e) { out[name] = `refused (${e.code}: ${String(e.message).slice(0, 80)})`; }
    await client.query("ROLLBACK");
  }
  await client.end();
  console.log(JSON.stringify(out));
  process.exit(Object.values(out).includes("ALLOWED") ? 1 : 0);
}

/** Reads every record from the audit_log table, in chain order. */
async function readTable() {
  const client = await connect();
  try {
    return (await client.query("SELECT line FROM audit_log ORDER BY seq")).rows.map((r) => r.line);
  } finally {
    await client.end();
  }
}

/** Splits a postgres:// address into separate settings, so an explicit password is not overridden by the address. */
function pgParts(url) {
  const u = new URL(url);
  return { host: u.hostname, port: Number(u.port || 5432), user: decodeURIComponent(u.username), database: u.pathname.slice(1) };
}

// A gateway that has not yet served a request has no file: that is an empty, valid log.
const lines = path === "db" ? await readTable() : existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0) : [];
const records = lines.map((l) => JSON.parse(l));

if (cmd === "verify-keys") {
  const { createHmac } = await import("node:crypto");
  const keys = process.argv.slice(4).map((f) => parseAuditKey(readFileSync(f, "utf8").trim()));
  if (!keys.length) { console.error("name at least one key file"); process.exit(2); }
  const mac = (k, t) => createHmac("sha256", k).update(t, "utf8").digest("hex");
  let ki = 0;
  let prevLine;
  const starts = [{ key: 1, seq: 1 }];
  let fail;
  for (let i = 0; i < lines.length && !fail; i++) {
    const rec = JSON.parse(lines[i]);
    const { mac: recorded, ...body } = rec;
    if (rec.seq !== i + 1) { fail = { line: i + 1, reason: "sequence number out of order" }; break; }
    // The record's own MAC picks its key: the current key or a later one, never an earlier one.
    let k = ki;
    while (k < keys.length && mac(keys[k], JSON.stringify(body)) !== recorded) k++;
    if (k === keys.length) { fail = { line: i + 1, reason: "record MAC matches none of the keys from the current one on" }; break; }
    if (k !== ki) { ki = k; starts.push({ key: k + 1, seq: rec.seq }); }
    const expectedPrev = i === 0 ? "0".repeat(64) : mac(keys[ki], prevLine);
    if (rec.prev !== expectedPrev) { fail = { line: i + 1, reason: "previous-MAC mismatch (an earlier record was changed or removed)" }; break; }
    prevLine = lines[i];
  }
  const out = fail ? { ok: false, ...fail } : { ok: true, records: lines.length, key_starts: starts };
  console.log(JSON.stringify({ source: path === "db" ? "audit_log table" : path, ...out }));
  process.exit(fail ? 1 : 0);
}

if (cmd === "verify") {
  const keyFile = process.env.GATEWAY_AUDIT_KEY_FILE;
  if (!keyFile) { console.error("GATEWAY_AUDIT_KEY_FILE is required"); process.exit(2); }
  const key = parseAuditKey(readFileSync(keyFile, "utf8").trim());
  const anchor = a && b ? { records: Number(a), head: b } : undefined;
  const r = verifyChain(lines, anchor, key);
  console.log(JSON.stringify({ source: path === "db" ? "audit_log table" : path, anchor_checked: Boolean(anchor), ...r }));
  process.exit(r.ok ? 0 : 1);
} else if (cmd === "find") {
  const keys = ["requestId", "correlationId", "recordId", "subject", "proposalId", "approver"];
  const hits = records.filter((r) => keys.some((k) => r[k] === a));
  const requestIds = new Set(hits.map((r) => r.requestId));
  const proposalIds = new Set(hits.map((r) => r.proposalId).filter(Boolean));
  for (const r of records) {
    if (requestIds.has(r.requestId) || (r.proposalId && proposalIds.has(r.proposalId))) {
      const { prev, mac, v, ...rest } = r;
      console.log(JSON.stringify(Object.fromEntries(Object.entries(rest).filter(([, x]) => x !== null))));
    }
  }
} else if (cmd === "summary") {
  const count = (f) => records.reduce((m, r) => ({ ...m, [f(r)]: (m[f(r)] ?? 0) + 1 }), {});
  console.log(JSON.stringify({ records: records.length, first: records[0]?.time, last: records.at(-1)?.time, by_stage: count((r) => r.stage), by_verdict: count((r) => r.verdict), by_rule: count((r) => r.ruleId) }, null, 2));
} else {
  console.error("usage: verify|find|summary <audit.jsonl | db> ...");
  process.exit(2);
}
