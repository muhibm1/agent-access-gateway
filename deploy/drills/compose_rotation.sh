#!/usr/bin/env bash
# Rotation drill on the local compose stack: rotates the audit key, both client secrets and the gateway's database
# password with deploy/compose/rotate-secret.sh, recreates the gateway and the page, proves an approval end to end,
# and records what the audit chain check says about a chain that now spans two keys. Never prints a secret.
#   deploy/drills/compose_rotation.sh docs/deploy/2026-12-04-compose/rotation.txt
set -uo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:?output file}"
dc=(docker compose -f "$here/compose/docker-compose.yml")
{
  echo "## before: audit table check"
  "${dc[@]}" exec -T gateway node /app/tools/audit-trail.mjs verify db
  for n in audit.key gateway-client-secret approver-client-secret gateway-db-app-password; do
    echo "## rotate $n"
    "$here/compose/rotate-secret.sh" "$n"
  done
  echo "## recreate gateway and approver"
  "${dc[@]}" up -d --force-recreate --wait gateway approver 2>&1 | tail -2
  echo "## approval proof after rotation (page sign-in with the new client secret, token exchange, new database password)"
  "${dc[@]}" run --rm -T client prove-approval | python3 -c 'import json,sys;j=json.load(sys.stdin);print("passed",j["passed"],"failed",j["failed"])'
  echo "## audit table check with the new key only (expect a failure: the chain now spans two keys)"
  "${dc[@]}" exec -T gateway node /app/tools/audit-trail.mjs verify db
  echo "## audit table check across the rotation, with the retired key and the new key, oldest first (expect ok)"
  retired=""
  for key in "$here"/compose/.local/secrets/audit.key.retired-*; do
    if [ -e "$key" ] && { [ -z "$retired" ] || [ "$key" -nt "$here/compose/.local/secrets/$retired" ]; }; then retired="${key##*/}"; fi
  done
  "${dc[@]}" run --rm -T --no-deps -v "$here/compose/.local/secrets/$retired:/run/keys/retired.key:ro" --entrypoint node gateway \
    /app/tools/audit-trail.mjs verify-keys db /run/keys/retired.key /run/secrets/aag/audit.key
} > "$out" 2>&1
cat "$out"
