-- Shared state for every gateway and approval page process that points at this database.
-- Times are milliseconds since the epoch, as the gateway's clock gives them.

CREATE TABLE proposals (
  id          text PRIMARY KEY,
  status      text NOT NULL,
  requester   text NOT NULL,
  expires_at  bigint NOT NULL,
  created_at  bigint NOT NULL,
  -- Who is applying the change and until when; another process may take over only after this time.
  lease_owner text,
  lease_until bigint,
  data        jsonb NOT NULL
);
CREATE INDEX proposals_status_expiry ON proposals (status, expires_at);

CREATE TABLE limit_buckets (
  key    text PRIMARY KEY,
  tokens double precision NOT NULL,
  at_ms  bigint NOT NULL
);

CREATE TABLE limit_daily (
  key   text NOT NULL,
  day   text NOT NULL,
  count integer NOT NULL,
  PRIMARY KEY (key, day)
);

-- A client request id is claimed before the write and completed after it; the outcome is what a repeat gets back.
CREATE TABLE idempotency_keys (
  key         text PRIMARY KEY,
  fingerprint text NOT NULL,
  state       text NOT NULL,
  outcome     jsonb,
  created_at  bigint NOT NULL
);

CREATE TABLE signin_failures (
  source       text PRIMARY KEY,
  window_start bigint NOT NULL,
  failures     integer NOT NULL,
  suppressed   integer NOT NULL
);

-- Keyed by the SHA-256 of the session id; the id itself is never stored. The identity provider's access token is
-- sealed with a key derived from the session id, so this table alone cannot be used to recover it.
CREATE TABLE approver_sessions (
  hash          text PRIMARY KEY,
  subject       text NOT NULL,
  groups        jsonb NOT NULL,
  auth_time     bigint NOT NULL,
  created_at    bigint NOT NULL,
  last_seen_at  bigint NOT NULL,
  csrf          text NOT NULL,
  sealed_token  text
);
