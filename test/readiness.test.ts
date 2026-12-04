import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { keysCheck } from "../src/readiness.js";
import { startApprover } from "./approver-harness.js";
import { START, startHarness } from "./helpers.js";

// A stand-in for the identity provider's JWKS endpoint that can be taken down.
let server: Server;
let jwksUrl = "";
const provider = { up: true, served: 0 };

beforeAll(async () => {
  server = createServer((req, res) => {
    provider.served++;
    if (!provider.up) { res.writeHead(503); return res.end(); }
    if (req.url === "/empty") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ keys: [] })); }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x: "x", y: "y", kid: "k1" }] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  jwksUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/jwks`;
});

afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

/** GETs a path and returns its status and parsed body. */
async function get(url: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch(url);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

describe("the MCP endpoint's health and readiness", () => {
  it("answers liveness with no dependency and readiness from the signing keys, within the cached window", async () => {
    provider.up = true;
    const h = await startHarness({ store: "memory", gateway: { jwksUrl, keysCheck: { windowSeconds: 60 } } });
    try {
      expect(await get(`${h.url}/healthz`)).toEqual({ status: 200, body: { status: "ok" } });
      expect(await get(`${h.url}/readyz`)).toEqual({ status: 200, body: { status: "ready", checks: { signing_keys: "ok" } } });
      provider.up = false;
      // Fetched inside the window: still ready, and the provider is not asked again.
      const before = provider.served;
      h.clock.advanceSeconds(30);
      expect((await get(`${h.url}/readyz`)).status).toBe(200);
      expect(provider.served).toBe(before);
      // Past the window the keys are fetched again and the failure shows.
      h.clock.advanceSeconds(31);
      expect(await get(`${h.url}/readyz`)).toEqual({ status: 503, body: { status: "not_ready", checks: { signing_keys: "failing" } } });
      expect((await get(`${h.url}/healthz`)).status).toBe(200);
      provider.up = true;
      expect((await get(`${h.url}/readyz`)).status).toBe(200);
      expect((await fetch(`${h.url}/readyz`, { method: "POST" })).status).toBe(405);
    } finally { provider.up = true; await h.close(); }
  });

  it("reports the database failing when it stops answering, and ready again once it answers", async () => {
    const h = await startHarness({ store: "postgres" });
    const pool = h.database!.db.pool;
    const query = pool.query.bind(pool);
    try {
      expect(await get(`${h.url}/readyz`)).toEqual({ status: 200, body: { status: "ready", checks: { database: "ok" } } });
      (pool as unknown as { query: () => Promise<never> }).query = () => Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND gateway-db"), { code: "ENOTFOUND" }));
      const down = await get(`${h.url}/readyz`);
      expect(down).toEqual({ status: 503, body: { status: "not_ready", checks: { database: "failing" } } });
      expect(JSON.stringify(down.body)).not.toContain("ENOTFOUND");
      expect((await get(`${h.url}/healthz`)).status).toBe(200);
      (pool as unknown as { query: typeof query }).query = query;
      expect((await get(`${h.url}/readyz`)).status).toBe(200);
    } finally {
      (pool as unknown as { query: typeof query }).query = query;
      await h.close();
    }
  });

  it("needs no token for either, and the MCP path still needs one", async () => {
    const h = await startHarness({ store: "memory" });
    try {
      expect(await get(`${h.url}/readyz`)).toEqual({ status: 200, body: { status: "ready", checks: {} } });
      expect((await h.raw(undefined, {})).status).toBe(401);
    } finally { await h.close(); }
  });
});

describe("the approval page's health and readiness", () => {
  it("answers liveness, and readiness from the database and the provider's keys", async () => {
    provider.up = true;
    const a = await startApprover({ harness: { store: "postgres" }, page: { jwksUrl, keysCheck: { windowSeconds: 60 } } });
    try {
      expect(await get(`${a.url}/healthz`)).toEqual({ status: 200, body: { status: "ok" } });
      expect(await get(`${a.url}/readyz`)).toEqual({ status: 200, body: { status: "ready", checks: { database: "ok", signing_keys: "ok" } } });
      provider.up = false;
      a.h.clock.advanceSeconds(61);
      expect(await get(`${a.url}/readyz`)).toEqual({ status: 503, body: { status: "not_ready", checks: { database: "ok", signing_keys: "failing" } } });
      expect((await get(`${a.url}/healthz`)).status).toBe(200);
    } finally { provider.up = true; await a.close(); }
  });
});

describe("the signing keys check", () => {
  it("fails for an empty key set, an unreachable address and a slow answer, and passes for a real one", async () => {
    const clock = new ManualClock(START);
    expect(await keysCheck("k", jwksUrl, clock).check()).toBe(true);
    expect(await keysCheck("k", jwksUrl.replace("/jwks", "/empty"), clock).check()).toBe(false);
    expect(await keysCheck("k", "http://127.0.0.1:1/jwks", clock).check()).toBe(false);
    const started = Date.now();
    const slow: typeof fetch = (_u, init) => new Promise((_r, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); });
    expect(await keysCheck("k", jwksUrl, clock, { timeoutMs: 200, fetch: slow }).check()).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
