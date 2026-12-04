import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JSONWebKeySet, type JWTVerifyGetKey, SignJWT } from "jose";
import type { Clock } from "../../src/clock.js";
import { s256 } from "../../src/approver/oidc.js";

/** Ways to make the next ID tokens wrong, for the deny tests. */
export interface IdTokenTamper {
  aud?: string;
  nonce?: string;
  iss?: string;
  /** Seconds from now until expiry; negative makes an expired token. */
  expiresIn?: number;
  omitAuthTime?: boolean;
  signWithOtherKey?: boolean;
}

export interface FakeOidcOptions {
  clock: Clock;
  clientId: string;
  clientSecret: string;
  /** The groups claim each person gets. Copied: change FakeOidcProvider.groups to change them later. */
  groups: Record<string, string[]>;
  /** Makes the access token handed out for a person; defaults to an opaque random string. */
  accessToken?: (subject: string) => Promise<string>;
}

/** A code handed out by /authorize and not yet redeemed. */
interface IssuedCode {
  subject: string;
  clientId: string;
  redirectUri: string;
  nonce: string;
  challenge: string;
  authTime: number;
}

/**
 * An in-process OpenID Connect provider for tests: /authorize signs in whoever `user` names (no login form), remembers
 * when each person last authenticated and honours max_age and prompt=login; /token checks client authentication, the
 * redirect URI and the PKCE verifier (S256) and returns an ES256 ID token; /jwks serves the public key.
 */
export class FakeOidcProvider {
  /** Who the next browser to reach /authorize signs in as; undefined answers login_required. */
  user: string | undefined;
  /** Applied to every ID token issued while set. */
  tamper: IdTokenTamper = {};
  /** Redirect URIs registered for the client. */
  readonly redirectUris = new Set<string>();
  /** The query of the last authorization request. */
  lastAuthorize: URLSearchParams | undefined;
  /** The last ID token issued. */
  lastIdToken: string | undefined;
  /** How many times each person actually authenticated (not counting a remembered sign-in). */
  readonly authentications = new Map<string, number>();
  /** Token requests refused, by reason. */
  readonly refusals: string[] = [];
  /** The groups each person has at the provider now: what new ID tokens and /userinfo report. */
  readonly groups: Record<string, string[]>;
  /** While true, /userinfo answers 503. */
  userinfoDown = false;
  /** The bearer token of every /userinfo request, in order. */
  readonly userinfoCalls: string[] = [];
  /** The access token last handed out. */
  lastAccessToken: string | undefined;
  private readonly accessTokens = new Map<string, string>();
  private readonly lastAuth = new Map<string, number>();
  private readonly codes = new Map<string, IssuedCode>();

  private constructor(private readonly server: Server, readonly url: string, private readonly opts: FakeOidcOptions, private readonly key: CryptoKey, private readonly otherKey: CryptoKey, readonly keys: JWTVerifyGetKey) {
    this.groups = structuredClone(opts.groups);
    server.on("request", (req, res) => { void this.handle(req, res); });
  }

  /** Starts the provider on a free local port. */
  static async start(opts: FakeOidcOptions): Promise<FakeOidcProvider> {
    const good = await generateKeyPair("ES256");
    const other = await generateKeyPair("ES256");
    const jwk = { ...(await exportJWK(good.publicKey)), kid: "idp-key-1", alg: "ES256", use: "sig" };
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const p = new FakeOidcProvider(server, url, opts, good.privateKey as CryptoKey, other.privateKey as CryptoKey, createLocalJWKSet({ keys: [jwk] }));
    p.jwks = { keys: [jwk] };
    return p;
  }

  private jwks: JSONWebKeySet = { keys: [] };

  /** The provider's public key set, as /jwks serves it. */
  get publicJwks(): JSONWebKeySet { return structuredClone(this.jwks); }

  /** The issuer identifier this provider puts in its tokens. */
  get issuer(): string { return `${this.url}/`; }
  /** The authorization endpoint. */
  get authorizationEndpoint(): string { return `${this.url}/authorize`; }
  /** The token endpoint. */
  get tokenEndpoint(): string { return `${this.url}/token`; }
  /** The userinfo endpoint. */
  get userinfoEndpoint(): string { return `${this.url}/userinfo`; }

  /** Stops the provider. */
  async close(): Promise<void> {
    await new Promise<void>((resolve) => { this.server.close(() => resolve()); this.server.closeAllConnections(); });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const u = new URL(req.url ?? "/", this.url);
    if (u.pathname === "/jwks") return json(res, 200, this.jwks);
    if (u.pathname === "/authorize" && req.method === "GET") return this.authorize(u, res);
    if (u.pathname === "/token" && req.method === "POST") return this.token(req, res);
    if (u.pathname === "/userinfo" && req.method === "GET") return this.userinfo(req, res);
    json(res, 404, { error: "not_found" });
  }

  private authorize(u: URL, res: ServerResponse): void {
    const q = u.searchParams;
    this.lastAuthorize = q;
    const redirectUri = q.get("redirect_uri") ?? "";
    if (q.get("client_id") !== this.opts.clientId || !this.redirectUris.has(redirectUri)) return json(res, 400, { error: "invalid_request" });
    const back = new URL(redirectUri);
    const state = q.get("state");
    if (state !== null) back.searchParams.set("state", state);
    if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge") || !(q.get("scope") ?? "").split(" ").includes("openid")) {
      back.searchParams.set("error", "invalid_request");
      return redirect(res, back.toString());
    }
    const subject = this.user;
    if (!subject) { back.searchParams.set("error", "login_required"); return redirect(res, back.toString()); }
    const now = Math.floor(this.opts.clock.now() / 1000);
    const maxAge = q.has("max_age") ? Number(q.get("max_age")) : undefined;
    let last = this.lastAuth.get(subject);
    if (last === undefined || q.get("prompt") === "login" || (maxAge !== undefined && now - last > maxAge)) {
      last = now;
      this.lastAuth.set(subject, now);
      this.authentications.set(subject, (this.authentications.get(subject) ?? 0) + 1);
    }
    const code = randomBytes(16).toString("hex");
    this.codes.set(code, { subject, clientId: this.opts.clientId, redirectUri, nonce: q.get("nonce") ?? "", challenge: q.get("code_challenge") ?? "", authTime: last });
    back.searchParams.set("code", code);
    redirect(res, back.toString());
  }

  private async token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    const expected = `Basic ${Buffer.from(`${encodeURIComponent(this.opts.clientId)}:${encodeURIComponent(this.opts.clientSecret)}`).toString("base64")}`;
    if (req.headers.authorization !== expected) { this.refusals.push("client_auth"); return json(res, 401, { error: "invalid_client" }); }
    if (form.get("grant_type") !== "authorization_code") { this.refusals.push("grant_type"); return json(res, 400, { error: "unsupported_grant_type" }); }
    const code = form.get("code") ?? "";
    const issued = this.codes.get(code);
    this.codes.delete(code);
    if (!issued) { this.refusals.push("code"); return json(res, 400, { error: "invalid_grant" }); }
    if (form.get("redirect_uri") !== issued.redirectUri) { this.refusals.push("redirect_uri"); return json(res, 400, { error: "invalid_grant" }); }
    if (s256(form.get("code_verifier") ?? "") !== issued.challenge) { this.refusals.push("pkce"); return json(res, 400, { error: "invalid_grant" }); }
    const t = this.tamper;
    const now = Math.floor(this.opts.clock.now() / 1000);
    const claims: Record<string, unknown> = { nonce: t.nonce ?? issued.nonce, groups: this.groups[issued.subject] ?? [] };
    if (!t.omitAuthTime) claims.auth_time = issued.authTime;
    const idToken = await new SignJWT(claims)
      .setProtectedHeader({ alg: "ES256", kid: "idp-key-1" })
      .setSubject(issued.subject)
      .setIssuer(t.iss ?? this.issuer)
      .setAudience(t.aud ?? issued.clientId)
      .setIssuedAt(now)
      .setExpirationTime(now + (t.expiresIn ?? 300))
      .sign(t.signWithOtherKey ? this.otherKey : this.key);
    this.lastIdToken = idToken;
    const accessToken = this.opts.accessToken ? await this.opts.accessToken(issued.subject) : `idp-access-${randomBytes(12).toString("hex")}`;
    this.accessTokens.set(accessToken, issued.subject);
    this.lastAccessToken = accessToken;
    json(res, 200, { id_token: idToken, access_token: accessToken, token_type: "Bearer", expires_in: 300 });
  }

  private userinfo(req: IncomingMessage, res: ServerResponse): void {
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    this.userinfoCalls.push(token);
    if (this.userinfoDown) return json(res, 503, { error: "temporarily_unavailable" });
    const subject = this.accessTokens.get(token);
    if (!subject) return json(res, 401, { error: "invalid_token" });
    json(res, 200, { sub: subject, groups: this.groups[subject] ?? [] });
  }
}

/** Sends a JSON answer. */
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Sends a 302 redirect. */
function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { Location: location });
  res.end();
}
