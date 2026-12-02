import { decodeJwt } from "jose";
import { IdentityError, makeCredential, type DownstreamCredential } from "./types.js";

/** How a client proves itself at a token endpoint: in an Authorization header, or in the form body. */
export type ClientAuth = "basic" | "post";

export interface TokenEndpointOptions {
  tokenEndpoint: string;
  clientId: string;
  /** Read from a secret file by the caller; never from a plain environment variable. */
  clientSecret: string;
  clientAuth?: ClientAuth;
  /** Allows an http endpoint. For a local fake in tests only. */
  allowInsecureHttp?: boolean;
  /** Per call limit in milliseconds. Default 10000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Checks that an endpoint address is https (or http when allowed) and carries no credentials. */
export function checkEndpoint(address: string, allowInsecureHttp: boolean | undefined, what: string): string {
  const u = new URL(address);
  if (u.username || u.password) throw new Error(`The ${what} address must not carry credentials.`);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && allowInsecureHttp === true)) throw new Error(`The ${what} address must be https.`);
  return u.toString();
}

/** Builds the headers and form fields that authenticate this client to the token endpoint. */
export function clientAuthFor(o: { clientId: string; clientSecret: string; clientAuth?: ClientAuth | undefined }, form: URLSearchParams): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  if ((o.clientAuth ?? "basic") === "basic") {
    headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(o.clientId)}:${encodeURIComponent(o.clientSecret)}`).toString("base64")}`;
  } else {
    form.set("client_id", o.clientId);
    form.set("client_secret", o.clientSecret);
  }
  return headers;
}

/**
 * Posts a form to an endpoint with a timeout and no redirect, and returns the parsed JSON on success.
 * Failures become an IdentityError with a fixed message: the response body, and whatever was sent, are never echoed.
 */
export async function postForm(doFetch: typeof fetch, url: string, form: URLSearchParams, headers: Record<string, string>, timeoutMs: number): Promise<unknown> {
  let res: Response;
  try {
    res = await doFetch(url, { method: "POST", headers, body: form.toString(), redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new IdentityError("unavailable", "The identity provider could not be reached in time.");
  }
  if (res.status >= 200 && res.status < 300) {
    try {
      const text = await res.text();
      return text ? JSON.parse(text) : {};
    } catch {
      throw new IdentityError("invalid_response", "The identity provider sent a reply that is not JSON.");
    }
  }
  await res.body?.cancel().catch(() => undefined);
  if (res.status === 400 || res.status === 401 || res.status === 403) throw new IdentityError("refused", "The identity provider refused the request.");
  throw new IdentityError("unavailable", `The identity provider answered with status ${res.status}.`);
}

/** A parsed token response. */
export interface IssuedToken {
  accessToken: string;
  /** Milliseconds since the epoch, or null when the response did not say. */
  expiresAt: number | null;
  refreshToken: string | undefined;
}

/**
 * Reads a token endpoint reply. The token must be a bearer token. Its lifetime comes from expires_in, else from
 * the token's own exp claim when it is a JWT. If the token is a JWT that names a subject other than the one
 * asked for, it is refused, so one person's token can never be filed under another person.
 */
export function readIssuedToken(json: unknown, subject: string, nowMs: number): IssuedToken {
  const j = (json ?? {}) as Record<string, unknown>;
  const token = j.access_token;
  if (typeof token !== "string" || token.length === 0) throw new IdentityError("invalid_response", "The identity provider reply has no access token.");
  const type = typeof j.token_type === "string" ? j.token_type.toLowerCase() : "bearer";
  if (type !== "bearer") throw new IdentityError("invalid_response", "The identity provider issued a token that is not a bearer token.");
  let claims: { sub?: unknown; exp?: unknown } | undefined;
  try { claims = decodeJwt(token); } catch { claims = undefined; }
  if (claims && typeof claims.sub === "string" && claims.sub !== subject) throw new IdentityError("subject_mismatch", "The identity provider issued a token for a different person.");
  let expiresAt: number | null = null;
  if (typeof j.expires_in === "number" && Number.isFinite(j.expires_in) && j.expires_in > 0) expiresAt = nowMs + j.expires_in * 1000;
  else if (claims && typeof claims.exp === "number") expiresAt = claims.exp * 1000;
  const refresh = typeof j.refresh_token === "string" && j.refresh_token.length > 0 ? j.refresh_token : undefined;
  return { accessToken: token, expiresAt, refreshToken: refresh };
}

/** A per-person cache that keeps a credential until shortly before it expires. Entries are never shared between people. */
export class CredentialCache {
  private readonly entries = new Map<string, DownstreamCredential>();

  /** The skew is how many seconds before expiry a credential stops being served. */
  constructor(private readonly skewSeconds: number, private readonly max = 10_000) {}

  /** Returns this person's credential if it is still good at the given time. */
  get(subject: string, nowMs: number): DownstreamCredential | undefined {
    const c = this.entries.get(subject);
    if (!c) return undefined;
    if (c.expiresAt === null || c.expiresAt - this.skewSeconds * 1000 <= nowMs) { this.entries.delete(subject); return undefined; }
    return c;
  }

  /** Stores a credential for exactly the person it names. A credential with no known expiry is not kept. */
  put(token: IssuedToken, subject: string): DownstreamCredential {
    const cred = makeCredential(subject, token.accessToken, token.expiresAt);
    if (token.expiresAt === null) return cred;
    this.entries.delete(subject);
    this.entries.set(subject, cred);
    if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value as string);
    return cred;
  }

  /** Forgets one person. */
  delete(subject: string): void {
    this.entries.delete(subject);
  }
}
