#!/usr/bin/env bash
#
# Runs a command with NWC_URI set to a throwaway strict test wallet:
#
#   strict-wallet.sh <command> [args...]
#
# Builds the testkit wallet service from packages/dotnet (OpenReceive.TestkitNwc,
# the wallet the trials use), starts one copy of it on a relay, runs the command
# with that wallet's code, and removes the wallet again. The exit code is the
# command's.
#
# Why a strict wallet beside the real one: a real wallet may accept more than
# NIP-47 asks for. Rizful refused the `"params":[]` that the PHP client sent
# from 0.6.8 through 0.6.10, and has read it as no params since 2026-12-16, so a
# run on the real wallet no longer shows that defect. The testkit wallet refuses
# it, and stays that way (AGENTS.md, Testing).
#
# No wallet code is needed and none is stored: the testkit makes a new one each
# time it starts, its invoices live in memory, and nothing can pay them. Needs
# Docker. By default wallet and command meet on Rizful's public NWC relay. With
# OPENRECEIVE_STRICT_WALLET_RELAY=local they meet on a relay this script starts
# (and Node puts TLS in front of), so a push does not turn red because a public
# relay is down: CI's per-push job. Any wss:// address works too.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

[ "$#" -gt 0 ] || { echo "usage: strict-wallet.sh <command> [args...]" >&2; exit 2; }
command -v docker >/dev/null || { echo "strict-wallet.sh: docker is not installed" >&2; exit 1; }
command -v curl >/dev/null || { echo "strict-wallet.sh: curl is not installed" >&2; exit 1; }

relay="${OPENRECEIVE_STRICT_WALLET_RELAY:-wss://relay-nwc.rizful.com/v1}"
image="openreceive-strict-wallet:local"
name="openreceive-strict-wallet-$$"
local_relay=""
network=()

cleanup() {
  # Only this run's own containers and network, by their names.
  docker rm -f "$name" "$name-relay" >/dev/null 2>&1 || true
  if [ -n "$local_relay" ]; then docker network rm "$name" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

echo "== Building the strict test wallet from packages/dotnet"
docker build --quiet --network host -f packages/dotnet/OpenReceive.TestkitNwc/Dockerfile -t "$image" packages/dotnet >/dev/null

if [ "$relay" = "local" ]; then
  command -v node >/dev/null || { echo "strict-wallet.sh: a local relay needs node" >&2; exit 1; }
  local_relay=1
  docker network create "$name" >/dev/null
  docker run -d --name "$name-relay" --network "$name" --network-alias relay -p 127.0.0.1::8080 \
    -v "$PWD/tests/workers/relay/config.toml":/usr/src/app/config.toml:ro \
    scsibug/nostr-rs-relay:0.9.0 >/dev/null
  relay_port="$(docker port "$name-relay" 8080/tcp | sed -n '1s/.*://p')"
  [ -n "$relay_port" ] || { echo "strict-wallet.sh: the relay's port was not published" >&2; exit 1; }
  for _ in $(seq 1 60); do
    if curl -fsS "http://127.0.0.1:${relay_port}/" >/dev/null 2>&1; then break; fi
    sleep 0.5
  done
  relay="ws://relay:8080"
  network=(--network "$name")
  set -- node tools/live-nwc-test/local-relay.mjs "ws://127.0.0.1:${relay_port}" "$@"
fi

# Receive-only grants (the default), invoices in memory, control API on a
# loopback port Docker picks.
docker run -d --name "$name" ${network[@]+"${network[@]}"} -p 127.0.0.1::7790 "$image" \
  --relay "$relay" --memory --network mainnet --control-port 7790 >/dev/null
port="$(docker port "$name" 7790/tcp | sed -n '1s/.*://p')"
[ -n "$port" ] || { echo "strict-wallet.sh: the wallet's control port was not published" >&2; exit 1; }

ready=""
for _ in $(seq 1 90); do
  if curl -fsS "http://127.0.0.1:${port}/health" 2>/dev/null | grep -q '"relayConnected":true'; then
    ready=1
    break
  fi
  sleep 2
done
if [ -z "$ready" ]; then
  echo "strict-wallet.sh: the strict test wallet did not reach ${relay} within 3 minutes" >&2
  docker logs --tail 20 "$name" >&2 || true
  exit 1
fi

# The code goes to the command in its environment; it is never printed. Quoted:
# the code holds `&`.
code="$(curl -fsS "http://127.0.0.1:${port}/uri")"
[ -n "$code" ] || { echo "strict-wallet.sh: the strict test wallet gave no code" >&2; exit 1; }

echo "== The strict test wallet is on ${relay}"
OPENRECEIVE_STRICT_WALLET_CONTROL="http://127.0.0.1:${port}" NWC_URI="$code" "$@"
