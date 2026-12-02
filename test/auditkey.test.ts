import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditLog, MemoryAuditSink, verifyChain, verifySink } from "../src/audit.js";
import { AuditKeyError, loadAuditKey, parseAuditKey } from "../src/auditkey.js";
import { ManualClock } from "../src/clock.js";

const KEY_A = Buffer.alloc(32, 1);
const KEY_B = Buffer.alloc(32, 2);

afterEach(() => { vi.unstubAllEnvs(); });

async function filled(n: number, key = KEY_A) {
  const sink = new MemoryAuditSink();
  const anchors: Array<{ records: number; head: string }> = [];
  const log = new AuditLog(sink, new ManualClock(), { key, onAnchor: (a) => { anchors.push(a); } });
  for (let i = 1; i <= n; i++) await log.record({ stage: "decision", requestId: `r${i}` });
  return { sink, log, anchors };
}

describe("audit key", () => {
  it("admits: a chain verifies under the key that wrote it, and the anchor matches the verified head", async () => {
    const { sink, anchors } = await filled(4);
    const res = await verifySink(sink, undefined, KEY_A);
    expect(res).toMatchObject({ ok: true, records: 4 });
    expect(anchors[anchors.length - 1]).toEqual({ records: 4, head: res.ok ? res.head : "" });
    expect(await verifySink(sink, anchors[anchors.length - 1], KEY_A)).toMatchObject({ ok: true });
  });

  it("denies: a chain does not verify under another key, or when no key is configured", async () => {
    const { sink } = await filled(3);
    expect(await verifySink(sink, undefined, KEY_B)).toMatchObject({ ok: false });
    vi.stubEnv("GATEWAY_AUDIT_KEY", "");
    vi.stubEnv("GATEWAY_AUDIT_KEY_FILE", "");
    expect(verifyChain(await sink.readAll())).toMatchObject({ ok: false, reason: expect.stringContaining("key is required") });
    expect(() => new AuditLog(sink, new ManualClock())).toThrow(AuditKeyError);
  });

  it("denies: a cut tail is caught by the stored anchor even though the shorter chain is internally sound", async () => {
    const { sink, anchors } = await filled(5);
    const cut = (await sink.readAll()).slice(0, 3);
    expect(verifyChain(cut, undefined, KEY_A).ok).toBe(true);
    expect(verifyChain(cut, anchors[anchors.length - 1], KEY_A).ok).toBe(false);
    expect(verifyChain(cut, { head: anchors[anchors.length - 1]!.head }, KEY_A).ok).toBe(false);
  });

  it("keeps writing when the anchor callback fails", async () => {
    const sink = new MemoryAuditSink();
    const errors: unknown[] = [];
    const log = new AuditLog(sink, new ManualClock(), { key: KEY_A, onAnchor: () => { throw new Error("log shipper down"); }, onAnchorError: (e) => errors.push(e) });
    await log.record({ stage: "decision", requestId: "a" });
    expect(errors).toHaveLength(1);
    expect(await verifySink(sink, undefined, KEY_A)).toMatchObject({ ok: true, records: 1 });
  });

  it("admits a key from a file or the environment as hex or base64, and denies a short one", () => {
    const dir = mkdtempSync(join(tmpdir(), "aag-key-"));
    try {
      const path = join(dir, "audit.key");
      writeFileSync(path, `${KEY_A.toString("hex")}\n`);
      expect(loadAuditKey({ GATEWAY_AUDIT_KEY_FILE: path }).equals(KEY_A)).toBe(true);
      expect(loadAuditKey({ GATEWAY_AUDIT_KEY: KEY_B.toString("base64") }).equals(KEY_B)).toBe(true);
      expect(() => parseAuditKey("abcd")).toThrow(AuditKeyError);
      expect(() => loadAuditKey({ GATEWAY_AUDIT_KEY_FILE: join(dir, "missing") })).toThrow(AuditKeyError);
      expect(() => loadAuditKey({})).toThrow(AuditKeyError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never puts key material in an error message", () => {
    try { parseAuditKey("deadbeef"); } catch (e) { expect(String((e as Error).message)).not.toContain("deadbeef"); }
  });
});
