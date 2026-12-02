import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { takeAuthorization } from "../src/http.js";
import { PEOPLE, startHarness, toolCallBody, type Harness } from "./helpers.js";

const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlLXNlY3JldA";
let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

/** Finds every string reachable from an object that contains the needle, skipping sockets and buffers. */
function reachable(root: unknown, needle: string): string[] {
  const hits: string[] = [];
  const seen = new WeakSet<object>();
  const walk = (v: unknown, path: string, depth: number): void => {
    if (typeof v === "string") { if (v.includes(needle)) hits.push(path); return; }
    if (v === null || typeof v !== "object" || depth > 6 || seen.has(v) || v instanceof Uint8Array) return;
    seen.add(v);
    for (const k of Reflect.ownKeys(v)) {
      if (["socket", "connection", "client", "res", "_readableState", "_events"].includes(String(k))) continue;
      let child: unknown;
      try { child = (v as Record<string | symbol, unknown>)[k]; } catch { continue; }
      walk(child, `${path}.${String(k)}`, depth + 1);
    }
  };
  walk(root, "req", 0);
  return hits;
}

/** Sends one request with the given headers to a throwaway server and hands the request object to a callback. */
async function withRequest<T>(headers: Record<string, string>, fn: (req: IncomingMessage) => T): Promise<T> {
  let out!: T;
  const server = createServer((req, res) => { out = fn(req); res.end("ok"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    await (await fetch(`http://127.0.0.1:${port}/`, { headers })).text();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return out;
}

describe("the bearer token is scrubbed from the request", () => {
  it("admits: the header value is returned once and other headers are kept", async () => {
    const r = await withRequest({ Authorization: `Bearer ${TOKEN}`, "X-Keep": "yes", "Content-Type": "application/json" }, (req) => {
      const value = takeAuthorization(req);
      return { value, headers: { ...req.headers }, raw: [...req.rawHeaders] };
    });
    expect(r.value).toBe(`Bearer ${TOKEN}`);
    expect(r.headers["x-keep"]).toBe("yes");
    expect(r.raw.map((x) => x.toLowerCase())).toContain("x-keep");
    expect(r.raw).toContain("[removed]");
  });

  it("denies: no string reachable from the request, its headers, rawHeaders or headersDistinct holds the token", async () => {
    const hits = await withRequest({ Authorization: `Bearer ${TOKEN}`, "X-Keep": "yes" }, (req) => {
      const before = reachable(req, TOKEN);
      takeAuthorization(req);
      return { before, after: reachable(req, TOKEN) };
    });
    expect(hits.before.length).toBeGreaterThan(0); // the scan really would have found it
    expect(hits.after).toEqual([]);
  });

  it("denies: over the whole gateway no log line, audit line or reply holds a token, for a good and a refused token", async () => {
    h = await startHarness();
    const good = await h.token(PEOPLE.alice);
    const bad = await h.token(PEOPLE.alice, { signWithOtherKey: true });
    const replies = [await h.raw(good, toolCallBody("whoami")), await h.raw(bad, toolCallBody("whoami"))];
    const everything = [...h.logs, ...(await h.records()).map((r) => JSON.stringify(r)), ...replies.map((r) => r.text), ...replies.map((r) => JSON.stringify([...r.headers]))].join("\n");
    for (const t of [good, bad]) expect(everything).not.toContain(t);
    expect(everything).not.toContain(good.split(".")[2]);
  });
});
