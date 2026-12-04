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
  | "unknown_agent_app"
  | "keys_unavailable";

export type PassResult =
  | { ok: true; identity: CallerIdentity }
  | { ok: false; status: 401; failure: Exclude<PassFailure, "keys_unavailable">; subject: string | null }
  | { ok: false; status: 503; failure: "keys_unavailable"; subject: null };

/** Thrown by a key lookup when the issuer's signing keys cannot be fetched: says nothing about the token itself. */
export class KeysUnavailableError extends Error {
  constructor() {
    super("The signing keys cannot be fetched.");
    this.name = "KeysUnavailableError";
  }
}

/**
 * True for an error from a key lookup that means the keys could not be fetched (network failure, timeout, an answer
 * that is not a key set), as opposed to a key set that was fetched and has no key for this token.
 */
export function isKeyFetchFailure(e: unknown): boolean {
  if (e instanceof KeysUnavailableError) return true;
  if (e instanceof errors.JWKSNoMatchingKey || e instanceof errors.JWKSMultipleMatchingKeys) return false;
  if (e instanceof errors.JWKSTimeout || e instanceof errors.JWKSInvalid) return true;
  // jose reports a non-200 answer as a plain JOSEError; every subclass other than the ones above is about the token.
  if (e instanceof errors.JOSEError) return e.constructor === errors.JOSEError;
  // Anything else thrown by the lookup (fetch failed, DNS, connection refused) is the network.
  return true;
}

/** Wraps a key lookup so a failure to fetch the keys surfaces as KeysUnavailableError and nothing else does. */
export function distinguishKeyFetch(keys: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      return await keys(header, token);
    } catch (e) {
      if (isKeyFetchFailure(e)) throw new KeysUnavailableError();
      throw e;
    }
  };
}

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
  private readonly keys: JWTVerifyGetKey;

  constructor(private readonly config: PassConfig, private readonly clock: Clock) {
    this.keys = distinguishKeyFetch(config.keys);
  }

  /** Checks a token and returns who is calling, or why the token was refused. */
  async verify(token: string | undefined): Promise<PassResult> {
    if (!token) return { ok: false, status: 401, failure: "missing_token", subject: null };
    let payload: JWTPayload;
    try {
      const res = await jwtVerify(token, this.keys, {
        issuer: this.config.issuer,
        algorithms: this.config.algorithms ?? ["RS256", "ES256"],
        currentDate: new Date(this.clock.now()),
        requiredClaims: ["exp", "sub"],
      });
      payload = res.payload;
    } catch (e) {
      // The keys could not be fetched: the token was never judged, so this is not a failed sign-in.
      if (e instanceof KeysUnavailableError) return { ok: false, status: 503, failure: "keys_unavailable", subject: null };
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
function classify(e: unknown): Exclude<PassFailure, "keys_unavailable"> {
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
