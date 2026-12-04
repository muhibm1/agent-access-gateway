import { ConfigError, Reader } from "../config.js";

/** Everything the approval page needs to start, typed. */
export interface ApproverSettings {
  /** The company identity provider's issuer, as it appears in ID tokens. */
  issuer: string;
  /** The approval page's own client id at the identity provider. Never the agents' or the gateway's. */
  clientId: string;
  /** Read from a file. */
  clientSecret: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** Asked for the approver's current groups before every approve. */
  userinfoEndpoint: string;
  jwksUrl: string;
  /** The https address people open; /callback under it is the redirect URI registered at the provider. */
  publicUrl: string;
  scope: string;
  port: number;
  host: string;
  reauthSeconds: number;
  idleSeconds: number;
  absoluteSeconds: number;
  groupsRecheckSeconds: number;
  /** Sign-ins one network address may start per minute. */
  loginStartsPerMinute?: number;
  /** The most sign-ins in progress kept at once, across every page process. */
  maxPendingLogins?: number;
}

/**
 * Reads the approval page's settings from the environment and its client secret from a file. Every address must be
 * https. Cookies are always Secure when started this way; only tests construct the listener with them off. All problems
 * are reported together, naming settings and never values.
 */
export function loadApproverConfig(env: NodeJS.ProcessEnv = process.env): ApproverSettings {
  const r = new Reader(env);
  if (env.APPROVER_CLIENT_SECRET) r.problems.push("APPROVER_CLIENT_SECRET is set in the environment. Secrets are read only from files: use APPROVER_CLIENT_SECRET_FILE and mount the secret as a file.");
  const issuer = r.https("APPROVER_OIDC_ISSUER", r.req("APPROVER_OIDC_ISSUER"));
  // "A different person" is decided by comparing the approver's subject with the requester's. Subjects from two issuers
  // are unrelated names, so the same person could approve their own change: both must come from the gateway's issuer.
  const gatewayIssuer = env.GATEWAY_ISSUER?.trim();
  if (issuer && gatewayIssuer && issuer !== gatewayIssuer) r.problems.push("APPROVER_OIDC_ISSUER must be the same as GATEWAY_ISSUER: approvers and the people who ask for changes must be named by the same identity provider, or the check that they are different people means nothing.");
  const clientId = r.req("APPROVER_CLIENT_ID");
  const clientSecret = r.secret("APPROVER_CLIENT_SECRET");
  const authorizationEndpoint = r.https("APPROVER_AUTHORIZATION_ENDPOINT", r.req("APPROVER_AUTHORIZATION_ENDPOINT"));
  const tokenEndpoint = r.https("APPROVER_TOKEN_ENDPOINT", r.req("APPROVER_TOKEN_ENDPOINT"));
  const userinfoEndpoint = r.https("APPROVER_USERINFO_ENDPOINT", r.req("APPROVER_USERINFO_ENDPOINT"));
  const jwksUrl = r.https("APPROVER_JWKS_URL", r.req("APPROVER_JWKS_URL"));
  const publicUrl = r.https("APPROVER_PUBLIC_URL", r.req("APPROVER_PUBLIC_URL"));
  const scope = r.opt("APPROVER_SCOPE") ?? "openid";
  if (!scope.split(/\s+/).includes("openid")) r.problems.push("APPROVER_SCOPE must include openid.");
  const port = r.int("APPROVER_PORT", 8788, 1, 65535);
  const host = r.opt("APPROVER_HOST") ?? "127.0.0.1";
  const reauthSeconds = r.int("APPROVER_REAUTH_SECONDS", 600, 0, 86_400);
  const idleSeconds = r.int("APPROVER_IDLE_SECONDS", 900, 60, 86_400);
  const absoluteSeconds = r.int("APPROVER_ABSOLUTE_SECONDS", 28_800, 60, 7 * 86_400);
  const groupsRecheckSeconds = r.int("APPROVER_GROUPS_RECHECK_SECONDS", 60, 0, 3600);
  const loginStartsPerMinute = r.int("APPROVER_LOGIN_STARTS_PER_MINUTE", 30, 1, 10_000);
  const maxPendingLogins = r.int("APPROVER_MAX_PENDING_LOGINS", 10_000, 1, 1_000_000);
  if (r.problems.length) throw new ConfigError(`The approval page cannot start:\n- ${r.problems.join("\n- ")}`);
  return { issuer, clientId, clientSecret, authorizationEndpoint, tokenEndpoint, userinfoEndpoint, jwksUrl, publicUrl, scope, port, host, reauthSeconds, idleSeconds, absoluteSeconds, groupsRecheckSeconds, loginStartsPerMinute, maxPendingLogins };
}
