import { createLocalJWKSet, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../../src/clock.js";
import { PassChecker } from "../../src/passcheck.js";
import { ALLOWED_APPS, ISSUER, RESOURCE, START, testKeys } from "../helpers.js";

/** Signs a token with the trusted test key and arbitrary claims. */
async function sign(claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
  const k = await testKeys();
  const now = Math.floor(Date.parse(START) / 1000);
  return new SignJWT({ iss: ISSUER, sub: "alice.okafor", azp: "agent-helpdesk", scope: "servicenow.read", iat: now, exp: now + 600, ...claims })
    .setProtectedHeader({ alg: "ES256", kid: k.kid, ...header })
    .sign(k.privateKey);
}

/** A pass checker wired like the gateway's. */
async function checker(): Promise<PassChecker> {
  const k = await testKeys();
  return new PassChecker({ issuer: ISSUER, resource: RESOURCE, keys: createLocalJWKSet(k.jwks), allowedAgentApps: ALLOWED_APPS }, new ManualClock(START));
}

describe("attack: JWT audience", () => {
  it("a token issued for another service that merely also lists the gateway is accepted (claim: exactly this audience)", async () => {
    const tok = await sign({ aud: ["https://other-api.example.test", RESOURCE] });
    const r = await (await checker()).verify(tok);
    expect(r.ok).toBe(false);
  });
});

describe("held: JWT tricks that are refused", () => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  it("alg none, wrong issuer with trailing slash variant, missing exp, future nbf, typ-less audience mismatch", async () => {
    const c = await checker();
    const now = Math.floor(Date.parse(START) / 1000);
    const none = `${b64({ alg: "none" })}.${b64({ iss: ISSUER, aud: RESOURCE, sub: "alice.okafor", azp: "agent-helpdesk", exp: now + 600 })}.`;
    expect((await c.verify(none)).ok).toBe(false);
    expect((await c.verify(await sign({ aud: RESOURCE, iss: ISSUER.replace(/\/$/, "") }))).ok).toBe(false);
    expect((await c.verify(await sign({ aud: RESOURCE, exp: undefined }))).ok).toBe(false);
    expect((await c.verify(await sign({ aud: RESOURCE, nbf: now + 600 }))).ok).toBe(false);
    expect((await c.verify(await sign({ aud: `${RESOURCE}/` }))).ok).toBe(false);
    expect((await c.verify(await sign({ aud: RESOURCE, azp: ["agent-helpdesk"] }))).ok).toBe(false);
    expect((await c.verify(await sign({ aud: RESOURCE }, { kid: "../../etc/passwd" }))).ok).toBe(false);
  });
});
