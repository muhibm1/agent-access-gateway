import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { errors, type JWTPayload, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Clock } from "../clock.js";
import { audienceIsExactly, distinguishKeyFetch, KeysUnavailableError } from "../passcheck.js";

/** How the approval page talks to the company identity provider (OpenID Connect, authorization code flow with PKCE). */
export interface OidcConfig {
  /** The identity provider's issuer, exactly as it appears in the ID token's `iss`. */
  issuer: string;
  /** The approval page's own client id; an ID token must be issued for exactly this audience. */
  clientId: string;
  /** The approval page's client secret, sent with HTTP basic authentication to the token endpoint. */
  clientSecret: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** The provider's userinfo endpoint, asked for the approver's current groups before every approve. */
  userinfoEndpoint: string;
  /** Looks up the provider's signing keys, usually from its JWKS. */
  keys: JWTVerifyGetKey;
  /** Where the provider sends the browser back: this listener's /callback. */
  redirectUri: string;
  /** Defaults to "openid". */
  scope?: string;
  /** Signature algorithms accepted. Never "none" and never a shared-secret one. */
  algorithms?: string[];
  /** How far clocks may disagree, in seconds. Defaults to 60. */
  clockSkewSeconds?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Why a sign-in failed. Stable codes, used in the audit log; never a token or a response body. */
export type SignInFailure =
  | "bad_state"
  | "login_expired"
  | "provider_error"
  | "missing_code"
  | "code_rejected"
  | "provider_unavailable"
  | "invalid_response"
  | "bad_signature"
  | "bad_algorithm"
  | "wrong_issuer"
  | "wrong_audience"
  | "expired"
  | "not_yet_valid"
  | "bad_nonce"
  | "missing_subject"
  | "missing_auth_time"
  | "stale_auth_time"
  | "malformed_token";

/** Raised when a sign-in cannot complete. The message is fixed text for the code. */
export class SignInError extends Error {
  constructor(readonly code: SignInFailure) {
    super(`sign-in failed: ${code}`);
    this.name = "SignInError";
  }
}

/** The checked facts from an ID token. The token itself is not kept. */
export interface VerifiedSignIn {
  subject: string;
  groups: string[];
  /** When the person last authenticated at the provider, in seconds since the epoch. */
  authTime: number;
}

/** What the token endpoint gave back: the ID token, and an access token when the provider issued one. */
export interface RedeemedCode {
  idToken: string;
  accessToken?: string;
}

/** Returns a random URL-safe string with the given number of random bytes. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** Makes a PKCE verifier and its S256 challenge (RFC 7636). */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomToken(32);
  return { verifier, challenge: s256(verifier) };
}

/** Returns the base64url SHA-256 of a string, as PKCE's S256 method uses it. */
export function s256(text: string): string {
  return createHash("sha256").update(text, "ascii").digest("base64url");
}

/**
 * The approval page's OpenID Connect relying party. It builds the authorization request, redeems the code with the
 * PKCE verifier, and verifies the ID token: signature against the provider's keys, issuer, audience equal to this
 * client id, expiry, nonce, and an auth_time no older than the max_age that was asked for.
 */
export class OidcClient {
  constructor(private readonly config: OidcConfig, private readonly clock: Clock) {}

  /** Builds the URL that sends the browser to the provider. max_age is always sent, so the provider must return auth_time. */
  authorizationUrl(p: { state: string; nonce: string; challenge: string; maxAgeSeconds: number; forceLogin?: boolean }): string {
    const u = new URL(this.config.authorizationEndpoint);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("client_id", this.config.clientId);
    u.searchParams.set("redirect_uri", this.config.redirectUri);
    u.searchParams.set("scope", this.config.scope ?? "openid");
    u.searchParams.set("state", p.state);
    u.searchParams.set("nonce", p.nonce);
    u.searchParams.set("code_challenge", p.challenge);
    u.searchParams.set("code_challenge_method", "S256");
    u.searchParams.set("max_age", String(Math.max(0, Math.trunc(p.maxAgeSeconds))));
    if (p.forceLogin) u.searchParams.set("prompt", "login");
    return u.toString();
  }

  /** Trades an authorization code and its PKCE verifier for tokens at the token endpoint. Never follows a redirect. */
  async redeem(code: string, verifier: string): Promise<RedeemedCode> {
    const c = this.config;
    const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: c.redirectUri, code_verifier: verifier });
    const basic = Buffer.from(`${encodeURIComponent(c.clientId)}:${encodeURIComponent(c.clientSecret)}`).toString("base64");
    let res: Response;
    try {
      res = await (c.fetch ?? fetch)(c.tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", Authorization: `Basic ${basic}` },
        body: body.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(c.timeoutMs ?? 10_000),
      });
    } catch {
      throw new SignInError("provider_unavailable");
    }
    if (res.status >= 500) { await res.body?.cancel(); throw new SignInError("provider_unavailable"); }
    if (res.status !== 200) { await res.body?.cancel(); throw new SignInError("code_rejected"); }
    let json: unknown;
    try { json = await res.json(); } catch { throw new SignInError("invalid_response"); }
    const o = json as { id_token?: unknown; access_token?: unknown };
    if (typeof o?.id_token !== "string" || o.id_token.length === 0) throw new SignInError("invalid_response");
    return { idToken: o.id_token, ...(typeof o.access_token === "string" && o.access_token ? { accessToken: o.access_token } : {}) };
  }

  /**
   * Asks the provider's userinfo endpoint who the access token belongs to now and which groups they hold. Refuses an
   * answer about anyone other than the expected person. Throws a SignInError when the provider cannot or will not answer.
   */
  async currentGroups(accessToken: string, subject: string): Promise<string[]> {
    const c = this.config;
    let res: Response;
    try {
      res = await (c.fetch ?? fetch)(c.userinfoEndpoint, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(c.timeoutMs ?? 10_000) });
    } catch {
      throw new SignInError("provider_unavailable");
    }
    if (res.status >= 500) { await res.body?.cancel(); throw new SignInError("provider_unavailable"); }
    if (res.status !== 200) { await res.body?.cancel(); throw new SignInError("code_rejected"); }
    let json: unknown;
    try { json = await res.json(); } catch { throw new SignInError("invalid_response"); }
    const o = json as { sub?: unknown; groups?: unknown };
    if (typeof o?.sub !== "string" || o.sub !== subject) throw new SignInError("invalid_response");
    return Array.isArray(o.groups) ? o.groups.filter((g): g is string => typeof g === "string") : [];
  }

  /** Verifies an ID token against the provider's keys and the expected nonce and max_age, and returns who signed in. */
  async verifyIdToken(idToken: string, expected: { nonce: string; maxAgeSeconds: number }): Promise<VerifiedSignIn> {
    const c = this.config;
    const skew = c.clockSkewSeconds ?? 60;
    let payload: JWTPayload;
    try {
      const r = await jwtVerify(idToken, distinguishKeyFetch(c.keys), {
        issuer: c.issuer,
        algorithms: c.algorithms ?? ["RS256", "ES256"],
        currentDate: new Date(this.clock.now()),
        clockTolerance: skew,
        requiredClaims: ["exp", "iat", "sub", "aud"],
      });
      payload = r.payload;
    } catch (e) {
      // Keys that cannot be fetched say nothing about the token: the provider is unavailable.
      if (e instanceof KeysUnavailableError) throw new SignInError("provider_unavailable");
      throw new SignInError(classify(e));
    }
    if (!audienceIsExactly(payload.aud, c.clientId)) throw new SignInError("wrong_audience");
    if (payload.azp !== undefined && payload.azp !== c.clientId) throw new SignInError("wrong_audience");
    if (typeof payload.nonce !== "string" || !sameText(payload.nonce, expected.nonce)) throw new SignInError("bad_nonce");
    const subject = typeof payload.sub === "string" && payload.sub.length > 0 ? payload.sub : null;
    if (!subject) throw new SignInError("missing_subject");
    const authTime = payload.auth_time;
    if (typeof authTime !== "number" || !Number.isFinite(authTime)) throw new SignInError("missing_auth_time");
    const nowSec = this.clock.now() / 1000;
    if (authTime > nowSec + skew || nowSec - authTime > expected.maxAgeSeconds + skew) throw new SignInError("stale_auth_time");
    const groups = Array.isArray(payload.groups) ? payload.groups.filter((g): g is string => typeof g === "string") : [];
    return { subject, groups, authTime: Math.trunc(authTime) };
  }
}

/** Compares two strings without leaking where they differ, by comparing their SHA-256 digests in constant time. */
export function sameText(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a, "utf8").digest(), createHash("sha256").update(b, "utf8").digest());
}

/** Maps a jose verification error to a stable failure code. */
function classify(e: unknown): SignInFailure {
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
