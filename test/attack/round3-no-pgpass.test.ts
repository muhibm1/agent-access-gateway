import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "..", "..");

/** Every file under a folder, skipping the git-ignored local secrets and Python caches. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    if (n === ".local" || n === "__pycache__") return [];
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

/**
 * Since the gateway passes the password from GATEWAY_DATABASE_PASSWORD_FILE itself, the copies of each database
 * password in the Postgres client's password file format (and the PGPASSFILE settings and init containers that
 * placed them) are one more copy of a secret on disk, in every pod and container, for nothing.
 */
describe("attack round 3: no stale password file copies in the deployment kits", () => {
  it("nothing in deploy/ makes, mounts or points at a .pgpass copy", () => {
    const hits = files(join(REPO, "deploy"))
      .flatMap((f) => readFileSync(f, "utf8").split("\n").map((l, i) => ({ f, i, l })))
      .filter(({ l }) => /pgpass|PGPASSFILE/i.test(l))
      .map(({ f, i, l }) => `${relative(REPO, f)}:${i + 1}: ${l.trim()}`);
    expect(hits).toEqual([]);
  });

  it("every Deployment and the migration Job still name the password file the gateway reads", () => {
    const base = readFileSync(join(REPO, "deploy", "k8s", "base", "kustomization.yaml"), "utf8");
    expect(base).toMatch(/GATEWAY_DATABASE_PASSWORD_FILE=\/run\/secrets\/aag\/gateway-db-app-password$/m);
    const migrate = readFileSync(join(REPO, "deploy", "k8s", "base", "migrate.yaml"), "utf8");
    expect(migrate).toMatch(/GATEWAY_DATABASE_PASSWORD_FILE, value: \/run\/secrets\/aag\/gateway-db-owner-password \}/);
    const compose = readFileSync(join(REPO, "deploy", "compose", "docker-compose.yml"), "utf8");
    expect(compose.match(/GATEWAY_DATABASE_PASSWORD_FILE: \/run\/secrets\/aag\/gateway-db-(app|owner)-password$/gm)).toHaveLength(2);
  });
});
