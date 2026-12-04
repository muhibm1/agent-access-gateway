#!/usr/bin/env bash
# Sets the aag_gateway login's password in the kind cluster's gateway database to the value in
# deploy/compose/.local/secrets/gateway-db-app-password (for example after deploy/compose/rotate-secret.sh
# gateway-db-app-password), then puts the same value in the Secret the pods read and restarts them.
# The password goes to psql on its standard input, never on a command line, and is never printed.
#   deploy/kind/set-db-app-password.sh
set -euo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
s="$repo/deploy/compose/.local/secrets"
k=(kubectl --context "kind-${KIND_CLUSTER:-aag}")
python3 -c 'import sys;print("ALTER ROLE aag_gateway PASSWORD %s;" % ("'"'"'" + open(sys.argv[1]).read().strip() + "'"'"'"))' "$s/gateway-db-app-password" |
  "${k[@]}" -n aag-data exec -i gateway-db-0 -- psql -q -v ON_ERROR_STOP=1 -U aag -d aag
"${k[@]}" -n aag-data create secret generic gateway-db \
  --from-file=gateway-db-owner-password="$s/gateway-db-owner-password.server" \
  --from-file=gateway-db-app-password="$s/gateway-db-app-password.server" --dry-run=client -o yaml | "${k[@]}" apply -f - >/dev/null
"${k[@]}" -n aag create secret generic aag-secrets \
  --from-file=audit.key="$s/audit.key" \
  --from-file=gateway-client-secret="$s/gateway-client-secret" \
  --from-file=approver-client-secret="$s/approver-client-secret" \
  --from-file=gateway-db-app-password="$s/gateway-db-app-password" \
  --from-file=gateway-db-app-password.pgpass="$s/gateway-db-app-password.pgpass" --dry-run=client -o yaml | "${k[@]}" apply -f - >/dev/null
"${k[@]}" -n aag rollout restart deploy/aag-gateway deploy/aag-approver
echo "set the aag_gateway password in the cluster's database and Secrets"
