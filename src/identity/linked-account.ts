import { type Clock, systemClock } from "../clock.js";
import type { LinkStore } from "./linkstore.js";
import { CredentialCache, checkEndpoint, clientAuthFor, postForm, readIssuedToken, type TokenEndpointOptions } from "./oauth.js";
import { type CredentialRequest, type DownstreamCredential, type DownstreamIdentityProvider, IdentityError } from "./types.js";

export interface LinkedAccountOptions extends TokenEndpointOptions {
  store: LinkStore;
  /** Where to send a revocation (RFC 7009). Without it, revoke only removes the local copy. */
  revocationEndpoint?: string;
  scope?: string;
  /** Seconds before expiry at which a cached token stops being served. Default 30. */
  earlyExpirySeconds?: number;
  clock?: Clock;
}

/**
 * Path B: each person links their own ServiceNow account once, and the gateway keeps that person's refresh token,
 * encrypted. To act as the person it trades the refresh token for a short lived access token at the configured
 * token endpoint. A refresh token that rotates is stored again before the new access token is used. A link can be revoked.
 */
export class LinkedAccountProvider implements DownstreamIdentityProvider {
  private readonly endpoint: string;
  private readonly revocation: string | undefined;
  private readonly doFetch: typeof fetch;
  private readonly clock: Clock;
  private readonly cache: CredentialCache;
  private readonly inflight = new Map<string, Promise<DownstreamCredential>>();

  /** Checks the endpoint addresses and keeps the options. */
  constructor(private readonly o: LinkedAccountOptions) {
    this.endpoint = checkEndpoint(o.tokenEndpoint, o.allowInsecureHttp, "token endpoint");
    this.revocation = o.revocationEndpoint ? checkEndpoint(o.revocationEndpoint, o.allowInsecureHttp, "revocation endpoint") : undefined;
    this.doFetch = o.fetch ?? fetch;
    this.clock = o.clock ?? systemClock;
    this.cache = new CredentialCache(o.earlyExpirySeconds ?? 30);
  }

  /** Records the refresh token a person got when they linked their account, replacing any earlier link. */
  async link(subject: string, refreshToken: string): Promise<void> {
    this.cache.delete(subject);
    await this.o.store.put(subject, refreshToken);
  }

  /** Says whether the person has a stored link. */
  async isLinked(subject: string): Promise<boolean> {
    return (await this.o.store.get(subject)) !== undefined;
  }

  /** Returns the person's cached access token, or refreshes it from their stored refresh token. */
  async credentialFor(request: CredentialRequest): Promise<DownstreamCredential> {
    const { subject } = request;
    const cached = this.cache.get(subject, this.clock.now());
    if (cached) return cached;
    // Refresh tokens rotate, so two refreshes for one person must never run at once.
    const running = this.inflight.get(subject);
    if (running) return running;
    const p = this.refresh(subject).finally(() => { this.inflight.delete(subject); });
    this.inflight.set(subject, p);
    return p;
  }

  /** Drops the cached access token for one person, keeping the link. */
  forget(subject: string): void {
    this.cache.delete(subject);
  }

  /**
   * Removes the person's link. The local copy and the cached token are removed first, so the gateway can no longer
   * act as the person whatever happens next. Then the identity provider is told to revoke the refresh token. If
   * that call fails, an IdentityError says so and the token must be revoked at the identity provider by hand.
   * Returns false when the person had no link.
   */
  async revoke(subject: string): Promise<boolean> {
    this.cache.delete(subject);
    const refresh = await this.o.store.get(subject);
    if (refresh === undefined) return false;
    await this.o.store.delete(subject);
    if (!this.revocation) return true;
    const form = new URLSearchParams();
    form.set("token", refresh);
    form.set("token_type_hint", "refresh_token");
    const headers = clientAuthFor(this.o, form);
    try {
      await postForm(this.doFetch, this.revocation, form, headers, this.o.timeoutMs ?? 10_000);
    } catch {
      throw new IdentityError("revoke_incomplete", "The link was removed here, but the identity provider did not confirm the revocation.");
    }
    return true;
  }

  private async refresh(subject: string): Promise<DownstreamCredential> {
    const refresh = await this.o.store.get(subject);
    if (refresh === undefined) throw new IdentityError("not_linked", "This person has not linked a ServiceNow account.");
    const form = new URLSearchParams();
    form.set("grant_type", "refresh_token");
    form.set("refresh_token", refresh);
    if (this.o.scope) form.set("scope", this.o.scope);
    const headers = clientAuthFor(this.o, form);
    const json = await postForm(this.doFetch, this.endpoint, form, headers, this.o.timeoutMs ?? 10_000);
    const issued = readIssuedToken(json, subject, this.clock.now());
    // Keep the new refresh token before using the new access token: the old one may already be spent.
    if (issued.refreshToken !== undefined && issued.refreshToken !== refresh) await this.o.store.put(subject, issued.refreshToken);
    return this.cache.put(issued, subject);
  }
}
