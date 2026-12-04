#!/usr/bin/env bash
# Builds the gateway image and the mock ServiceNow image from the last commit (not from unsaved work),
# plus the current deploy/ folder, so the image always matches a commit id.
#
#   deploy/build-image.sh [tag]          tag defaults to the short commit id
#
# Environment:
#   BUILD_CA   path to an extra certificate authority for npm downloads behind a TLS-inspecting proxy
#   BUILD_REF  commit to build (default HEAD)
#   WORKTREE=1 build the working tree as it is instead of a commit (for trying unsaved changes)
#
# Uses the classic builder with host networking, which works where BuildKit is unavailable.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
ref="${BUILD_REF:-HEAD}"
commit="$(git -C "$repo" rev-parse --short "$ref")"
tag="${1:-$commit}"
ctx="$(mktemp -d)"
trap 'rm -rf "$ctx"' EXIT

if [ "${WORKTREE:-0}" = "1" ]; then
  tar -C "$repo" --exclude=node_modules --exclude=dist --exclude=.git -cf - . | tar -C "$ctx" -xf -
  commit="$commit-worktree"
else
  git -C "$repo" archive "$ref" | tar -C "$ctx" -xf -
  rm -rf "$ctx/deploy"
  tar -C "$repo" -cf - deploy | tar -C "$ctx" -xf -
fi
mkdir -p "$ctx/deploy/build-ca"
if [ -n "${BUILD_CA:-}" ]; then cp "$BUILD_CA" "$ctx/deploy/build-ca/ca.crt"; fi

proxy_args=()
for v in HTTPS_PROXY https_proxy NO_PROXY no_proxy; do
  if [ -n "${!v:-}" ]; then proxy_args+=(--build-arg "$v=${!v}"); fi
done

export DOCKER_BUILDKIT=0
docker build --network host "${proxy_args[@]}" --label "org.opencontainers.image.revision=$commit" \
  --target runtime -f "$ctx/deploy/Dockerfile" -t "agent-access-gateway:$tag" "$ctx"
docker build --network host "${proxy_args[@]}" --label "org.opencontainers.image.revision=$commit" \
  --target mock-servicenow -f "$ctx/deploy/Dockerfile" -t "aag-mock-servicenow:$tag" "$ctx"
echo "built agent-access-gateway:$tag and aag-mock-servicenow:$tag from $commit"
