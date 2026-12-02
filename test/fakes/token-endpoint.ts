import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, type JWTVerifyGetKey, SignJWT } from "jose";
import type { ManualClock } from "../../src/clock.js";

/** One request as the token endpoint saw it. */
export interface RecordedForm {
  path: string;
  authorization: string | undefined;
  form: Record<string, string>;
  raw: string;
}

export interface FakeIdpOptions {
  clock: ManualClock;
  clientId: string;
  clientSecret: string;
  /** The audience a token exchange must ask for: the ServiceNow resource. */
  resource: string;
  /** How the endpoint checks the subject_token it is given. */
  inbound: { keys: JWTVerifyGetKey; issuer: string; audience: string };
  /** Lifetime of access tokens it issues, in seconds. Default 300. */
  accessTtlSeconds?: number;
  /** Whether a refresh gives back a new refresh token and spends the old one. Default true. */
  rotate?: boolean;
}

const ISSUER = "https://idp.example.test/";

/**
 * A token endpoint run in process: RFC 8693 token exchange, refresh and revocation, signing its access tokens with
 * a key made for the test (jose). It records every request so tests can inspect exactly what was sent to it.
 */
export class FakeTokenEndpoint {
  readonly requests: RecordedForm[] = [];
  /** Failures to inject: the next requests answer with these statuses instead. */
  readonly failNext: number[] = [];
  /** Set to make revocation fail. */
  failRevocation = false;
  /** Count of access tokens issued per person. */
  readonly issuedFor = new Map<string, number>();
  accessTtlSeconds: number;
  url = "";
  private readonly refresh = new Map<string, string>();
  private server!: Server;
  private signKey!: CryptoKey;
  private verifyKeys!: JWTVerifyGetKey;
  private readonly rotate: boolean;

  private constructor(private readonly o: FakeIdpOptions) {
    this.accessTtlSeconds = o.accessTtlSeconds ?? 300;
    this.rotate = o.rotate ?? true;
  }

  /** Starts the endpoint on an ephemeral local port and makes its signing key. */
  static async start(o: FakeIdpOptions): Promise<FakeTokenEndpoint> {
    const f = new FakeTokenEndpoint(o);
    const pair = await generateKeyPair("ES256");
    f.signKey = pair.privateKey as CryptoKey;
    f.verifyKeys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: "idp-1", alg: "ES256", use: "sig" }] });
    f.server = createServer((req, res) => { void f.handle(req, res); });
    await new Promise<void>((resolve, reject) => { f.server.once("error", reject); f.server.listen(0, "127.0.0.1", resolve); });
    f.url = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
    return f;
  }

  /** The address of the token endpoint. */
  get tokenEndpoint(): string { return `${this.url}/token`; }

  /** The address of the revocation endpoint. */
  get revocationEndpoint(): string { return `${this.url}/revoke`; }

  /** Makes a first refresh token for a person, as if they had just linked their account. */
  enrol(subject: string): string {
    const t = `rt_${randomBytes(18).toString("base64url")}`;
    this.refresh.set(t, subject);
    return t;
  }

  /** Whether a refresh token is still good. */
  refreshTokenValid(token: string): boolean {
    return this.refresh.has(token);
  }

  /** Checks an access token this endpoint signed, for the ServiceNow audience, and returns the person it names. */
  async personOf(token: string): Promise<string | undefined> {
    try {
      const { payload } = await jwtVerify(token, this.verifyKeys, { issuer: ISSUER, audience: this.o.resource, currentDate: new Date(this.o.clock.now()) });
      return typeof payload.sub === "string" ? payload.sub : undefined;
    } catch {
      return undefined;
    }
  }

  /** Stops the server. */
  async close(): Promise<void> {
    await new Promise<void>((resolve) => { this.server.close(() => resolve()); this.server.closeAllConnections(); });
  }

  private async mint(subject: string): Promise<{ token: string; expiresIn: number }> {
    const now = Math.floor(this.o.clock.now() / 1000);
    this.issuedFor.set(subject, (this.issuedFor.get(subject) ?? 0) + 1);
    const token = await new SignJWT({ scope: "servicenow" })
      .setProtectedHeader({ alg: "ES256", kid: "idp-1" })
      .setSubject(subject).setIssuer(ISSUER).setAudience(this.o.resource)
      .setIssuedAt(now).setExpirationTime(now + this.accessTtlSeconds).setJti(randomBytes(8).toString("hex"))
      .sign(this.signKey);
    return { token, expiresIn: this.accessTtlSeconds };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const form = Object.fromEntries(new URLSearchParams(raw));
      this.requests.push({ path: req.url ?? "", authorization: req.headers.authorization, form, raw });
      const forced = this.failNext.shift();
      if (forced) return send(res, forced, { error: "server_error" });
      if (req.method !== "POST") return send(res, 405, { error: "invalid_request" });
      if (!this.clientOk(req.headers.authorization, form)) return send(res, 401, { error: "invalid_client" });
      if (req.url === "/revoke") {
        if (this.failRevocation) return send(res, 503, { error: "temporarily_unavailable" });
        this.refresh.delete(form.token ?? "");
        return send(res, 200, {});
      }
      if (req.url !== "/token") return send(res, 404, { error: "not_found" });
      if (form.grant_type === "urn:ietf:params:oauth:grant-type:token-exchange") return await this.exchange(res, form);
      if (form.grant_type === "refresh_token") return await this.refreshGrant(res, form);
      return send(res, 400, { error: "unsupported_grant_type" });
    } catch {
      if (!res.writableEnded) send(res, 500, { error: "server_error" });
    }
  }

  private clientOk(authorization: string | undefined, form: Record<string, string>): boolean {
    if (authorization?.startsWith("Basic ")) {
      const [id, secret] = Buffer.from(authorization.slice(6), "base64").toString("utf8").split(":");
      return decodeURIComponent(id ?? "") === this.o.clientId && decodeURIComponent(secret ?? "") === this.o.clientSecret;
    }
    return form.client_id === this.o.clientId && form.client_secret === this.o.clientSecret;
  }

  private async exchange(res: ServerResponse, form: Record<string, string>): Promise<void> {
    if (form.subject_token_type !== "urn:ietf:params:oauth:token-type:access_token" || form.audience !== this.o.resource) return send(res, 400, { error: "invalid_target" });
    let sub: string;
    try {
      const { payload } = await jwtVerify(form.subject_token ?? "", this.o.inbound.keys, { issuer: this.o.inbound.issuer, audience: this.o.inbound.audience, currentDate: new Date(this.o.clock.now()) });
      if (typeof payload.sub !== "string") throw new Error("no subject");
      sub = payload.sub;
    } catch {
      return send(res, 400, { error: "invalid_grant" });
    }
    const { token, expiresIn } = await this.mint(sub);
    send(res, 200, { access_token: token, issued_token_type: "urn:ietf:params:oauth:token-type:access_token", token_type: "Bearer", expires_in: expiresIn });
  }

  private async refreshGrant(res: ServerResponse, form: Record<string, string>): Promise<void> {
    const sub = this.refresh.get(form.refresh_token ?? "");
    if (!sub) return send(res, 400, { error: "invalid_grant" });
    const { token, expiresIn } = await this.mint(sub);
    const body: Record<string, unknown> = { access_token: token, token_type: "Bearer", expires_in: expiresIn };
    if (this.rotate) {
      this.refresh.delete(form.refresh_token!);
      body.refresh_token = this.enrol(sub);
    }
    send(res, 200, body);
  }
}

/** Sends a JSON reply. */
function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
