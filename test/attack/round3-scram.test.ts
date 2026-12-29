import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterEach, describe, expect, inject, it } from "vitest";
import { fakeChown } from "./fake-chown.js";

const REPO = join(import.meta.dirname, "..", "..");
const VERIFIER = /SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+/;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

/** A scratch folder removed after the test. */
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "aag-scram-"));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** Runs a query as the test server's superuser. */
async function asAdmin(sql: string): Promise<pg.QueryResult> {
  const c = new pg.Client({ connectionString: inject("pgAdminUrl") });
  await c.connect();
  try { return await c.query(sql); } finally { await c.end(); }
}

/**
 * Makes a login role that must authenticate with SCRAM (the test server's pg_hba.conf asks a password of every
 * role named aag_pw_*), with its password set from a verifier only.
 */
async function roleWithVerifier(verifier: string): Promise<string> {
  expect(verifier).toMatch(new RegExp(`^${VERIFIER.source}$`));
  const name = `aag_pw_${randomBytes(5).toString("hex")}`;
  await asAdmin(`CREATE ROLE ${name} LOGIN PASSWORD '${verifier}'`);
  cleanup.push(async () => { await asAdmin(`DROP ROLE IF EXISTS ${name}`); });
  // Postgres stored the verifier as given: it did not take it for a password and hash it again.
  expect((await asAdmin(`SELECT rolpassword FROM pg_authid WHERE rolname = '${name}'`)).rows[0].rolpassword).toBe(verifier);
  return name;
}

/** Says whether a role can log in to the test server with a password. */
async function canLogIn(role: string, password: string): Promise<boolean> {
  const u = new URL(inject("pgAdminUrl"));
  // Settings, not an address: node-postgres lets an address's empty password win over the one given here.
  const c = new pg.Client({ host: u.searchParams.get("host") ?? u.hostname, port: Number(u.searchParams.get("port") ?? (u.port || 5432)), database: "postgres", user: role, password });
  try { await c.connect(); await c.query("SELECT 1"); return true; } catch { return false; } finally { await c.end().catch(() => undefined); }
}

/** Writes an executable fake command that logs its arguments and, when asked, keeps its standard input. */
function fake(bin: string, name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\nprintf '%s\\n' "ARGV $*" >> "$FAKE_LOG"\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

/** Runs a script with the fakes first on the PATH. */
function run(script: string, args: string[], bin: string, log: string, env: Record<string, string> = {}): { status: number | null; out: string } {
  fakeChown(bin);
  const r = spawnSync("bash", [script, ...args], { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_LOG: log, ...env }, encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("attack round 3: a database password never reaches Postgres in clear", () => {
  it("the verifier tool makes a verifier Postgres stores as is, and that admits the password and nothing else", async () => {
    const password = randomBytes(24).toString("hex");
    const r = spawnSync("node", [join(REPO, "deploy", "tools", "scram-verifier.mjs")], { input: `${password}\n`, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain(password);
    const role = await roleWithVerifier(r.stdout.trim());
    expect(await canLogIn(role, password)).toBe(true);
    expect(await canLogIn(role, `${password}x`)).toBe(false);
    expect(await canLogIn(role, `${password}\n`)).toBe(false);
  });

  it("the verifier tool refuses an empty password and one it cannot hash as Postgres would", () => {
    const tool = join(REPO, "deploy", "tools", "scram-verifier.mjs");
    expect(spawnSync("node", [tool], { input: "\n", encoding: "utf8" }).status).toBe(2);
    expect(spawnSync("node", [tool], { input: "pässwort\n", encoding: "utf8" }).status).toBe(2);
  });

  it("the database's first start creates aag_gateway from a verifier, not from the password", async () => {
    const d = scratch();
    const bin = join(d, "bin");
    mkdirSync(bin);
    const log = join(d, "calls.log");
    fake(bin, "psql", `cat >> "$FAKE_LOG.sql"`);
    const password = randomBytes(24).toString("hex");
    const file = join(d, "gateway-db-app-password");
    writeFileSync(file, `${password}\n`, { mode: 0o400 });
    const r = run(join(REPO, "deploy", "compose", "gateway-db-init", "10-app-login.sh"), [], bin, log, { POSTGRES_USER: "aag", POSTGRES_DB: "aag", AAG_APP_PASSWORD_FILE: file });
    expect(r.status, r.out).toBe(0);
    const sql = readFileSync(`${log}.sql`, "utf8");
    expect(`${readFileSync(log, "utf8")}${sql}${r.out}`).not.toContain(password);
    expect(sql).toMatch(/CREATE ROLE aag_app NOLOGIN/);
    const m = new RegExp(`CREATE ROLE aag_gateway LOGIN PASSWORD '(${VERIFIER.source})' IN ROLE aag_app;`).exec(sql);
    expect(m, sql).not.toBeNull();
    expect(await canLogIn(await roleWithVerifier(m![1]!), password)).toBe(true);
  });

  it("rotating the Compose stack's database password sends Postgres a verifier only", async () => {
    const d = scratch();
    const compose = join(d, "compose");
    mkdirSync(join(compose, ".local", "secrets"), { recursive: true });
    mkdirSync(join(d, "tools"));
    for (const f of ["rotate-secret.sh", "docker-compose.yml"]) copyFileSync(join(REPO, "deploy", "compose", f), join(compose, f));
    copyFileSync(join(REPO, "deploy", "tools", "scram-verifier.mjs"), join(d, "tools", "scram-verifier.mjs"));
    const bin = join(d, "bin");
    mkdirSync(bin);
    const log = join(d, "calls.log");
    fake(bin, "docker", `cat >> "$FAKE_LOG.sql"`);
    const r = run(join(compose, "rotate-secret.sh"), ["gateway-db-app-password"], bin, log);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("changed the aag_gateway password in Postgres");
    const password = readFileSync(join(compose, ".local", "secrets", "gateway-db-app-password"), "utf8").trim();
    expect(password).toMatch(/^[0-9a-f]{48}$/);
    const sql = readFileSync(`${log}.sql`, "utf8");
    expect(`${readFileSync(log, "utf8")}${sql}${r.out}`).not.toContain(password);
    const m = new RegExp(`ALTER ROLE aag_gateway PASSWORD '(${VERIFIER.source})';`).exec(sql);
    expect(m, sql).not.toBeNull();
    expect(await canLogIn(await roleWithVerifier(m![1]!), password)).toBe(true);
  });

  it("setting the kind cluster's database password sends Postgres a verifier only", async () => {
    const d = scratch();
    const secrets = join(d, "deploy", "compose", ".local", "secrets");
    mkdirSync(secrets, { recursive: true });
    mkdirSync(join(d, "deploy", "kind"), { recursive: true });
    mkdirSync(join(d, "deploy", "tools"), { recursive: true });
    copyFileSync(join(REPO, "deploy", "kind", "set-db-app-password.sh"), join(d, "deploy", "kind", "set-db-app-password.sh"));
    copyFileSync(join(REPO, "deploy", "tools", "scram-verifier.mjs"), join(d, "deploy", "tools", "scram-verifier.mjs"));
    const password = randomBytes(24).toString("hex");
    for (const f of ["gateway-db-app-password", "gateway-db-app-password.server"]) writeFileSync(join(secrets, f), `${password}\n`, { mode: 0o400 });
    for (const f of ["gateway-db-owner-password.server", "audit.key", "gateway-client-secret", "approver-client-secret"]) writeFileSync(join(secrets, f), "other\n", { mode: 0o400 });
    const bin = join(d, "bin");
    mkdirSync(bin);
    const log = join(d, "calls.log");
    fake(bin, "kubectl", `case "$*" in *psql*) cat >> "$FAKE_LOG.sql" ;; *--dry-run=client*) echo "kind: Secret" ;; *) cat > /dev/null 2>&1 || true ;; esac`);
    const r = run(join(d, "deploy", "kind", "set-db-app-password.sh"), [], bin, log);
    expect(r.status, r.out).toBe(0);
    const sql = readFileSync(`${log}.sql`, "utf8");
    expect(`${readFileSync(log, "utf8")}${sql}${r.out}`).not.toContain(password);
    const m = new RegExp(`ALTER ROLE aag_gateway PASSWORD '(${VERIFIER.source})';`).exec(sql);
    expect(m, sql).not.toBeNull();
    expect(await canLogIn(await roleWithVerifier(m![1]!), password)).toBe(true);
    expect(existsSync(join(d, "deploy", "tools", "scram-verifier.mjs"))).toBe(true);
  });
});
