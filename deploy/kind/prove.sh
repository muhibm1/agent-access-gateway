#!/usr/bin/env bash
# Runs the proof on the kind cluster from the test client pod (the host cannot reach cluster addresses) and writes
# the evidence to a folder. The same scripted client as the compose proof: six real sign-ins at the in-cluster
# Keycloak, their calls through the gateway Service, token exchange, then the approval page end to end.
#   deploy/kind/prove.sh docs/deploy/2026-12-04-kind
# No token is ever written: only claims and results.
set -uo pipefail
out="$(cd "${1:?evidence folder}" && pwd)"
k=(kubectl --context "kind-${KIND_CLUSTER:-aag}" -n aag)
status=0
# The mock keeps its invented data in memory; restart it so earlier runs' test incidents do not count as leaks.
kubectl --context "kind-${KIND_CLUSTER:-aag}" -n aag-mock-servicenow rollout restart deploy/mock-servicenow >/dev/null
kubectl --context "kind-${KIND_CLUSTER:-aag}" -n aag-mock-servicenow rollout status deploy/mock-servicenow --timeout=180s >/dev/null
"${k[@]}" exec test-client -- node -e 'process.stdout.write(require("fs").readFileSync("/scripts/expected-visibility.json"))' > "$out/expected-visibility.json"
"${k[@]}" exec test-client -- node /scripts/aag-client.mjs prove /scripts/expected-visibility.json > "$out/prove.json" || status=$?
"${k[@]}" exec test-client -- node /scripts/aag-client.mjs prove-approval > "$out/prove-approval.json" || status=$?
for f in prove.json prove-approval.json; do
  python3 -c 'import json,sys;j=json.load(open(sys.argv[1]));print(sys.argv[1].split("/")[-1], "passed", j["passed"], "failed", j["failed"])' "$out/$f" || status=1
done
if grep -rlE 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' "$out"; then echo "a token-like string was found in the evidence" >&2; status=1; fi
exit "$status"
