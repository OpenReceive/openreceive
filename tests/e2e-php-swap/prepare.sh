#!/usr/bin/env bash
#
# The test swap provider for the PHP platform end-to-end runs' swap leg
# (OPENRECEIVE_E2E_SWAP=1): the trial wallet stack's fake-lsc, a
# FixedFloat-compatible fake over HTTPS behind a private CA that nothing ever
# pays out of. It runs beside the testkit wallet the runs already use:
#
#   docker compose -f trials/wallet/compose.yml up -d --wait
#
# Writes into the directory given:
#   ca.crt         the trial CA (fake-lsc's certificate is signed by it)
#   ca-bundle.crt  the host's system roots plus that CA, for a shop container
#                  to mount over /etc/ssl/certs/ca-certificates.crt
#   lsc-uri        the swap provider code a shop on the openreceive-trial
#                  network uses (lightning+swapconnect://fake-lsc:7788/?key=…),
#                  private to the user, never printed
# and prints the Docker network a shop container joins to reach fake-lsc.
#
#   tests/e2e-php-swap/prepare.sh <directory>
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="${1:?usage: prepare.sh <directory>}"
control="${FAKE_LSC_URL:-https://127.0.0.1:17888}"
network="openreceive-trial"
system_bundle=/etc/ssl/certs/ca-certificates.crt

mkdir -p "$out"
# The trial stack's own project name, not a caller's COMPOSE_PROJECT_NAME.
ca="$(env -u COMPOSE_PROJECT_NAME docker compose -f "$repo/trials/wallet/compose.yml" exec -T fake-lsc cat /certs/ca.crt 2>/dev/null)" || {
  echo "The test swap provider is not running: docker compose -f trials/wallet/compose.yml up -d --wait" >&2
  exit 1
}
printf '%s\n' "$ca" > "$out/ca.crt"
{ cat "$system_bundle"; printf '%s\n' "$ca"; } > "$out/ca-bundle.crt"
chmod 644 "$out/ca.crt" "$out/ca-bundle.crt"
curl -fsS --cacert "$out/ca.crt" -o /dev/null "$control/__testkit/health" || {
  echo "The test swap provider does not answer at $control" >&2
  exit 1
}
docker network inspect "$network" >/dev/null 2>&1 || { echo "No Docker network $network" >&2; exit 1; }
umask 077
curl -fsS --cacert "$out/ca.crt" "$control/__testkit/lsc-uri?host=fake-lsc:7788" \
  | php -r '$u = json_decode(stream_get_contents(STDIN), true)["uri"] ?? ""; if (!str_starts_with($u, "lightning+swapconnect://fake-lsc:7788/")) { fwrite(STDERR, "fake-lsc handed out no swap provider code\n"); exit(1); } echo $u;' \
  > "$out/lsc-uri"
echo "$network"
