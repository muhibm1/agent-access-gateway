import { type Clock, systemClock } from "../clock.js";
import { CredentialCache, checkEndpoint, clientAuthFor, postForm, readIssuedToken, type TokenEndpointOptions } from "./oauth.js";
import { type CredentialRequest, type DownstreamCredential, type DownstreamIdentityProvider, IdentityError } from "./types.js";

export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

export interface TokenExchangeOptions extends TokenEndpointOptions {
  /** The audience to ask for: the ServiceNow resource the new token is for. */
  audience: string;
  scope?: string;
  /** Seconds before expiry at which a cached token stops being served. Default 30. */
  earlyExpirySeconds?: number;
  clock?: Clock;
}

/**
 * Path A: RFC 8693 token exchange. The person's inbound token goes to the identity provider's token endpoint as
 * the subject_token, and only there, and what comes back is a token for ServiceNow in that person's name. The
 * result is cached per person until shortly before it expires, and never served to anyone else.
 */
export class TokenExchangeProvider implements DownstreamIdentityProvider {
  private readonly endpoint: string;
  private readonly doFetch: typeof fetch;
  private readonly clock: Clock;
  private readonly cache: CredentialCache;
  private readonly inflight = new Map<string, Promise<DownstreamCredential>>();

  /** Checks the endpoint address and keeps the options. */
  constructor(private readonly o: TokenExchangeOptions) {
    this.endpoint = checkEndpoint(o.tokenEndpoint, o.allowInsecureHttp, "token endpoint");
    this.doFetch = o.fetch ?? fetch;
    this.clock = o.clock ?? systemClock;
    this.cache = new CredentialCache(o.earlyExpirySeconds ?? 30);
  }

  /** Returns the person's cached ServiceNow credential, or exchanges the inbound token for a new one. */
  async credentialFor(request: CredentialRequest): Promise<DownstreamCredential> {
    const { subject, inboundToken } = request;
    const cached = this.cache.get(subject, this.clock.now());
    if (cached) return cached;
    if (!inboundToken) throw new IdentityError("no_inbound_token", "There is no signed-in token to exchange for this person.");
    // Two calls for the same person at once share one exchange; calls for different people never do.
    const running = this.inflight.get(subject);
    if (running) return running;
    const p = this.exchange(subject, inboundToken).finally(() => { this.inflight.delete(subject); });
    this.inflight.set(subject, p);
    return p;
  }

  /** Drops the cached credential for one person. */
  forget(subject: string): void {
    this.cache.delete(subject);
  }

  private async exchange(subject: string, inboundToken: string): Promise<DownstreamCredential> {
    const form = new URLSearchParams();
    form.set("grant_type", TOKEN_EXCHANGE_GRANT);
    form.set("subject_token", inboundToken);
    form.set("subject_token_type", ACCESS_TOKEN_TYPE);
    form.set("requested_token_type", ACCESS_TOKEN_TYPE);
    form.set("audience", this.o.audience);
    if (this.o.scope) form.set("scope", this.o.scope);
    const headers = clientAuthFor(this.o, form);
    const json = await postForm(this.doFetch, this.endpoint, form, headers, this.o.timeoutMs ?? 10_000);
    const issued = readIssuedToken(json, subject, this.clock.now());
    return this.cache.put(issued, subject);
  }
}
