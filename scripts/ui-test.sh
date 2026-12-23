#!/usr/bin/env bash
# The browser test from a clean start: a local copy of BNB Chain, the contract
# and sample rounds on it, the site built for it and served, then web/test/ui.mjs.
#   BSC_RPC_URL=https://bsc-rpc.publicnode.com TOKEN=0x... scripts/ui-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${BSC_RPC_URL:?set BSC_RPC_URL to a BNB Chain node}"
: "${TOKEN:?set TOKEN to an OpenFour token that is trading}"
CHAIN_PORT="${CHAIN_PORT:-8547}"
SITE_PORT="${SITE_PORT:-4173}"
forge build >/dev/null
# Wait for an earlier copy on this port to stop, so that this run does not talk to it.
for _ in $(seq 1 60); do
  cast block-number --rpc-url "http://127.0.0.1:$CHAIN_PORT" >/dev/null 2>&1 || break
  sleep 0.5
done
anvil --fork-url "$BSC_RPC_URL" --port "$CHAIN_PORT" --block-time 1 --silent &
ANVIL=$!
SITE=""
trap 'kill $ANVIL $SITE 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do
  cast block-number --rpc-url "http://127.0.0.1:$CHAIN_PORT" >/dev/null 2>&1 && break
  sleep 0.5
done
RPC="http://127.0.0.1:$CHAIN_PORT" TOKEN="$TOKEN" npx tsx scripts/local.ts
(cd web && VITE_NETWORK=local ../node_modules/.bin/vite build --outDir dist-local >/dev/null)
# Started directly, not through npx, so that stopping it stops the server itself.
(cd web && exec ../node_modules/.bin/vite preview --outDir dist-local --port "$SITE_PORT" --strictPort --host 127.0.0.1 >/dev/null 2>&1) &
SITE=$!
for _ in $(seq 1 40); do
  curl -sf "http://127.0.0.1:$SITE_PORT/" >/dev/null 2>&1 && break
  sleep 0.5
done
URL="http://127.0.0.1:$SITE_PORT" RPC="http://127.0.0.1:$CHAIN_PORT" node web/test/ui.mjs
