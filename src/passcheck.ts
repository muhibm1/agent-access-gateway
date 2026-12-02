import { createRemoteJWKSet, errors, type JWTPayload, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Clock } from "./clock.js";
import type { CallerIdentity } from "./types.js";

export interface PassConfig {
  /** The token issuer the gateway trusts. */
  issuer: string;
  /** This gateway's own resource id (RFC 8707). A token must have been issued for exactly this audience. */
  resource: string;
  /** Looks up signing keys by id, usually from the issuer's JWKS. */
  keys: JWTVerifyGetKey;
  /** Agent applications (client ids) that may connect. Any other is refused. */
  allowedAgentApps: string[];
  /** Signature algorithms accepted. Never "none" and never a shared-secret one. */
  algorithms?: string[];
}

export type PassFailure =
  | "missing_token"
  | "malformed_token"
  | "bad_signature"
  | "bad_algorithm"
  | "wrong_issuer"
  | "wrong_audience"
  | "expired"
  | "not_yet_valid"
  | "missing_subject"
  | "no_agent_app"
  | "unknown_agent_app";

export type PassResult =
  | { ok: true; identity: CallerIdentity }
  | { ok: false; status: 401; failure: PassFailure; subject: string | null };

/** Builds a key resolver that fetches the issuer's public keys from a JWKS URL. */
export function remoteKeys(jwksUrl: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(jwksUrl));
}

/** Pulls the bearer token out of an Authorization header, or returns undefined. */
export function bearerFrom(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const m = /^Bearer +([^\s]+)$/i.exec(header.trim());
  return m?.[1];
}

/** Reads scopes from `scope` (space separated) or `scp` (list or string). */
function scopesOf(payload: JWTPayload): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string") v.split(/\s+/).filter(Boolean).forEach((s) => out.add(s));
    else if (Array.isArray(v)) v.filter((s): s is string => typeof s === "string").forEach((s) => out.add(s));
  };
  add(payload.scope);
  add(payload.scp);
  return [...out];
}

/**
 * The pass check. Verifies the signature, issuer, audience and expiry of a bearer token, then reads the
 * person, their groups and the agent application. Unlisted agent applications are refused. The raw token
 * is used here and nowhere else: the result carries only the checked facts.
 */
export class PassChecker {
  constructor(private readonly config: PassConfig, private readonly clock: Clock) {}

  /** Checks a token and returns who is calling, or why the token was refused. */
  async verify(token: string | undefined): Promise<PassResult> {
    if (!token) return { ok: false, status: 401, failure: "missing_token", subject: null };
    let payload: JWTPayload;
    try {
      const res = await jwtVerify(token, this.config.keys, {
        issuer: this.config.issuer,
        algorithms: this.config.algorithms ?? ["RS256", "ES256"],
        currentDate: new Date(this.clock.now()),
        requiredClaims: ["exp", "sub"],
      });
      payload = res.payload;
    } catch (e) {
      return { ok: false, status: 401, failure: classify(e), subject: null };
    }
    if (!audienceIsExactly(payload.aud, this.config.resource)) return { ok: false, status: 401, failure: "wrong_audience", subject: null };
    const subject = typeof payload.sub === "string" && payload.sub.length > 0 ? payload.sub : null;
    if (!subject) return { ok: false, status: 401, failure: "missing_subject", subject: null };
    const app = typeof payload.azp === "string" ? payload.azp : typeof payload.client_id === "string" ? payload.client_id : undefined;
    if (!app) return { ok: false, status: 401, failure: "no_agent_app", subject };
    if (!this.config.allowedAgentApps.includes(app)) return { ok: false, status: 401, failure: "unknown_agent_app", subject };
    const groups = Array.isArray(payload.groups) ? payload.groups.filter((g): g is string => typeof g === "string") : [];
    return { ok: true, identity: { subject, groups, agentApp: app, scopes: scopesOf(payload) } };
  }
}

/** Accepts an audience claim only when it is exactly the gateway id: a string, or a list holding only that id. */
export function audienceIsExactly(aud: unknown, resource: string): boolean {
  if (typeof aud === "string") return aud === resource;
  return Array.isArray(aud) && aud.length > 0 && aud.every((a) => a === resource);
}

/** Maps a verification error to a stable failure code. */
function classify(e: unknown): PassFailure {
  if (e instanceof errors.JWTExpired) return "expired";
  if (e instanceof errors.JWTClaimValidationFailed) {
    if (e.claim === "iss") return "wrong_issuer";
    if (e.claim === "aud") return "wrong_audience";
    if (e.claim === "nbf" || e.claim === "iat") return "not_yet_valid";
    return "malformed_token";
  }
  if (e instanceof errors.JOSEAlgNotAllowed) return "bad_algorithm";
  if (e instanceof errors.JWSSignatureVerificationFailed || e instanceof errors.JWKSNoMatchingKey || e instanceof errors.JWKSMultipleMatchingKeys) return "bad_signature";
  return "malformed_token";
}
