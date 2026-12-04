#!/usr/bin/env bash
# Runs once, the first time the gateway's database starts with an empty data folder (the official Postgres image
# runs every script in /docker-entrypoint-initdb.d). It makes the login the gateway and the approval page use:
#   aag_app      a role with no login; the migrations grant it only what the gateway needs (on audit_log: read
#                and add, never change or remove)
#   aag_gateway  a login that is a member of aag_app and nothing else
# The owner login (aag, made by the image from POSTGRES_USER) is used only to apply migrations.
# The password is read from a mounted file and passed to the server inside the session, never on a command line.
set -euo pipefail
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\set pw `cat /run/secrets/aag/gateway-db-app-password`
SELECT 'CREATE ROLE aag_app NOLOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aag_app') \gexec
CREATE ROLE aag_gateway LOGIN PASSWORD :'pw' IN ROLE aag_app;
SQL
echo "made the aag_app role and the aag_gateway login"
