import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { defaultRulebookPath } from "../src/gateway.js";
import { startHarness } from "./helpers.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A new temporary folder, removed after the test. */
function folder(): string {
  const d = mkdtempSync(join(tmpdir(), "aag-cfgd-"));
  dirs.push(d);
  return d;
}

/** A complete mock backend environment with an audit key file in a new folder, plus overrides. */
function env(extra: Record<string, string> = {}): { env: NodeJS.ProcessEnv; dir: string } {
  const dir = folder();
  writeFileSync(join(dir, "audit.key"), randomBytes(32).toString("hex"));
  chmodSync(join(dir, "audit.key"), 0o600);
  return {
    dir,
    env: {
      GATEWAY_ISSUER: "https://login.example.test/", GATEWAY_RESOURCE: "https://gateway.example.test/mcp", GATEWAY_JWKS_URL: "https://login.example.test/jwks",
      GATEWAY_ALLOWED_APPS: "agent-helpdesk", GATEWAY_AUDIT_KEY_FILE: join(dir, "audit.key"), ...extra,
    },
  };
}

/** Runs the loader and returns the error it throws, or fails. */
function refusal(e: NodeJS.ProcessEnv): ConfigError {
  try { loadConfig(e); } catch (err) { expect(err).toBeInstanceOf(ConfigError); return err as ConfigError; }
  throw new Error("expected the loader to refuse");
}

describe("database settings", () => {
  it("reads the password from its file and the timeouts, with defaults", () => {
    const { env: e, dir } = env();
    writeFileSync(join(dir, "db.pw"), "pw-from-file\n");
    chmodSync(join(dir, "db.pw"), 0o600);
    const c = loadConfig({ ...e, GATEWAY_DATABASE_URL: "postgres://aag_gateway@gateway-db:5432/aag", GATEWAY_DATABASE_PASSWORD_FILE: join(dir, "db.pw") });
    expect(c.database).toEqual({ url: "postgres://aag_gateway@gateway-db:5432/aag", password: "pw-from-file", connectTimeoutMs: 5000, statementTimeoutMs: 10000 });
    const d = loadConfig({ ...e, GATEWAY_DATABASE_URL: "postgres://aag_gateway@gateway-db/aag", GATEWAY_DATABASE_CONNECT_TIMEOUT_MS: "1500", GATEWAY_DATABASE_STATEMENT_TIMEOUT_MS: "3000" });
    expect(d.database).toMatchObject({ connectTimeoutMs: 1500, statementTimeoutMs: 3000 });
  });

  it("refuses an address with a password in it (even an empty one), an unknown parameter and timeouts out of range", () => {
    const { env: e } = env();
    expect(refusal({ ...e, GATEWAY_DATABASE_URL: "postgres://aag:secret@db/aag" }).message).toContain("GATEWAY_DATABASE_URL");
    expect(refusal({ ...e, GATEWAY_DATABASE_URL: "postgres://aag:@db/aag" }).message).toContain("must not carry a password");
    expect(refusal({ ...e, GATEWAY_DATABASE_URL: "postgres://aag@db/aag?options=x" }).message).toContain("not supported");
    expect(refusal({ ...e, GATEWAY_DATABASE_URL: "postgres://aag@db/aag", GATEWAY_DATABASE_CONNECT_TIMEOUT_MS: "0" }).message).toContain("GATEWAY_DATABASE_CONNECT_TIMEOUT_MS");
    expect(refusal({ ...e, GATEWAY_DATABASE_URL: "postgres://aag@db/aag", GATEWAY_DATABASE_STATEMENT_TIMEOUT_MS: "999999" }).message).toContain("GATEWAY_DATABASE_STATEMENT_TIMEOUT_MS");
    expect(refusal({ ...e, GATEWAY_DATABASE_URL: "postgres://aag:secret@db/aag" }).message).not.toContain("secret");
  });
});

describe("a rulebook mounted from a file", () => {
  /** Writes a copy of the shipped rulebook with a new version and returns its path. */
  function copyWithVersion(version: string): string {
    const data = JSON.parse(readFileSync(defaultRulebookPath(), "utf8")) as { version: string };
    data.version = version;
    const p = join(folder(), "rulebook.json");
    writeFileSync(p, JSON.stringify(data));
    return p;
  }

  it("is checked at start and its version goes into every audit record", async () => {
    const path = copyWithVersion("site-2026-12-04");
    const { env: e } = env({ GATEWAY_RULEBOOK_FILE: path });
    expect(loadConfig(e).rulebookPath).toBe(path);
    const h = await startHarness({ rulebookPath: path });
    try {
      expect(h.gateway.rulebook.version).toBe("site-2026-12-04");
      await h.call("alice.okafor", "list_my_incidents", {});
      const recs = await h.records();
      expect(recs.length).toBeGreaterThan(0);
      for (const r of recs) expect(r.rulebookVersion).toBe("site-2026-12-04");
    } finally { await h.close(); }
  });

  it("refuses a missing file, a file that is not JSON and one without the shape of a rulebook, naming the setting", () => {
    const missing = join(folder(), "nope.json");
    expect(refusal(env({ GATEWAY_RULEBOOK_FILE: missing }).env).message).toMatch(/GATEWAY_RULEBOOK_FILE.*does not exist/);
    const notJson = join(folder(), "bad.json");
    writeFileSync(notJson, "{ not json");
    expect(refusal(env({ GATEWAY_RULEBOOK_FILE: notJson }).env).message).toMatch(/GATEWAY_RULEBOOK_FILE.*not valid JSON/);
    const wrongShape = join(folder(), "shape.json");
    writeFileSync(wrongShape, JSON.stringify({ version: "", rules: "all" }));
    expect(refusal(env({ GATEWAY_RULEBOOK_FILE: wrongShape }).env).message).toMatch(/GATEWAY_RULEBOOK_FILE.*shape of a rulebook/);
  });

  it("uses the shipped rulebook when no file is named", () => {
    expect(loadConfig(env().env).rulebookPath).toBeUndefined();
  });
});
