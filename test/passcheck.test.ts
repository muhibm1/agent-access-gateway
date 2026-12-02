import { createLocalJWKSet } from "jose";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { bearerFrom, PassChecker } from "../src/passcheck.js";
import { ALLOWED_APPS, ISSUER, RESOURCE, signToken, START, testKeys } from "./helpers.js";

async function checker() {
  const keys = await testKeys();
  const clock = new ManualClock(START);
  return { clock, pass: new PassChecker({ issuer: ISSUER, resource: RESOURCE, keys: createLocalJWKSet(keys.jwks), allowedAgentApps: ALLOWED_APPS }, clock) };
}

describe("pass check", () => {
  it("admits a good token and reads the person, groups, agent application and scopes", async () => {
    const { clock, pass } = await checker();
    const r = await pass.verify(await signToken(clock, { sub: "carla.mendes", groups: ["team-managers"], scope: "servicenow.read" }));
    expect(r).toEqual({ ok: true, identity: { subject: "carla.mendes", groups: ["team-managers"], agentApp: "agent-helpdesk", scopes: ["servicenow.read"] } });
  });

  it("reads the application from client_id when azp is absent, and scopes from scp", async () => {
    const { clock, pass } = await checker();
    const r = await pass.verify(await signToken(clock, { azp: null, extra: { client_id: "agent-readonly", scp: ["servicenow.read"] }, scope: "" }));
    expect(r).toMatchObject({ ok: true, identity: { agentApp: "agent-readonly", scopes: ["servicenow.read"] } });
  });

  it("refuses a missing token", async () => {
    const { pass } = await checker();
    expect(await pass.verify(undefined)).toMatchObject({ ok: false, status: 401, failure: "missing_token" });
    expect(await pass.verify("")).toMatchObject({ failure: "missing_token" });
  });

  it("refuses the wrong audience", async () => {
    const { clock, pass } = await checker();
    expect(await pass.verify(await signToken(clock, { aud: "https://other.example.test/mcp" }))).toMatchObject({ ok: false, failure: "wrong_audience" });
  });

  it("refuses the wrong issuer", async () => {
    const { clock, pass } = await checker();
    expect(await pass.verify(await signToken(clock, { iss: "https://evil.example.test/" }))).toMatchObject({ ok: false, failure: "wrong_issuer" });
  });

  it("refuses an expired token", async () => {
    const { clock, pass } = await checker();
    const t = await signToken(clock, { expiresIn: 60 });
    expect((await pass.verify(t)).ok).toBe(true);
    clock.advanceSeconds(61);
    expect(await pass.verify(t)).toMatchObject({ ok: false, failure: "expired" });
  });

  it("refuses a bad signature", async () => {
    const { clock, pass } = await checker();
    expect(await pass.verify(await signToken(clock, { signWithOtherKey: true }))).toMatchObject({ ok: false, failure: "bad_signature" });
    const good = await signToken(clock);
    const [h, p, s] = good.split(".");
    const flipped = `${h}.${p}.${s!.slice(0, -2)}${s!.endsWith("AA") ? "BB" : "AA"}`;
    expect(await pass.verify(flipped)).toMatchObject({ ok: false, failure: "bad_signature" });
  });

  it("refuses a token whose payload was changed after signing", async () => {
    const { clock, pass } = await checker();
    const [h, , s] = (await signToken(clock, { sub: "hana.petrova" })).split(".");
    const forged = Buffer.from(JSON.stringify({ sub: "dmitri.volkov", iss: ISSUER, aud: RESOURCE, azp: "agent-helpdesk", exp: Math.floor(clock.now() / 1000) + 3600 })).toString("base64url");
    expect(await pass.verify(`${h}.${forged}.${s}`)).toMatchObject({ ok: false, failure: "bad_signature" });
  });

  it("refuses an unsigned token (alg none) and garbage", async () => {
    const { clock, pass } = await checker();
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ sub: "alice.okafor", iss: ISSUER, aud: RESOURCE, azp: "agent-helpdesk", exp: Math.floor(clock.now() / 1000) + 3600 })).toString("base64url");
    expect((await pass.verify(`${header}.${payload}.`)).ok).toBe(false);
    expect(await pass.verify("not-a-token")).toMatchObject({ ok: false, failure: "malformed_token" });
  });

  it("refuses an agent application that is not on the list, and a token with none", async () => {
    const { clock, pass } = await checker();
    expect(await pass.verify(await signToken(clock, { azp: "agent-rogue" }))).toMatchObject({ ok: false, failure: "unknown_agent_app", subject: "alice.okafor" });
    expect(await pass.verify(await signToken(clock, { azp: null }))).toMatchObject({ ok: false, failure: "no_agent_app" });
  });

  it("reads the Authorization header strictly", () => {
    expect(bearerFrom("Bearer abc.def.ghi")).toBe("abc.def.ghi");
    expect(bearerFrom("bearer abc")).toBe("abc");
    expect(bearerFrom("Basic abc")).toBeUndefined();
    expect(bearerFrom("Bearer a b")).toBeUndefined();
    expect(bearerFrom(undefined)).toBeUndefined();
  });
});
