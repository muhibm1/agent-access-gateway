/**
 * The local stand-in for ServiceNow, used by the compose stack and the kind cluster. It is not ServiceNow.
 *
 * It wraps the HTTP fake from test/fakes (the Table API shape, backed by the in-memory mock and its invented
 * people and tickets) and adds the two things a deployment needs: https, and accepting the tokens the real
 * identity provider (Keycloak) issues for the "servicenow" audience. A token is accepted only when its
 * signature checks against the identity provider's published keys, its issuer is the configured issuer and
 * its audience includes SERVICENOW_AUDIENCE. The acting person is the token's subject.
 *
 * Settings: MOCK_ISSUER, MOCK_JWKS_URL, MOCK_AUDIENCE (default "servicenow"), MOCK_TLS_CERT_FILE,
 * MOCK_TLS_KEY_FILE, PORT (default 8443), HOST (default 0.0.0.0). GET /healthz answers 200.
 */
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:https";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { MockServiceNow } from "../../src/servicenow/mock/instance.js";
import { FakeServiceNowHttp } from "../../test/fakes/servicenow-http.js";

/** Reads a required setting or stops with a message naming it. */
function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) { process.stderr.write(`mock-servicenow: ${name} is required\n`); process.exit(2); }
  return v;
}

const issuer = need("MOCK_ISSUER");
const jwks = createRemoteJWKSet(new URL(need("MOCK_JWKS_URL")));
const audience = process.env.MOCK_AUDIENCE?.trim() || "servicenow";
const cert = readFileSync(need("MOCK_TLS_CERT_FILE"));
const key = readFileSync(need("MOCK_TLS_KEY_FILE"));
const port = Number(process.env.PORT ?? "8443");
const host = process.env.HOST ?? "0.0.0.0";

const fake = await FakeServiceNowHttp.start(new MockServiceNow(), {
  resolveToken: async (token) => {
    try {
      const { payload } = await jwtVerify(token, jwks, { issuer, audience, algorithms: ["RS256", "ES256"] });
      const who = typeof payload.sub === "string" ? payload.sub : undefined;
      process.stderr.write(`${JSON.stringify({ event: "token_accepted", sub: who, azp: payload.azp ?? null })}\n`);
      return who;
    } catch (e) {
      process.stderr.write(`${JSON.stringify({ event: "token_refused", reason: e instanceof Error ? e.name : "unknown" })}\n`);
      return undefined;
    }
  },
});
// The fake keeps every request it saw for tests to inspect; a long-running stand-in must not grow without end.
setInterval(() => { fake.requests.length = 0; }, 60_000).unref();

const inner = new URL(fake.url);
const server = createServer({ cert, key }, (req, res) => {
  if (req.url === "/healthz") { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}'); return; }
  const fwd = httpRequest({ host: inner.hostname, port: inner.port, method: req.method, path: req.url, headers: req.headers }, (up) => {
    res.writeHead(up.statusCode ?? 502, up.headers);
    up.pipe(res);
  });
  fwd.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(fwd);
});
server.listen(port, host, () => {
  process.stderr.write(`${JSON.stringify({ event: "mock_servicenow_listening", url: `https://${host}:${port}`, issuer, audience, note: "invented data, not ServiceNow" })}\n`);
});
