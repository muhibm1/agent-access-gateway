import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { poolSettings } from "../../src/store/db.js";

const REPO = join(import.meta.dirname, "..", "..");

/** The database addresses a kustomization sets, by setting name. */
function databaseUrls(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of readFileSync(join(REPO, file), "utf8").matchAll(/^\s*-\s*(GATEWAY_DATABASE(?:_OWNER)?_URL)=(\S+)\s*$/gm)) out[m[1]!] = m[2]!;
  return out;
}

/**
 * Proposals are not signed: whoever can answer the gateway's database queries can hand it an "approved" proposal, and
 * the approval sessions, the pause switch and the audit rows travel the same way. Against a managed Postgres across a
 * network, the connection must be encrypted and the server's certificate and name checked. An address without sslmode
 * means no TLS at all.
 */
describe("attack round 2: the Kubernetes kit's database connection", () => {
  for (const file of ["deploy/k8s/base/kustomization.yaml", "deploy/k8s/overlays/example-cloud/kustomization.yaml"]) {
    it(`${file} connects to the database over verified TLS`, () => {
      const urls = databaseUrls(file);
      expect(Object.keys(urls).sort()).toEqual(["GATEWAY_DATABASE_OWNER_URL", "GATEWAY_DATABASE_URL"]);
      for (const url of Object.values(urls)) {
        expect(new URL(url).searchParams.get("sslmode")).toBe("verify-full");
        expect(poolSettings({ connectionString: url }).ssl).toMatchObject({ rejectUnauthorized: true });
      }
    });
  }

  it("an address without sslmode would connect in the clear (why the kit must say it)", () => {
    expect(poolSettings({ connectionString: "postgres://aag_gateway@db.example.test:5432/aag" }).ssl).toBeUndefined();
  });
});
