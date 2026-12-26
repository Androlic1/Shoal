#!/usr/bin/env bash
# Every check of one command, in order. The last five need a BNB Chain node
# and a token that is trading on OpenFour:
#   BSC_RPC_URL=https://bsc-rpc.publicnode.com TOKEN=0x... scripts/check.sh
#
# A step that fails prints the end of its output, the steps after it still
# run, and the command ends with a summary and a non-zero status. The steps
# that talk to a public node are tried a second time before they count as
# failed, because such a node now and then drops a request.
set -uo pipefail
cd "$(dirname "$0")/.."
log=$(mktemp)
trap 'rm -f "$log"' EXIT
failed=()

# run <name> <tries> <command...>
run() {
  local name=$1 tries=$2 n=1
  shift 2
  printf '\n== %s\n' "$name"
  while :; do
    if "$@" >"$log" 2>&1; then
      tail -n 1 "$log"
      return 0
    fi
    if [ "$n" -ge "$tries" ]; then break; fi
    # What failed, so that a second try that passes still leaves a trace of the first.
    grep -E '^(FAIL|not ok|Error)' "$log" | head -n 20 || true
    echo "did not pass, trying once more"
    n=$((n + 1))
  done
  grep -E '^(FAIL|not ok|Error)' "$log" | head -n 20 || true
  tail -n 30 "$log"
  echo "FAILED: $name"
  failed+=("$name")
}

format() { npx prettier --check . >/dev/null && echo ok; }
types() { npx tsc -p . && npx tsc -p web && npx tsc -p relayer && echo ok; }
library() {
  local out
  out=$(npx vitest run 2>&1) || { echo "$out"; return 1; }
  # The summary line, without colours; a reporter that prints none still passes.
  echo "$out" | sed 's/\x1b\[[0-9;]*m//g' | grep -E '^ *Tests' || echo ok
}
site() { (cd web && npx vite build >/dev/null) && echo ok; }

run 'format' 1 format
run 'types' 1 types
run 'contract tests' 1 forge test --no-match-contract ForkTest
run 'library tests' 1 library
run 'site build' 1 site

if [ -z "${BSC_RPC_URL:-}" ] || [ -z "${TOKEN:-}" ]; then
  echo
  echo 'BSC_RPC_URL and TOKEN are not set: the checks against live OpenFour were skipped.'
else
  run 'contract against live OpenFour' 2 forge test --match-contract ForkTest
  run 'end to end' 2 scripts/e2e.sh
  run 'relayer service' 2 scripts/relayer-test.sh
  run 'observer against a crowd' 2 scripts/observer-test.sh
  run 'site in a browser' 2 scripts/ui-test.sh
fi

echo
if [ "${#failed[@]}" -eq 0 ]; then
  echo 'All checks passed.'
else
  printf 'Checks that failed: %s\n' "$(IFS=,; echo "${failed[*]}" | sed 's/,/, /g')"
  exit 1
fi
