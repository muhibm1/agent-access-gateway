#!/usr/bin/env bash
# Runs this repository's own checks in one command (the pipeline adds more, see the README) and stops at the first failure:
# install from the lock file, type check (source and tests), the test suite, and the dependency audit.
# The Postgres tests need a local Postgres; see test/global-setup-pg.ts for how one is found.
set -euo pipefail
cd "$(dirname "$0")/.."
echo "== install (npm ci)"
npm ci --no-audit --no-fund
echo "== typecheck"
npm run -s typecheck
echo "== tests"
npm test --silent
echo "== audit (high and above)"
npm audit --audit-level=high
echo "== all checks passed"
