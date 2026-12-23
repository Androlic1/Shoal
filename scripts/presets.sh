#!/usr/bin/env bash
# Starts a local copy of BNB Chain and tries a Shoal round with a live token of every OpenFour preset.
#   BSC_RPC_URL=https://bsc-rpc.publicnode.com scripts/presets.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${BSC_RPC_URL:?set BSC_RPC_URL to a BNB Chain node}"
PORT="${PORT:-8548}"
forge build >/dev/null
anvil --fork-url "$BSC_RPC_URL" --port "$PORT" --silent &
ANVIL=$!
trap 'kill $ANVIL 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do
  cast block-number --rpc-url "http://127.0.0.1:$PORT" >/dev/null 2>&1 && break
  sleep 0.5
done
RPC="http://127.0.0.1:$PORT" TOKENS="${TOKENS:-}" EXTRA="${EXTRA:-}" npx tsx scripts/presets.ts
