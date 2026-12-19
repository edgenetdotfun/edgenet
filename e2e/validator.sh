#!/usr/bin/env bash
# Local validator with pump.fun cloned from mainnet (e2e/clones.txt).
# Other validators may be running too: this one is port 8941; stop it by its port (lsof -ti :8941 | xargs kill), never pkill.
# --limit-ledger-size: a forgotten ledger once filled the disk (194 GB).
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.local/share/solana/install/releases/4.0.0/solana-release/bin:$PATH"
: "${CLONE_RPC_URL:?set CLONE_RPC_URL (a keyed mainnet RPC)}"
PORT="${LOCAL_RPC_PORT:-8941}"
rm -rf ledger
# shellcheck disable=SC2046
exec solana-test-validator --url "$CLONE_RPC_URL" --rpc-port "$PORT" --faucet-port $((PORT + 3)) --gossip-port $((PORT + 5)) \
  --dynamic-port-range $((PORT + 10))-$((PORT + 40)) --ledger ledger --reset --quiet --limit-ledger-size 50000000 $(cat clones.txt)
