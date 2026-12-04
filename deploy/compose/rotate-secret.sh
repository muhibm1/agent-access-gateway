#!/usr/bin/env bash
# Replaces one secret of the local compose stack with a new random value, everywhere it is used, and keeps the old
# file next to it as <name>.retired-<time> (delete it when you no longer need it). Never prints a secret.
#   deploy/compose/rotate-secret.sh audit.key               the audit chain key (see the warning below)
#   deploy/compose/rotate-secret.sh link.key                the token encryption key for linked accounts
#   deploy/compose/rotate-secret.sh gateway-client-secret   the gateway's client secret, also changed at Keycloak
#   deploy/compose/rotate-secret.sh approver-client-secret  the approval page's client secret, also changed at Keycloak
#   deploy/compose/rotate-secret.sh gateway-db-app-password the gateway's database login, also changed in Postgres
# Then restart what reads it:
#   docker compose -f deploy/compose/docker-compose.yml up -d --force-recreate gateway approver
#
# audit.key: the audit chain is checked with one key from start to end, and the audit_log table cannot be emptied
# (by design). After a rotation, records made with the new key fail the check under the old key, and the other
# way round. Keep the retired key: you need it to check the older part (docs/runbook.md, part 6).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
s="$here/.local/secrets"
name="${1:?which secret}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dc=(docker compose -f "$here/docker-compose.yml")

new_file() {
  # new_file <name> <bytes> <owner>: writes a new random hex value, keeping the old file.
  local f="$s/$1"
  [ -f "$f" ] && mv "$f" "$f.retired-$stamp"
  openssl rand -hex "$2" > "$f"
  chmod 0400 "$f"
  chown "$3" "$f"
}

keycloak_client_secret() {
  # keycloak_client_secret <client id> <secret file> <keycloak.env name>: sets the client's secret at Keycloak
  # through its admin API.
  local client="$1" file="$2" var="$3" admin_pw token id
  admin_pw="$(grep '^KC_BOOTSTRAP_ADMIN_PASSWORD=' "$here/.local/keycloak.env" | cut -d= -f2-)"
  local kc=https://127.0.0.1:8443
  token="$(curl -sf --cacert "$here/.local/tls/ca.crt" -d grant_type=password -d client_id=admin-cli -d username=admin \
    --data-urlencode "password=$admin_pw" "$kc/realms/master/protocol/openid-connect/token" | python3 -c 'import json,sys;print(json.load(sys.stdin)["access_token"])')"
  id="$(curl -sf --cacert "$here/.local/tls/ca.crt" -H "Authorization: Bearer $token" "$kc/admin/realms/aag/clients?clientId=$client" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')"
  python3 -c 'import json,sys;print(json.dumps({"secret": open(sys.argv[1]).read().strip()}))' "$file" |
    curl -sf --cacert "$here/.local/tls/ca.crt" -X PUT -H "Authorization: Bearer $token" -H "Content-Type: application/json" \
      --data-binary @- "$kc/admin/realms/aag/clients/$id" -o /dev/null
  # Keep keycloak.env in step, so a fresh import later uses the same value.
  python3 -c '
import sys
env, var, file = sys.argv[1:]
value = open(file).read().strip()
lines = [l for l in open(env).read().splitlines() if not l.startswith(var + "=")]
lines.append(f"{var}={value}")
open(env, "w").write("\n".join(lines) + "\n")
' "$here/.local/keycloak.env" "$var" "$file"
  echo "changed the secret of client $client at Keycloak"
}

case "$name" in
  audit.key|link.key)
    new_file "$name" 32 10001:10001 ;;
  gateway-client-secret)
    new_file "$name" 24 10001:10001
    keycloak_client_secret agent-access-gateway "$s/$name" AAG_GATEWAY_CLIENT_SECRET ;;
  approver-client-secret)
    new_file "$name" 24 10001:10001
    keycloak_client_secret aag-approver "$s/$name" AAG_APPROVER_CLIENT_SECRET ;;
  gateway-db-app-password)
    for f in "$name" "$name.server" "$name.pgpass"; do [ -f "$s/$f" ] && mv "$s/$f" "$s/$f.retired-$stamp"; done
    value="$(openssl rand -hex 24)"
    printf '%s\n' "$value" > "$s/$name"
    printf '%s\n' "$value" > "$s/$name.server"
    printf '*:*:aag:aag_gateway:%s\n' "$value" > "$s/$name.pgpass"
    chmod 0400 "$s/$name" "$s/$name.server" "$s/$name.pgpass"
    chown 10001:10001 "$s/$name" "$s/$name.pgpass"
    chown 999:999 "$s/$name.server"
    # Sent to psql on its standard input, never on a command line.
    printf "ALTER ROLE aag_gateway PASSWORD '%s';\n" "$value" | "${dc[@]}" exec -T gateway-db psql -q -v ON_ERROR_STOP=1 -U aag -d aag
    echo "changed the aag_gateway password in Postgres" ;;
  *)
    echo "unknown secret: $name" >&2
    exit 2 ;;
esac
echo "rotated $name (old file kept as $name.retired-$stamp)"
