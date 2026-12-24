#!/usr/bin/env bash
# Every check there is, in order. The last four need a BNB Chain node and a
# token that is trading on OpenFour:
#   BSC_RPC_URL=https://bsc-rpc.publicnode.com TOKEN=0x... scripts/check.sh
set -euo pipefail
cd "$(dirname "$0")/.."
step() { printf '\n== %s\n' "$1"; }
step 'format';            npx prettier --check . >/dev/null && echo ok
step 'types';             npx tsc -p . && npx tsc -p web && npx tsc -p relayer && echo ok
step 'contract tests';    forge test --no-match-contract ForkTest | tail -1
step 'library tests';     npx vitest run 2>&1 | grep -E 'Tests|FAIL' || true
step 'site build';        (cd web && npx vite build >/dev/null) && echo ok
if [ -z "${BSC_RPC_URL:-}" ] || [ -z "${TOKEN:-}" ]; then
  echo; echo 'BSC_RPC_URL and TOKEN are not set: the checks against live OpenFour were skipped.'
  exit 0
fi
step 'contract against live OpenFour'; forge test --match-contract ForkTest | tail -1
step 'end to end';        scripts/e2e.sh | tail -1
step 'relayer service';   scripts/relayer-test.sh | tail -1
step 'observer against a crowd'; scripts/observer-test.sh | tail -1
step 'site in a browser'; scripts/ui-test.sh | tail -1
