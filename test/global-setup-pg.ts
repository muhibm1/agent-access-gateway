import { execFileSync } from "node:child_process";
import { chownSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /** A postgres:// address of a server the tests may create and drop databases on, as a superuser. */
    pgAdminUrl: string;
  }
}

const BIN = process.env.AAG_PG_BIN ?? "/usr/lib/postgresql/16/bin";
const PORT = "5433";

/** Runs a Postgres program, as the postgres user when the tests run as root (Postgres refuses to run as root). */
function pgRun(program: string, args: string[]): void {
  const path = join(BIN, program);
  const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
  if (asRoot) execFileSync("runuser", ["-u", "postgres", "--", path, ...args], { stdio: "pipe" });
  else execFileSync(path, args, { stdio: "pipe" });
}

/**
 * Starts a throwaway Postgres 16 cluster for the whole test run, listening only on a Unix socket in a temporary folder,
 * and stops and removes it afterwards. AAG_TEST_DATABASE_URL names an existing server to use instead.
 */
export default function setup(project: TestProject): () => void {
  const given = process.env.AAG_TEST_DATABASE_URL;
  if (given) {
    project.provide("pgAdminUrl", given);
    return () => undefined;
  }
  if (!existsSync(join(BIN, "initdb"))) {
    throw new Error(`The Postgres tests need Postgres 16 binaries in ${BIN} (set AAG_PG_BIN), or a server named by AAG_TEST_DATABASE_URL.`);
  }
  const dir = mkdtempSync(join(tmpdir(), "aag-pg-"));
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    const uid = Number(execFileSync("id", ["-u", "postgres"]).toString().trim());
    const gid = Number(execFileSync("id", ["-g", "postgres"]).toString().trim());
    chownSync(dir, uid, gid);
  }
  const data = join(dir, "data");
  pgRun("initdb", ["-D", data, "-A", "trust", "-U", "postgres", "--no-sync"]);
  // Roles named aag_pw_* must give a password, so the tests can check that the password file reaches the server.
  writeFileSync(join(data, "pg_hba.conf"), "local all /^aag_pw_ scram-sha-256\nlocal all all trust\n");
  pgRun("pg_ctl", ["-D", data, "-o", `-k ${dir} -p ${PORT} -c listen_addresses='' -c fsync=off`, "-l", join(dir, "log"), "-w", "start"]);
  project.provide("pgAdminUrl", `postgresql://postgres@localhost/postgres?host=${encodeURIComponent(dir)}&port=${PORT}`);
  return () => {
    try { pgRun("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}
