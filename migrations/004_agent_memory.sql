-- The agents' notes, kept only when memory is turned on. One row, name 'memory': the notes, the record fields each
-- note line was built from, what each person's agent was recently shown, the hashed identifiers of erased people and
-- the erasure certificates. Every change locks the row for its transaction.
CREATE TABLE gateway_memory (
  name  text PRIMARY KEY CHECK (name = 'memory'),
  state jsonb NOT NULL
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aag_app') THEN
    GRANT SELECT, INSERT, UPDATE ON gateway_memory TO aag_app;
  END IF;
END
$$;
