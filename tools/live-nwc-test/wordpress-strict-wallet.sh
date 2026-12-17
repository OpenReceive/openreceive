#!/usr/bin/env bash
#
# A new WordPress shop against the strict test wallet.
#
# Builds the testkit wallet service from packages/dotnet (OpenReceive.TestkitNwc,
# the wallet the trials use), starts one throwaway copy of it on a relay, and
# runs wordpress-fresh-site.sh with that wallet's code: the plugin ZIP from this
# checkout on a brand-new WordPress saves the code, passes the doctor and makes
# an invoice.
#
# Why this beside the run on the real wallet: a real wallet may accept more
# than NIP-47 asks for. Rizful refused the `"params":[]` that the PHP client
# sent from 0.6.8 through 0.6.10, and has read it as no params since
# 2026-12-16, so a shop on the real wallet no longer shows that defect. The
# testkit wallet refuses it, and stays that way (AGENTS.md, Testing): on the
# 0.6.10 plugin, step 1 of the shop fails here after 8 seconds with "NWC
# request could not complete within its total relay budget".
#
# No wallet code is needed and none is stored: the testkit makes a new one each
# time it starts, its invoices live in memory, and nothing can pay them. The
# wallet service reaches the shop over a real relay, so this needs the network
# (OPENRECEIVE_STRICT_WALLET_RELAY, default Rizful's public NWC relay) and Docker.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

command -v docker >/dev/null || { echo "wordpress-strict-wallet.sh: docker is not installed" >&2; exit 1; }
command -v curl >/dev/null || { echo "wordpress-strict-wallet.sh: curl is not installed" >&2; exit 1; }

relay="${OPENRECEIVE_STRICT_WALLET_RELAY:-wss://relay-nwc.rizful.com/v1}"
image="openreceive-strict-wallet:local"
name="openreceive-strict-wallet-$$"

cleanup() {
  # Only this run's own wallet, by its name.
  docker rm -f "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== Building the strict test wallet from packages/dotnet"
docker build --quiet --network host -f packages/dotnet/OpenReceive.TestkitNwc/Dockerfile -t "$image" packages/dotnet >/dev/null

# Receive-only grants (the default), invoices in memory, control API on a
# loopback port Docker picks.
docker run -d --name "$name" -p 127.0.0.1::7790 "$image" \
  --relay "$relay" --memory --network mainnet --control-port 7790 >/dev/null
port="$(docker port "$name" 7790/tcp | sed -n '1s/.*://p')"
[ -n "$port" ] || { echo "wordpress-strict-wallet.sh: the wallet's control port was not published" >&2; exit 1; }

ready=""
for _ in $(seq 1 90); do
  if curl -fsS "http://127.0.0.1:${port}/health" 2>/dev/null | grep -q '"relayConnected":true'; then
    ready=1
    break
  fi
  sleep 2
done
if [ -z "$ready" ]; then
  echo "wordpress-strict-wallet.sh: the strict test wallet did not reach ${relay} within 3 minutes" >&2
  docker logs --tail 20 "$name" >&2 || true
  exit 1
fi

# The code goes to the shop script in its environment and from there to the
# container on stdin; it is never printed. Quoted: the code holds `&`.
code="$(curl -fsS "http://127.0.0.1:${port}/uri")"
[ -n "$code" ] || { echo "wordpress-strict-wallet.sh: the strict test wallet gave no code" >&2; exit 1; }

echo "== A new WordPress shop against the strict test wallet (relay ${relay})"
NWC_URI="$code" OPENRECEIVE_LIVE_REQUIRED=1 bash tools/live-nwc-test/wordpress-fresh-site.sh
echo "Strict test wallet: the new shop's requests were accepted by a wallet that refuses a malformed one."
