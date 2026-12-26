#!/usr/bin/env bash
# Checks that the tests notice faults put into the contracts, and into the
# library where a rule of the project lives there and not in a contract.
#
# The repository's contracts are copied to a temporary directory outside the
# repository. For each fault in scripts/faults.txt, one small change is made to
# one file under contracts/src IN THAT COPY (Shoal.sol unless the fault names
# another), and two things are run there:
#   1. the random-sequence test alone (forge test --match-contract ShoalInvariantTest)
#   2. the offline suite, as scripts/check.sh runs it
#      (forge test --no-match-contract ForkTest)
# A fault is "caught" when the run fails. Before any fault, the unchanged copy
# must build and pass, and a changed copy must still build, so that a failure
# means a test noticed and not that the code stopped compiling.
#
# A fault whose file is under sdk/src is a library fault. It is made in a copy
# of sdk/, the copy must still pass the type check, and the library tests are
# run there (npx vitest run). Its row has no random-sequence column.
#
# Nothing under the repository's contracts/src or sdk/src is ever written. The
# script stops if a file there differs after the run.
#
# Prints a table and exits 0 only if the whole suite caught every fault.
# The random-sequence test draws new sequences on every run, so its column can
# differ between runs for a fault it only sometimes reaches.
#
# Takes about three hours on 4 cores (one build and up to two test runs per
# fault). Needs forge, node (the tests make real proofs) and python3.
#
#   scripts/faults.sh                 every fault
#   scripts/faults.sh NAME [NAME...]  only these faults
#   KEEP=1 scripts/faults.sh          keep the temporary copy and its logs
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
LIST="$REPO/scripts/faults.txt"
INVARIANT=ShoalInvariantTest

WORK="$(mktemp -d "${TMPDIR:-/tmp}/shoal-faults.XXXXXX")"
case "$WORK/" in "$REPO"/*) echo "temporary directory is inside the repository" >&2; exit 2 ;; esac
cleanup() { if [ "${KEEP:-}" = 1 ]; then echo "kept: $WORK"; else rm -rf "$WORK"; fi; }
trap cleanup EXIT

sources() { (cd "$REPO" && find contracts/src sdk/src -type f \( -name '*.sol' -o -name '*.ts' \) | sort | xargs sha256sum | sha256sum | cut -d' ' -f1); }
before="$(sources)"

# The copy: sources and tests are copied. The dependency folders and the proof
# files the tests read (web/public/artifacts) are linked; nothing writes to them.
COPY="$WORK/repo"
mkdir -p "$COPY/contracts" "$WORK/logs"
cp "$REPO/foundry.toml" "$COPY/"
cp -R "$REPO/contracts/src" "$REPO/contracts/test" "$COPY/contracts/"
ln -s "$REPO/node_modules" "$COPY/node_modules"
ln -s "$REPO/lib" "$COPY/lib"
mkdir -p "$COPY/web/public"
ln -s "$REPO/web/public/artifacts" "$COPY/web/public/artifacts"
# The library and its tests, for library faults.
mkdir -p "$COPY/sdk"
cp -R "$REPO/sdk/src" "$REPO/sdk/test" "$COPY/sdk/"
[ ! -e "$REPO/sdk/node_modules" ] || ln -s "$REPO/sdk/node_modules" "$COPY/sdk/node_modules"
cp "$REPO/vitest.config.ts" "$COPY/"
printf '{ "extends": "%s/tsconfig.json", "include": ["sdk/src", "sdk/test"] }\n' "$REPO" >"$COPY/tsconfig.json"
cp -R "$COPY/contracts/src" "$WORK/src.orig"
cp -R "$COPY/sdk/src" "$WORK/sdk.orig"
restore() {
  rm -rf "$COPY/contracts/src" "$COPY/sdk/src"
  cp -R "$WORK/src.orig" "$COPY/contracts/src"
  cp -R "$WORK/sdk.orig" "$COPY/sdk/src"
}
cd "$COPY"

# faults.py list           -> one line per fault: name<TAB>what
# faults.py apply NAME DIR -> makes that fault's change to its file under DIR, or fails
cat >"$WORK/faults.py" <<'PY'
import sys

def records(path):
    out, cur = [], {}
    for line in open(path, encoding="utf-8").read().split("\n") + [""]:
        if line.startswith("#"):
            continue
        if not line.strip():
            if cur:
                out.append(cur)
                cur = {}
            continue
        key, _, value = line.partition(":")
        cur[key.strip()] = value.strip()
    for r in out:
        r.setdefault("file", "Shoal.sol")
        library = r["file"].startswith("sdk/src/") and ".." not in r["file"]
        if set(r) != {"fault", "what", "old", "new", "file"} or not r["old"] or ("/" in r["file"] and not library):
            sys.exit(f"bad record in {path}: {r}")
    return out

faults = records(sys.argv[1])
if sys.argv[2] == "list":
    for r in faults:
        print(r["fault"] + "\t" + r["what"] + "\t" + ("library" if "/" in r["file"] else "contract"))
else:
    name, folder = sys.argv[3], sys.argv[4]
    match = [r for r in faults if r["fault"] == name]
    if len(match) != 1:
        sys.exit(f"{name}: {len(match)} records with this name")
    # A contract's file is named inside contracts/src; a library file by its path from the top of the copy.
    target = folder + "/" + (match[0]["file"] if "/" in match[0]["file"] else "contracts/src/" + match[0]["file"])
    text = open(target, encoding="utf-8").read()
    count = text.count(match[0]["old"])
    if count != 1:
        sys.exit(f"{name}: the text to change occurs {count} times in {target}, expected exactly once")
    open(target, "w", encoding="utf-8").write(text.replace(match[0]["old"], match[0]["new"]))
PY
faults() { python3 "$WORK/faults.py" "$LIST" "$@"; }

# Runs forge quietly; the output goes to a log. Returns forge's exit status.
run() { local log="$1"; shift; forge "$@" >"$WORK/logs/$log" 2>&1; }

started=$SECONDS
echo "copy: $COPY"
echo "unchanged contract: building and running the suite once"
run base-build.log build || { tail -20 "$WORK/logs/base-build.log"; echo "the unchanged copy does not build" >&2; exit 2; }
run base-suite.log test --no-match-contract ForkTest || {
  tail -20 "$WORK/logs/base-suite.log"; echo "the unchanged copy does not pass; nothing can be concluded" >&2; exit 2; }
tail -1 "$WORK/logs/base-suite.log"

rows=()
missed=0
broken=0
library_checked=no
while IFS=$'\t' read -r name what kind; do
  if [ $# -gt 0 ] && [[ " $* " != *" $name "* ]]; then continue; fi
  restore
  faults apply "$name" "$COPY"
  printf '%-28s ' "$name"
  if [ "$kind" = library ]; then
    # The unchanged library must pass first, once.
    if [ "$library_checked" = no ]; then
      restore
      npx vitest run >"$WORK/logs/base-library.log" 2>&1 || {
        tail -20 "$WORK/logs/base-library.log"; echo "the unchanged library does not pass; nothing can be concluded" >&2; exit 2; }
      library_checked=yes
      faults apply "$name" "$COPY"
    fi
    if ! npx tsc -p "$COPY" --noEmit >"$WORK/logs/$name-build.log" 2>&1; then
      echo "does not pass the type check"
      rows+=("$name|$what|BUILD ERROR|BUILD ERROR|-")
      broken=$((broken + 1))
      continue
    fi
    suite=no; failed=0
    if ! npx vitest run >"$WORK/logs/$name-suite.log" 2>&1; then
      suite=yes
      failed="$(sed 's/\x1b\[[0-9;]*m//g' "$WORK/logs/$name-suite.log" | grep -E '^ *Tests' | grep -Eo '[0-9]+ failed' | tail -1 | cut -d' ' -f1)"
    fi
    [ "$suite" = yes ] || missed=$((missed + 1))
    echo "library tests: $suite (${failed:-?} tests failed)"
    rows+=("$name|$what|-|$suite|${failed:-?}")
    continue
  fi
  if ! run "$name-build.log" build; then
    echo "does not build"
    rows+=("$name|$what|BUILD ERROR|BUILD ERROR|-")
    broken=$((broken + 1))
    continue
  fi
  inv=no; suite=no; failed=0
  run "$name-invariant.log" test --match-contract "$INVARIANT" || inv=yes
  if ! run "$name-suite.log" test --no-match-contract ForkTest; then
    suite=yes
    # forge's last line: "... N tests passed, M failed, ..."
    failed="$(grep -Eo '[0-9]+ failed' "$WORK/logs/$name-suite.log" | tail -1 | cut -d' ' -f1)"
  fi
  [ "$suite" = yes ] || missed=$((missed + 1))
  echo "random-sequence test: $inv   whole suite: $suite (${failed:-?} tests failed)"
  rows+=("$name|$what|$inv|$suite|${failed:-?}")
done < <(faults list)
restore

after="$(sources)"
[ "$before" = "$after" ] || { echo "$REPO/contracts/src changed during the run" >&2; exit 2; }
[ ${#rows[@]} -gt 0 ] || { echo "no fault matched" >&2; exit 2; }

echo
printf '%-28s %-76s %-10s %-6s %s\n' FAULT 'WHAT IT CHANGES' INVARIANT SUITE 'TESTS FAILED'
inv_caught=0; suite_caught=0
for row in "${rows[@]}"; do
  IFS='|' read -r name what inv suite failed <<<"$row"
  printf '%-28s %-76s %-10s %-6s %s\n' "$name" "$what" "$inv" "$suite" "$failed"
  [ "$inv" != yes ] || inv_caught=$((inv_caught + 1))
  [ "$suite" != yes ] || suite_caught=$((suite_caught + 1))
done
echo
echo "faults: ${#rows[@]}   caught by the random-sequence test alone: $inv_caught   caught by the whole suite: $suite_caught"
echo "time: $((SECONDS - started)) s"
if [ "$missed" -ne 0 ] || [ "$broken" -ne 0 ]; then
  echo "NOT CAUGHT by any test: $missed   did not build: $broken" >&2
  exit 1
fi
