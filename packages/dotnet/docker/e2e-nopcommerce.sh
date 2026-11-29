#!/usr/bin/env bash
# End to end on a real nopCommerce 5.00 store, all in Docker:
#
#   SQL Server 2022 + the official nopcommerceteam/nopcommerce image (pinned below);
#   Chromium (Playwright's image) on the host network drives it. Install the store with
#   sample data; copy the plugin folder from build-nopcommerce-plugin.sh into its Plugins/
#   and restart, as a merchant adds a plugin to a running store; install the plugin through
#   the admin (its migration creates the engine's tables in SQL Server); turn the payment
#   method on; save the TESTKIT wallet's receive-only code on the Configure page (checked
#   before it is saved). Then two guest orders with "Bitcoin Lightning (OpenReceive)": one
#   paid on its pay page (invoice minted through /openreceive/checkouts, settled in the
#   testkit, the page shows it paid), one whose pay page is closed before the payment settles
#   (the plugin's scheduled task, run from the admin, marks it paid). Both orders must read
#   Paid in SQL Server, with the settled engine row and the order note naming the payment.
#
# The wallet is ONLY the OpenReceive testkit (NWC code from $TESTKIT_URL/uri, settled
# with POST $TESTKIT_URL/settle/<payment_hash>); no other wallet is ever used and no .env
# file is read. Containers and the network are removed on exit (KEEP=1 keeps them for a
# look at http://127.0.0.1:$NOP_PORT, admin@openreceive.test / the password below).
#
#   NOPCOMMERCE_VERSION=4.90  the same run on nopCommerce 4.90 (image 4.90.8, the net9.0 build)
#   PLUGIN_ZIP=<path>         install the release ZIP (npm run release:nopcommerce:build)
#                             through Configuration → Local plugins → Upload instead of copying
#                             the plugin folder; its plugin.json must name the store's line
#   E2E_NAME, NOP_PORT        container/network name prefix and host port, for parallel runs
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
source "$HERE/nopcommerce-line.sh"

case "$NOP_LINE" in
  5.00) NOP_IMAGE="${NOP_IMAGE:-nopcommerceteam/nopcommerce:5.00.1}" ;;
  4.90) NOP_IMAGE="${NOP_IMAGE:-nopcommerceteam/nopcommerce:4.90.8}" ;;
esac
MSSQL_IMAGE="${MSSQL_IMAGE:-mcr.microsoft.com/mssql/server:2022-latest}"
PLAYWRIGHT_IMAGE="${PLAYWRIGHT_IMAGE:-mcr.microsoft.com/playwright:v1.65.1-noble}"
TESTKIT_URL="${TESTKIT_URL:-http://127.0.0.1:17890}"
NOP_PORT="${NOP_PORT:-15080}"
run="${E2E_NAME:-openreceive-nop-e2e}"
db_password="Openreceive-E2e-$$"
store_dir="$NOP_STATE"
mkdir -p "$store_dir"
if [ -n "${PLUGIN_ZIP:-}" ]; then
  PLUGIN_ZIP="$(cd "$(dirname "$PLUGIN_ZIP")" && pwd)/$(basename "$PLUGIN_ZIP")"
  [ -f "$PLUGIN_ZIP" ] || die "PLUGIN_ZIP $PLUGIN_ZIP does not exist"
fi

curl -fsS -m 5 "$TESTKIT_URL/health" >/dev/null 2>&1 || die "the OpenReceive testkit wallet is not answering at $TESTKIT_URL (start it first; no other wallet is used)."
command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 || die "Docker is required."

cleanup() {
  if [ "${KEEP:-}" = "1" ]; then
    log "KEEP=1: leaving $run-* running (remove with: docker rm -f $run-nop $run-sql; docker network rm $run)"
    return
  fi
  docker rm -f "$run-nop" "$run-sql" >/dev/null 2>&1 || true
  docker network rm "$run" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker rm -f "$run-nop" "$run-sql" >/dev/null 2>&1 || true
docker network rm "$run" >/dev/null 2>&1 || true

[ -n "${PLUGIN_ZIP:-}" ] || bash "$HERE/build-nopcommerce-plugin.sh"

docker network create "$run" >/dev/null
log "starting SQL Server ($MSSQL_IMAGE)"
docker run -d --name "$run-sql" --network "$run" -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD="$db_password" "$MSSQL_IMAGE" >/dev/null
wait_for "sql server" 120 docker exec "$run-sql" /opt/mssql-tools18/bin/sqlcmd -C -S 127.0.0.1 -U sa -P "$db_password" -Q "SELECT 1"

log "starting nopCommerce ($NOP_IMAGE) on 127.0.0.1:$NOP_PORT"
# Listening on the same port inside and out keeps the store URL nopCommerce records at
# install valid from inside the container too (its scheduled tasks call it).
docker run -d --name "$run-nop" --network "$run" --restart always \
  -p "127.0.0.1:$NOP_PORT:$NOP_PORT" -e ASPNETCORE_URLS="http://+:$NOP_PORT" \
  "$NOP_IMAGE" >/dev/null
wait_for "nopCommerce" 180 curl -fsS -o /dev/null "http://127.0.0.1:$NOP_PORT/install"

sql() { docker exec "$run-sql" /opt/mssql-tools18/bin/sqlcmd -C -S 127.0.0.1 -U sa -P "$db_password" -d nopcommerce -h -1 -W -Q "SET NOCOUNT ON; $1"; }

drive() { # drive <phase>: the browser half, storefront.mjs
  local zip_args=()
  [ -z "${PLUGIN_ZIP:-}" ] || zip_args=(-v "$PLUGIN_ZIP:/plugin/$(basename "$PLUGIN_ZIP"):ro" -e "PLUGIN_ZIP=/plugin/$(basename "$PLUGIN_ZIP")")
  docker run --rm --network host \
    -v "$HERE/nopcommerce":/e2e:ro \
    "${zip_args[@]}" \
    -v openreceive-nop-e2e-npm:/root/.npm \
    -e PHASE="$1" \
    -e NOP_URL="http://127.0.0.1:$NOP_PORT" \
    -e TESTKIT_URL="$TESTKIT_URL" \
    -e INSTALL_CONNECTION="Data Source=$run-sql;Initial Catalog=nopcommerce;User ID=sa;Password=$db_password;TrustServerCertificate=True;Encrypt=False" \
    "$PLAYWRIGHT_IMAGE" \
    sh -ec 'mkdir -p /tmp/pw && cd /tmp/pw && npm init -y >/dev/null && npm install --silent --no-audit --no-fund playwright@1.65.1 >/dev/null && cp /e2e/storefront.mjs /tmp/pw/ && node /tmp/pw/storefront.mjs'
}

log "installing the store ($PLAYWRIGHT_IMAGE drives the install page)"
drive store

if [ -n "${PLUGIN_ZIP:-}" ]; then
  log "uploading $(basename "$PLUGIN_ZIP") through the admin and restarting the store"
  drive upload
  docker exec "$run-nop" test -f /app/Plugins/Uploaded/Payments.OpenReceive/plugin.json \
    || die "the upload left no Plugins/Uploaded/Payments.OpenReceive/plugin.json"
  docker restart "$run-nop" >/dev/null
  wait_for "nopCommerce with the uploaded plugin" 180 curl -fsS -o /dev/null "http://127.0.0.1:$NOP_PORT/"
  # On that start nopCommerce moved the upload into Plugins/.
  docker exec "$run-nop" test -f /app/Plugins/Payments.OpenReceive/Nop.Plugin.Payments.OpenReceive.dll \
    || die "nopCommerce did not move the uploaded plugin into Plugins/"
else
  log "adding the plugin folder to the running store's Plugins/ and restarting it"
  docker cp "$store_dir/Payments.OpenReceive" "$run-nop:/app/Plugins/Payments.OpenReceive"
  docker restart "$run-nop" >/dev/null
  wait_for "nopCommerce with the plugin folder" 180 curl -fsS -o /dev/null "http://127.0.0.1:$NOP_PORT/"
fi

log "installing the plugin, configuring it and paying two guest orders"
drive shop | tee "$store_dir/e2e.log"

# The store's own record, read from SQL Server: nopCommerce's order, the engine's row, the note.
check_paid() { # check_paid <label> <order id>
  local label="$1" id="$2" status hash note
  [ -n "$id" ] || die "the storefront run reported no $label order"
  status="$(sql "SELECT PaymentStatusId FROM [Order] WHERE Id = $id" | tr -d '[:space:]')"
  hash="$(sql "SELECT payment_hash FROM openreceive_payments WHERE reference = '$id' AND status = 'settled'" | tr -d '[:space:]')"
  note="$(sql "SELECT COUNT(*) FROM OrderNote WHERE OrderId = $id AND Note LIKE '%Payment hash: $hash%'" | tr -d '[:space:]')"
  log "$label order $id: PaymentStatusId=$status (30 = Paid), settled payment $hash, notes naming it: $note"
  [ "$status" = "30" ] || die "$label order $id is not Paid"
  [ -n "$hash" ] && [ "$note" -ge 1 ] || die "$label order $id has no settled payment row or no note"
}
check_paid "pay page" "$(sed -n 's/^ORDER_ID=//p' "$store_dir/e2e.log" | tail -1)"
check_paid "scheduled task" "$(sed -n 's/^BACKSTOP_ORDER_ID=//p' "$store_dir/e2e.log" | tail -1)"
log "nopCommerce e2e passed"
