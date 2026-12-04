#!/usr/bin/env bash
# Brings up the whole local proof on a kind cluster: cluster, images, secrets, manifests.
#   deploy/kind/up.sh            (needs: docker, kind, kubectl; images built by deploy/build-image.sh dev;
#                                 test secrets made by deploy/compose/make-local-secrets.sh)
# Every secret comes from deploy/compose/.local (made on this machine, git-ignored) and goes straight into a
# Kubernetes Secret; nothing secret is written anywhere else.
set -euo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
local_dir="$repo/deploy/compose/.local"
cluster="${KIND_CLUSTER:-aag}"
tag="${AAG_TAG:-dev}"
k=(kubectl --context "kind-$cluster")

# KIND_CNI=calico uses Calico instead of kind's own network plugin, so NetworkPolicy is enforced on hosts whose
# kernel lacks what kindnet needs (see kind-calico.yaml). Calico's images are loaded from the local Docker store:
# pull them first, for example from quay.io/calico, tagged as docker.io/calico/<name>:v3.29.1.
cni="${KIND_CNI:-kindnet}"
calico_manifest="${CALICO_MANIFEST:-https://raw.githubusercontent.com/projectcalico/calico/v3.29.1/manifests/calico.yaml}"
config="$repo/deploy/kind/kind.yaml"
if [ "$cni" = "calico" ]; then config="$repo/deploy/kind/kind-calico.yaml"; fi
if ! kind get clusters | grep -qx "$cluster"; then
  kind create cluster --name "$cluster" --image mirror.gcr.io/kindest/node:v1.31.2 --config "$config"
fi

# kind nodes cannot pull from the local Docker store, so each image is saved and loaded into the node.
images=()
if [ "$cni" = "calico" ]; then
  images+=("docker.io/calico/cni:v3.29.1" "docker.io/calico/node:v3.29.1" "docker.io/calico/kube-controllers:v3.29.1")
fi
images+=("agent-access-gateway:$tag" "aag-mock-servicenow:$tag" "quay.io/keycloak/keycloak:26.5.2"
        "mirror.gcr.io/library/postgres:16.4-bookworm")
archive_dir="$(mktemp -d)"
trap 'rm -rf "$archive_dir"' EXIT
for img in "${images[@]}"; do
  f="$archive_dir/$(echo "$img" | tr '/:@' '___').tar"
  docker save --platform linux/amd64 -o "$f" "$img"
  python3 "$repo/deploy/kind/strip-attestations.py" "$f"
  # Imported for one platform only. "kind load image-archive" imports with --all-platforms, which fails on images
  # pulled from a multi-platform index (only one platform's layers are present), and attached attestation
  # manifests break the import too (seen with Keycloak 26.5.2), so they are stripped first.
  docker exec -i "$cluster-control-plane" ctr --namespace=k8s.io images import --platform linux/amd64 --digests --snapshotter=overlayfs - < "$f"
done

if [ "$cni" = "calico" ]; then
  "${k[@]}" apply -f "$calico_manifest" >/dev/null
  "${k[@]}" -n kube-system rollout status ds/calico-node --timeout=300s
  "${k[@]}" wait --for=condition=Ready node --all --timeout=180s
fi

# Namespaces first, so the secrets have somewhere to go.
"${k[@]}" create namespace aag --dry-run=client -o yaml | "${k[@]}" apply -f -
"${k[@]}" create namespace aag-identity --dry-run=client -o yaml | "${k[@]}" apply -f -
"${k[@]}" create namespace aag-mock-servicenow --dry-run=client -o yaml | "${k[@]}" apply -f -
"${k[@]}" create namespace aag-data --dry-run=client -o yaml | "${k[@]}" apply -f -

apply_secret() { "${k[@]}" create "$@" --dry-run=client -o yaml | "${k[@]}" apply -f - >/dev/null; }
apply_secret secret generic aag-secrets -n aag \
  --from-file=audit.key="$local_dir/secrets/audit.key" \
  --from-file=gateway-client-secret="$local_dir/secrets/gateway-client-secret" \
  --from-file=approver-client-secret="$local_dir/secrets/approver-client-secret" \
  --from-file=gateway-db-app-password="$local_dir/secrets/gateway-db-app-password" \
  --from-file=gateway-db-app-password.pgpass="$local_dir/secrets/gateway-db-app-password.pgpass"
apply_secret secret generic aag-db-owner -n aag \
  --from-file=gateway-db-owner-password="$local_dir/secrets/gateway-db-owner-password" \
  --from-file=gateway-db-owner-password.pgpass="$local_dir/secrets/gateway-db-owner-password.pgpass"
apply_secret secret generic gateway-db -n aag-data \
  --from-file=gateway-db-owner-password="$local_dir/secrets/gateway-db-owner-password.server" \
  --from-file=gateway-db-app-password="$local_dir/secrets/gateway-db-app-password.server"
apply_secret configmap gateway-db-init -n aag-data --from-file=10-app-login.sh="$repo/deploy/compose/gateway-db-init/10-app-login.sh"
apply_secret secret generic postgres -n aag-identity --from-file=password="$local_dir/secrets/postgres-password"
apply_secret secret generic keycloak-env -n aag-identity --from-env-file="$local_dir/keycloak.env"
apply_secret secret tls keycloak-tls -n aag-identity --cert="$local_dir/tls/keycloak.crt" --key="$local_dir/tls/keycloak.key"
apply_secret secret tls mock-tls -n aag-mock-servicenow --cert="$local_dir/tls/mock-servicenow.crt" --key="$local_dir/tls/mock-servicenow.key"
for ns in aag aag-mock-servicenow; do
  apply_secret configmap aag-trust -n "$ns" --from-file=ca.crt="$local_dir/tls/ca.crt"
done
apply_secret configmap keycloak-realm -n aag-identity --from-file=aag-realm.json="$repo/deploy/compose/keycloak/aag-realm.json"
# The scripted client, and what the mock says each invented person may see (the proof compares against it).
docker run --rm --read-only --tmpfs /tmp --entrypoint node "aag-mock-servicenow:$tag" \
  /src/node_modules/tsx/dist/cli.mjs /src/deploy/mock-servicenow/expected.ts > "$archive_dir/expected-visibility.json"
apply_secret configmap aag-client-script -n aag --from-file=aag-client.mjs="$repo/deploy/compose/scripts/aag-client.mjs" \
  --from-file=expected-visibility.json="$archive_dir/expected-visibility.json"

# A Job cannot be changed once made: remove the last migration run, so this apply starts a new one.
"${k[@]}" -n aag delete job aag-migrate --ignore-not-found
"${k[@]}" apply -k "$repo/deploy/k8s/overlays/kind"
"${k[@]}" -n aag-identity rollout status statefulset/postgres --timeout=300s
"${k[@]}" -n aag-identity rollout status deploy/keycloak --timeout=600s
"${k[@]}" -n aag-mock-servicenow rollout status deploy/mock-servicenow --timeout=300s
"${k[@]}" -n aag-data rollout status statefulset/gateway-db --timeout=300s
"${k[@]}" -n aag wait --for=condition=complete job/aag-migrate --timeout=300s
"${k[@]}" -n aag rollout status deploy/aag-gateway --timeout=300s
"${k[@]}" -n aag rollout status deploy/aag-approver --timeout=300s
"${k[@]}" -n aag wait --for=condition=Ready pod/test-client --timeout=120s
"${k[@]}" -n aag get pods -o wide
