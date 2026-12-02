import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";

/**
 * Carries the verified inbound token for the length of one request, for the identity provider and nothing else.
 * The token lives only inside a closure held by this module's async context: it is not a property of any object, so
 * it cannot be serialised, logged, audited or passed in tool arguments, and it is gone when the request ends. It is
 * handed out only for the person the request was verified for.
 */
class InboundContext {
  constructor(readonly subject: string, private readonly use: () => string) {}

  /** Gives the token, but only when asked for the person this request belongs to. */
  tokenFor(subject: string): string | undefined {
    return subject === this.subject ? this.use() : undefined;
  }

  /** Never reveals anything beyond the fact that a token is held. */
  toJSON(): string { return "[inbound token]"; }

  /** Keeps the token out of console output and string conversion. */
  [inspect.custom](): string { return "[inbound token]"; }

  /** Same, for string conversion. */
  toString(): string { return "[inbound token]"; }
}

const store = new AsyncLocalStorage<InboundContext>();

/** Runs a function with the person's verified inbound token available, through inboundTokenFor, to code running inside it. */
export function runWithInbound<T>(subject: string, token: string, fn: () => T): T {
  return store.run(new InboundContext(subject, () => token), fn);
}

/** Returns the inbound token of the request now running, only if it is for this person. Used by the identity provider adapter. */
export function inboundTokenFor(subject: string): string | undefined {
  return store.getStore()?.tokenFor(subject);
}
