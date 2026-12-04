-- The audit system of record, leases on client request ids, sign-ins in progress, and when an approver's groups
-- were last confirmed by the identity provider.

-- A claim on a client request id is held under a lease. Every attempt's correlation id is kept, so an attempt that
-- takes over an expired claim can look downstream for a write any earlier attempt made.
ALTER TABLE idempotency_keys
  ADD COLUMN lease_owner text,
  ADD COLUMN lease_until bigint,
  ADD COLUMN correlations jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE approver_sessions ADD COLUMN groups_checked_at bigint;
UPDATE approver_sessions SET groups_checked_at = created_at;
ALTER TABLE approver_sessions ALTER COLUMN groups_checked_at SET NOT NULL;

-- Keyed by the SHA-256 of the state value; the verifier and nonce are sealed under a key derived from the state, which
-- only the browser and the identity provider see. A row is taken out once, by DELETE ... RETURNING.
CREATE TABLE pending_logins (
  state_hash text PRIMARY KEY,
  sealed     text NOT NULL,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL
);

-- The audit log. One row per record, in chain order; seq is the record's own sequence number, so two writers can
-- never store the same position. Rows are never changed or removed: a trigger refuses it whoever asks, and the
-- application role is given no right to try.
CREATE TABLE audit_log (
  seq       bigint PRIMARY KEY CHECK (seq > 0),
  line      text NOT NULL,
  stored_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION audit_log_refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is not allowed', TG_OP USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_refuse_change();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_log_refuse_change();

REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC;

-- The role the gateway's own database login should be a member of. Creating it needs CREATEROLE; without that the
-- migration carries on and the role must be made by hand (see the README).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aag_app') THEN
    BEGIN
      CREATE ROLE aag_app NOLOGIN;
    EXCEPTION WHEN insufficient_privilege OR duplicate_object OR unique_violation THEN
      NULL;
    END;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aag_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON proposals, limit_buckets, limit_daily, idempotency_keys, signin_failures, approver_sessions, pending_logins TO aag_app;
    GRANT SELECT ON schema_migrations TO aag_app;
    GRANT SELECT, INSERT ON audit_log TO aag_app;
    REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM aag_app;
  END IF;
END
$$;
