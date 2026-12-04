#!/usr/bin/env bash
# Runs the compose proof against a running stack and writes the evidence to a folder:
#   deploy/compose/prove.sh docs/deploy/2026-12-04-compose
# What it records: the image versions, what the mock says each person may see, a real sign-in for six people,
# their tool calls through the gateway, token exchange at Keycloak, which tokens reached the mock ServiceNow,
# the audit chain check (table and exported file), that audit rows cannot be changed, and the shipped copy. No token is ever written: only claims.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$(cd "${1:?evidence folder}" && pwd)"
dc=(docker compose -f "$here/docker-compose.yml")

"${dc[@]}" ps --format 'table {{.Service}}\t{{.Image}}\t{{.Status}}' > "$out/services.txt"
"${dc[@]}" images --format json > "$out/images.json" 2>/dev/null || true
docker run --rm --read-only --tmpfs /tmp --entrypoint node "aag-mock-servicenow:${AAG_TAG:-dev}" \
  /src/node_modules/tsx/dist/cli.mjs /src/deploy/mock-servicenow/expected.ts > "$out/expected-visibility.json"

status=0
"${dc[@]}" run --rm -T -v "$out:/evidence:ro" client prove /evidence/expected-visibility.json > "$out/prove.json" || status=$?

# The approval page: a change asked for, approved by a second person on the page after a real sign-in, applied once.
"${dc[@]}" run --rm -T client prove-approval > "$out/prove-approval.json" || status=$?
# The page process writes to the same audit table and file as the gateway; check the chain from its side too.
"${dc[@]}" exec -T approver node /app/tools/audit-trail.mjs verify /var/lib/agent-access-gateway/audit/audit.jsonl > "$out/audit-verify-approver.json" || status=$?

# Which tokens reached the mock ServiceNow: every accepted one must name the person and come from the gateway's exchange.
"${dc[@]}" logs --no-log-prefix mock-servicenow 2>&1 | grep '"event":"token_' | sort | uniq -c > "$out/mock-servicenow-tokens.txt" || true
"${dc[@]}" logs --no-log-prefix gateway > "$out/gateway.log" 2>&1 || true
"${dc[@]}" logs --no-log-prefix approver > "$out/approver.log" 2>&1 || true

sleep 3
# The system of record: the audit_log table in the gateway's database.
"${dc[@]}" exec -T gateway node /app/tools/audit-trail.mjs verify db > "$out/audit-verify-table.json" || status=$?
# Nobody may change or remove an audit row: not the gateway's own login, and not the database owner either.
"${dc[@]}" exec -T gateway node /app/tools/audit-trail.mjs try-change db > "$out/audit-table-protection.json" || status=$?
"${dc[@]}" run --rm -T --no-deps --entrypoint node migrate /app/tools/audit-trail.mjs try-change db >> "$out/audit-table-protection.json" || status=$?
# The exported copy in the audit file, read by the log collector.
"${dc[@]}" exec -T gateway node /app/tools/audit-trail.mjs verify /var/lib/agent-access-gateway/audit/audit.jsonl > "$out/audit-verify.json" || status=$?
# The same check against the last anchor the gateway published to its log stream: this also catches a cut at the end.
anchor="$(grep '"event":"audit_anchor"' "$out/gateway.log" | tail -1 | sed -E 's/.*"records":([0-9]+),"head":"([0-9a-f]+)".*/\1 \2/')"
# shellcheck disable=SC2086
"${dc[@]}" exec -T gateway node /app/tools/audit-trail.mjs verify /var/lib/agent-access-gateway/audit/audit.jsonl $anchor > "$out/audit-verify-anchor.json" || status=$?
"${dc[@]}" exec -T gateway node /app/tools/audit-trail.mjs summary /var/lib/agent-access-gateway/audit/audit.jsonl > "$out/audit-summary.json"
local_lines="$("${dc[@]}" exec -T gateway sh -c 'wc -l < /var/lib/agent-access-gateway/audit/audit.jsonl')"
shipped_lines="$("${dc[@]}" run --rm -T --entrypoint sh client -c 'cat /shipped/audit-shipped.jsonl 2>/dev/null | wc -l')"
echo "{\"audit_lines_local\": $local_lines, \"audit_lines_shipped\": $shipped_lines}" > "$out/audit-shipped.json"

# A token must never appear in anything recorded.
if grep -rlE 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' "$out"; then echo "a token-like string was found in the evidence" >&2; status=1; fi
echo "evidence written to $out (status $status)"
exit "$status"
