-- The pause switch (kill switch). One row, name 'pause', read by every process on every call. While paused is true,
-- new tool calls and approval decisions are refused; work already running finishes. Every change is audited.
CREATE TABLE gateway_switches (
  name       text PRIMARY KEY CHECK (name = 'pause'),
  paused     boolean NOT NULL,
  reason     text,
  changed_by text,
  changed_at bigint
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aag_app') THEN
    GRANT SELECT, INSERT, UPDATE ON gateway_switches TO aag_app;
  END IF;
END
$$;
