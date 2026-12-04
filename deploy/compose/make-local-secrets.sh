#!/usr/bin/env bash
# Creates everything secret the local compose stack needs, in deploy/compose/.local/ (git-ignored):
#   tls/ca.crt, tls/ca.key                 a local test certificate authority (trusted only by this stack)
#   tls/keycloak.{crt,key}                 the identity provider's https certificate (name: keycloak)
#   tls/mock-servicenow.{crt,key}          the mock ServiceNow's https certificate (name: mock-servicenow)
#   secrets/audit.key                      the audit chain key (32 random bytes, hex)
#   secrets/link.key                       the token encryption key for linked accounts (32 random bytes, hex)
#   secrets/gateway-client-secret          the gateway's client secret at the identity provider
#   secrets/approver-client-secret         the approver page's client secret at the identity provider
#   secrets/postgres-password              the identity provider's database password
#   secrets/gateway-db-owner-password*     the gateway database's owner login (used only to apply migrations)
#   secrets/gateway-db-app-password*       the login the gateway and the approval page use (see db_login below)
#   keycloak.env                           the identity provider's own settings (admin password, client secrets)
#
# Every value is random and made on this machine. Run it once; run it with --force to start over
# (this changes every secret, so recreate the whole stack afterwards).
#
# File owners: the gateway image runs as user 10001 and Keycloak as user 1000. The gateway refuses a secret
# file that other users can read, so each file is mode 0400 and owned by the user that reads it.
set -euo pipefail
# Every file and folder made here is born readable by its owner only; without this each secret is readable by every
# local user (umask 022) from the moment it is written until the chmod near the end. Certificates are opened up below.
umask 077
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/.local"

# The gateway's own database has two logins, each with its own password:
#   aag          the owner; only the one-off migration step uses it
#   aag_gateway  what the gateway and the approval page use; a member of aag_app, so it cannot change audit rows
# Each password is kept three ways, because each reader must own its own file:
#   <name>          for the gateway image (user 10001)
#   <name>.server   for the database server's first start (user 999)
#   <name>.pgpass   the same, in the Postgres client's password file format (user 10001). Workaround, found
#                   2026-12-04: the gateway reads GATEWAY_DATABASE_PASSWORD_FILE but the Postgres client library
#                   lets the empty password in GATEWAY_DATABASE_URL win over it, so the password never reaches the
#                   server. The library also reads the standard password file named by PGPASSFILE (a path, not a
#                   secret), so the stack mounts this file too. Remove it once the gateway passes its password.
db_login() {
  local name="$1" login="$2" value
  value="$(openssl rand -hex 24)"
  printf '%s\n' "$value" > "$out/secrets/$name"
  printf '%s\n' "$value" > "$out/secrets/$name.server"
  printf '*:*:aag:%s:%s\n' "$login" "$value" > "$out/secrets/$name.pgpass"
  chmod 0400 "$out/secrets/$name" "$out/secrets/$name.server" "$out/secrets/$name.pgpass"
  chown 10001:10001 "$out/secrets/$name" "$out/secrets/$name.pgpass"
  chown 999:999 "$out/secrets/$name.server"
}
db_logins() {
  db_login gateway-db-owner-password aag
  db_login gateway-db-app-password aag_gateway
}

if [ -d "$out" ] && [ "${1:-}" != "--force" ]; then
  if [ ! -f "$out/secrets/gateway-db-app-password.pgpass" ]; then
    db_logins
    echo "added the gateway database logins to $out"
    exit 0
  fi
  echo "$out already exists; keeping it. Pass --force to make new secrets."
  exit 0
fi
rm -rf "$out"
mkdir -p "$out/tls" "$out/secrets"
cd "$out"

rand() { openssl rand -hex "$1"; }

openssl req -x509 -newkey rsa:3072 -nodes -days 30 -subj "/CN=AAG local test CA" \
  -keyout tls/ca.key -out tls/ca.crt 2>/dev/null
cert() {
  local name="$1"
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$name" -keyout "tls/$name.key" -out "tls/$name.csr" 2>/dev/null
  local ns="$2"
  # Names it answers to: the compose service name, and its Service name in the kind cluster's namespace.
  printf 'subjectAltName=DNS:%s,DNS:%s.%s.svc,DNS:%s.%s.svc.cluster.local,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' \
    "$name" "$name" "$ns" "$name" "$ns" > "tls/$name.ext"
  openssl x509 -req -in "tls/$name.csr" -CA tls/ca.crt -CAkey tls/ca.key -CAcreateserial -days 30 \
    -extfile "tls/$name.ext" -out "tls/$name.crt" 2>/dev/null
  rm -f "tls/$name.csr" "tls/$name.ext"
}
cert keycloak aag-identity
cert mock-servicenow aag-mock-servicenow

rand 32 > secrets/audit.key
rand 32 > secrets/link.key
rand 24 > secrets/gateway-client-secret
rand 24 > secrets/approver-client-secret
rand 24 > secrets/postgres-password

{
  echo "KC_BOOTSTRAP_ADMIN_USERNAME=admin"
  echo "KC_BOOTSTRAP_ADMIN_PASSWORD=$(rand 16)"
  echo "KC_DB_PASSWORD=$(cat secrets/postgres-password)"
  echo "AAG_GATEWAY_CLIENT_SECRET=$(cat secrets/gateway-client-secret)"
  echo "AAG_APPROVER_CLIENT_SECRET=$(cat secrets/approver-client-secret)"
} > keycloak.env

chmod 0444 tls/ca.crt tls/*.crt
chmod 0400 tls/ca.key tls/*.key secrets/* keycloak.env
chown 1000:1000 tls/keycloak.key
chown 10001:10001 tls/mock-servicenow.key secrets/audit.key secrets/link.key secrets/gateway-client-secret secrets/approver-client-secret
# The official Postgres image reads POSTGRES_PASSWORD_FILE again after it drops to its own user (uid 999).
chown 999:999 secrets/postgres-password
db_logins
echo "made local test secrets in $out"
