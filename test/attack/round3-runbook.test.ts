import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "..", "..");
const runbook = readFileSync(join(REPO, "docs", "runbook.md"), "utf8");
/** The runbook as one line of text, so a phrase is found however the paragraph was wrapped. */
const flat = runbook.replace(/\s+/g, " ");

/** The text of one numbered part of the runbook ("## 5. ..."), up to the next part. */
function part(n: number): string {
  const m = new RegExp(`^## ${n}\\. [^\\n]*\\n([\\s\\S]*?)(?=^## \\d+\\. |(?![\\s\\S]))`, "m").exec(runbook);
  return (m?.[1] ?? "").replace(/\s+/g, " ");
}

/**
 * The runbook is what an operator follows at 3 a.m. Each check below is a statement it once got wrong, or a
 * safeguard the code enforces that the operator must know about to run it.
 */
describe("attack round 3: the runbook matches what the gateway does", () => {
  it("describes GATEWAY_RULEBOOK_FILE instead of saying there is no rulebook setting", () => {
    expect(flat).not.toMatch(/there is no setting to point at another file/i);
    const five = part(5);
    expect(five).toContain("GATEWAY_RULEBOOK_FILE");
    // Both processes read a rulebook: the page for who may approve, the gateway again at apply.
    expect(five).toMatch(/approval page/);
  });

  it("describes the pause switch that exists, with the command that sets it", () => {
    const seven = part(7);
    expect(seven).not.toMatch(/There is no switch inside the gateway/);
    expect(seven).toMatch(/admin-main\.js pause --by/);
    expect(seven).toMatch(/admin-main\.js resume --by/);
    expect(seven).toMatch(/admin-main\.js status/);
    expect(seven).toContain("gateway.paused");
    expect(existsSync(join(REPO, "src", "admin-main.ts"))).toBe(true);
  });

  it("names the health and readiness endpoints and what each checks", () => {
    expect(flat).toContain("/healthz");
    expect(flat).toContain("/readyz");
    expect(flat).toMatch(/readiness[^.]*database[^.]*signing keys/i);
  });

  it("states the database TLS requirement and the approver issuer rule", () => {
    expect(flat).toContain("sslmode=verify-full");
    expect(flat).toMatch(/without `?sslmode`? there is no TLS/i);
    expect(flat).toMatch(/APPROVER_OIDC_ISSUER` must be exactly `GATEWAY_ISSUER/);
  });

  it("expects every migration the gateway ships in the migration step's output on a new database", () => {
    const shipped = readdirSync(join(REPO, "migrations")).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
    const m = /"applied_now":\[([\d,]*)\],"recorded":\[([^\]]*)\]/.exec(runbook);
    expect(m, "the expected migration output").not.toBeNull();
    expect(m![1]!.split(",").map(Number)).toEqual(shipped.map((f) => Number(f.slice(0, 3))));
    expect(m![2]!.split(",").map((s) => s.replace(/"/g, ""))).toEqual(shipped);
  });
});
