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
# Every file this script writes is born readable by its owner only; without this a new secret is readable by every
# local user (umask 022) between the moment it is written and the chmod that follows.
umask 077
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

scram_verifier() {
  # scram_verifier < password-file: prints the password's SCRAM-SHA-256 verifier (deploy/tools/scram-verifier.mjs),
  # with node on this machine if there is one, otherwise with the node in the gateway image.
  if command -v node > /dev/null; then
    node "$here/../tools/scram-verifier.mjs"
  else
    docker run --rm -i --network none --entrypoint node "agent-access-gateway:${AAG_TAG:-dev}" /app/tools/scram-verifier.mjs
  fi
}

keycloak_client_secret() {
  # keycloak_client_secret <client id> <secret file> <keycloak.env name>: sets the client's secret at Keycloak
  # through its admin API. The admin password and the admin token never go on a command line, where every local user
  # can read them in the process list: the password reaches curl on its standard input and the token in a header file
  # only this user can read.
  local client="$1" file="$2" var="$3" token id hdr
  local kc=https://127.0.0.1:8443
  hdr="$(mktemp)"
  token="$(grep '^KC_BOOTSTRAP_ADMIN_PASSWORD=' "$here/.local/keycloak.env" | cut -d= -f2- | tr -d '\n' |
    curl -sf --cacert "$here/.local/tls/ca.crt" -d grant_type=password -d client_id=admin-cli -d username=admin \
      --data-urlencode "password@-" "$kc/realms/master/protocol/openid-connect/token" | python3 -c 'import json,sys;print(json.load(sys.stdin)["access_token"])')" \
    || { rm -f "$hdr"; return 1; }
  printf 'Authorization: Bearer %s\n' "$token" > "$hdr"
  id="$(curl -sf --cacert "$here/.local/tls/ca.crt" -H "@$hdr" "$kc/admin/realms/aag/clients?clientId=$client" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')" \
    || { rm -f "$hdr"; return 1; }
  python3 -c 'import json,sys;print(json.dumps({"secret": open(sys.argv[1]).read().strip()}))' "$file" |
    curl -sf --cacert "$here/.local/tls/ca.crt" -X PUT -H "@$hdr" -H "Content-Type: application/json" \
      --data-binary @- "$kc/admin/realms/aag/clients/$id" -o /dev/null || { rm -f "$hdr"; return 1; }
  rm -f "$hdr"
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
    # Postgres gets a SCRAM-SHA-256 verifier, never the password itself (a statement with the password in clear can
    # land in the server's log). The verifier is made here, on this side, and sent to psql on its standard input.
    verifier="$(scram_verifier < "$s/$name")"
    printf "ALTER ROLE aag_gateway PASSWORD '%s';\n" "$verifier" | "${dc[@]}" exec -T gateway-db psql -q -v ON_ERROR_STOP=1 -U aag -d aag
    echo "changed the aag_gateway password in Postgres" ;;
  *)
    echo "unknown secret: $name" >&2
    exit 2 ;;
esac
echo "rotated $name (old file kept as $name.retired-$stamp)"
