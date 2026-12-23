#!/usr/bin/env bash
# The relayer service over HTTP, from a clean start.
#   BSC_RPC_URL=https://bsc-rpc.publicnode.com TOKEN=0x... scripts/relayer-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${BSC_RPC_URL:?set BSC_RPC_URL to a BNB Chain node}"
: "${TOKEN:?set TOKEN to an OpenFour token that is trading}"
PORT="${PORT:-8547}"
forge build >/dev/null
# Wait for an earlier copy on this port to stop, so that this run does not talk to it.
for _ in $(seq 1 60); do
  cast block-number --rpc-url "http://127.0.0.1:$PORT" >/dev/null 2>&1 || break
  sleep 0.5
done
anvil --fork-url "$BSC_RPC_URL" --port "$PORT" --block-time 1 --silent &
ANVIL=$!
trap 'kill $ANVIL 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do
  cast block-number --rpc-url "http://127.0.0.1:$PORT" >/dev/null 2>&1 && break
  sleep 0.5
done
RPC="http://127.0.0.1:$PORT" TOKEN="$TOKEN" npx tsx scripts/local.ts >/dev/null
RPC="http://127.0.0.1:$PORT" npx tsx scripts/relayer-test.ts
