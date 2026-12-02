import { type ActingIdentity, type DownstreamIdentity, type ServiceNowClient, ServiceNowError } from "../servicenow/client.js";

/** A person's own credential for ServiceNow: who they are, and the bearer token that proves it. */
export interface DownstreamCredential extends ActingIdentity {
  /** The bearer token ServiceNow accepts for this person. Not enumerable, so it never appears in JSON or logs by accident. */
  readonly bearerToken: string;
  /** When the token stops working, in milliseconds since the epoch, or null when unknown. */
  readonly expiresAt: number | null;
}

/** Why a credential could not be had. Messages never contain tokens or response bodies. */
export type IdentityFailure =
  | "no_inbound_token"
  | "refused"
  | "unavailable"
  | "invalid_response"
  | "subject_mismatch"
  | "not_linked"
  | "store_unreadable"
  | "revoke_incomplete";

/** Raised when no credential can be produced for a person. */
export class IdentityError extends Error {
  constructor(readonly code: IdentityFailure, message: string) {
    super(message);
    this.name = "IdentityError";
  }
}

/** What a provider needs to produce a credential. The inbound token is used only by token exchange, and only sent to the identity provider. */
export interface CredentialRequest {
  subject: string;
  inboundToken?: string;
}

/** Produces the credential to act as one person in ServiceNow. Implementations never share a credential between people. */
export interface DownstreamIdentityProvider {
  /** Returns a credential for this person, from cache when it is still good, or throws an IdentityError. */
  credentialFor(request: CredentialRequest): Promise<DownstreamCredential>;
  /** Drops anything remembered for this person so the next call starts fresh. */
  forget(subject: string): void;
}

/** Builds a credential whose token is hidden from enumeration, JSON and string conversion. */
export function makeCredential(subject: string, bearerToken: string, expiresAt: number | null): DownstreamCredential {
  const cred = { subject, expiresAt } as { subject: string; expiresAt: number | null; bearerToken?: string };
  Object.defineProperty(cred, "bearerToken", { value: bearerToken, enumerable: false, writable: false });
  Object.defineProperty(cred, "toJSON", { value: () => ({ subject, expiresAt }), enumerable: false });
  return Object.freeze(cred) as unknown as DownstreamCredential;
}

/** Makes a DownstreamIdentity out of a provider, turning identity failures into a 401 from ServiceNow's point of view. */
export class ProviderIdentity implements DownstreamIdentity {
  /** The optional callback supplies the inbound token for a person, for providers that exchange it. */
  constructor(private readonly provider: DownstreamIdentityProvider, private readonly inboundTokenFor?: (subject: string) => string | undefined) {}

  /** Returns the person's credential or throws a 401 ServiceNowError with a fixed message. */
  async forSubject(subject: string): Promise<ActingIdentity> {
    try {
      const inbound = this.inboundTokenFor?.(subject);
      return await this.provider.credentialFor({ subject, ...(inbound !== undefined ? { inboundToken: inbound } : {}) });
    } catch (e) {
      if (e instanceof IdentityError) throw new ServiceNowError(401, "No downstream identity for this person");
      throw e;
    }
  }
}

/** Joins a ServiceNow client and an identity source into the single object the gateway takes. */
export function composeServiceNow(client: ServiceNowClient, identity: DownstreamIdentity): ServiceNowClient & DownstreamIdentity {
  return {
    forSubject: (s) => identity.forSubject(s),
    query: (w, t, s) => client.query(w, t, s),
    get: (w, t, i) => client.get(w, t, i),
    create: (w, t, f, o) => client.create(w, t, f, o),
    update: (w, t, i, f, o) => client.update(w, t, i, f, o),
    findWriteByCorrelation: (w, c) => client.findWriteByCorrelation(w, c),
  };
}
