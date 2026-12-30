#!/usr/bin/env bash
#
# The Magento module end to end, in Docker: Magento Open Source with MariaDB
# and OpenSearch, the module installed from Composer path repositories the
# way a merchant's composer require installs it, production mode (so
# setup:di:compile and static content deploy run over it), a product, a
# guest order placed through Magento's REST API with the method, the
# checkout minted through the pay page's session and the module's own
# route, the invoice settled by the TEST wallet only, and the order invoiced
# and in Processing. Then Magento's pending-order cleanup against an order
# whose payment may still settle, and a payment on an order the merchant
# canceled by hand.
#
# The test wallet (the trials' testkit) must be running on the host:
#   curl -s http://127.0.0.1:17890/uri          its receive-only code
#   curl -X POST http://127.0.0.1:17890/settle/<payment_hash>
# Its code is piped straight into openreceive:configure; nothing prints it.
#
# Usage, from the repository root:
#   node tools/release/magento-module.mjs build
#   packages/php/magento/tests/e2e/run.sh
# MAGENTO_MODE=default skips production mode; KEEP=1 leaves the containers up;
# COMPOSE_PROJECT_NAME renames the stack (default openreceive-magento-e2e);
# OPENRECEIVE_E2E_OUT keeps the swap leg's screenshots.
#
# OPENRECEIVE_E2E_SWAP=1 adds the swap leg (tests/e2e-php-swap): Magento also
# joins the trial network and trusts its CA, the TEST swap provider's code
# (the trial wallet stack's fake-lsc) is saved with openreceive:configure, and
# in Chromium (swap.mjs) one guest order is paid with USDT on Solana from its
# pay page: the checkout creates the swap, the test provider completes it, the
# test wallet settles the swap's invoice, and the order must be invoiced and in
# Processing. A second order's swap is reported underpaid by the test
# provider and refunded to a Solana address; that order stays Pending Payment.
# A third order is canceled while its swap waits; the test provider then
# reports a late deposit, and a new browser must find the swap's refund screen
# on the canceled order's pay page and be refunded there.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../../../../.." && pwd)"
export MODULE_BUILD="$root/dist/magento-build"
export MAGENTO_PORT="${MAGENTO_PORT:-18580}"
base="http://127.0.0.1:$MAGENTO_PORT"
wallet="${OPENRECEIVE_TESTKIT_URL:-http://127.0.0.1:17890}"
version="$(node -p 'require(process.argv[1]).version' "$MODULE_BUILD/module/composer.json")"
admin_password="admin-local-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')1"
jar="$(mktemp -d)"
swap="${OPENRECEIVE_E2E_SWAP:-0}"
compose_files=(-f "$here/compose.yml")

compose() { docker compose "${compose_files[@]}" "$@"; }
mage() { compose exec -T -u www-data magento "$@"; }
sql() { compose exec -T mariadb mariadb -umagento -pmagento-local -N magento -e "$1"; }
step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAILED: %s\n' "$*" >&2; exit 1; }
cleanup() {
  if [ "${KEEP:-0}" != 1 ]; then compose down -v --remove-orphans >/dev/null 2>&1 || true; fi
  rm -rf "$jar"
}
trap cleanup EXIT

address='{"firstname":"OpenReceive","lastname":"Checkout Test","street":["1 Test Street"],"city":"New York",
  "region":"New York","region_id":43,"region_code":"NY","postcode":"10001","country_id":"US",
  "telephone":"5555550100","email":"info@openreceive.org"}'
# A guest order of the product with the method, through Magento's REST API; prints its entity id.
place_order() {
  local cart methods
  cart="$(curl -fsS -X POST "$base/rest/V1/guest-carts" | tr -d '"')"
  curl -fsS -o /dev/null -X POST "$base/rest/V1/guest-carts/$cart/items" -H 'Content-Type: application/json' \
    -d "{\"cartItem\":{\"sku\":\"OR-E2E-1\",\"qty\":1,\"quote_id\":\"$cart\"}}"
  curl -fsS -o /dev/null -X POST "$base/rest/V1/guest-carts/$cart/shipping-information" -H 'Content-Type: application/json' \
    -d "{\"addressInformation\":{\"shipping_address\":$address,\"billing_address\":$address,\"shipping_carrier_code\":\"flatrate\",\"shipping_method_code\":\"flatrate\"}}"
  methods="$(curl -fsS "$base/rest/V1/guest-carts/$cart/payment-methods")"
  [[ "$methods" == *'"code":"openreceive"'* ]] || fail "checkout does not offer the method"
  curl -fsS -X POST "$base/rest/V1/guest-carts/$cart/payment-information" -H 'Content-Type: application/json' \
    -d "{\"email\":\"info@openreceive.org\",\"paymentMethod\":{\"method\":\"openreceive\"},\"billingAddress\":$address}" | tr -d '"'
}
# Magento's own order handling (orders.php): -e MODE=cleanup, or -e MODE=cancel -e ORDER=<id>.
magento_orders() { compose exec -T -u www-data "$@" magento php < "$here/orders.php"; }

[ -f "$MODULE_BUILD/module/composer.json" ] && [ -f "$MODULE_BUILD/engine/composer.json" ] \
  || fail "build the packages first: node tools/release/magento-module.mjs build"
curl -fsS -o /dev/null "$wallet/uri" || fail "the test wallet is not running at $wallet"
if [ "$swap" = 1 ]; then
  step "The test swap provider"
  swap_network="$("$root/tests/e2e-php-swap/prepare.sh" "$jar/swap")"
  echo "fake-lsc on the $swap_network network; its code is in a private file"
  # Magento reaches fake-lsc by name on the trial network and trusts its CA.
  cat > "$jar/swap.yml" <<YAML
services:
  magento:
    networks: [default, $swap_network]
    volumes:
      - $jar/swap/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro
networks:
  $swap_network:
    external: true
YAML
  compose_files+=(-f "$jar/swap.yml")
fi

step "Magento Open Source, MariaDB and OpenSearch"
compose build -q magento
compose up -d --wait
mage php bin/magento setup:install --base-url="$base/" --db-host=mariadb --db-name=magento \
  --db-user=magento --db-password=magento-local --admin-firstname=Admin --admin-lastname=Test \
  --admin-email=admin@example.invalid --admin-user=admin --admin-password="$admin_password" \
  --language=en_US --currency=USD --timezone=UTC --use-rewrites=1 --search-engine=opensearch \
  --opensearch-host=opensearch --opensearch-port=9200 --backend-frontname=admin_e2e --cleanup-database \
  | tail -2
# Mail has nowhere to go.
mage bin/magento config:set system/smtp/disable 1

step "Install openreceive/magento2-module $version from path repositories"
mage composer config repositories.openreceive-module '{"type":"path","url":"/module/module","options":{"symlink":false}}'
mage composer config repositories.openreceive-engine '{"type":"path","url":"/module/engine","options":{"symlink":false}}'
mage env COMPOSER_HOME=/tmp/composer composer require --no-interaction --no-progress "openreceive/magento2-module:$version" 2>&1 \
  | grep -E 'openreceive|Problem|Error' || true
mage bin/magento module:enable OpenReceive_Payment
mage bin/magento setup:upgrade -q
if [ "${MAGENTO_MODE:-production}" = production ]; then
  step "Production mode: setup:di:compile and static content deploy"
  mage bin/magento deploy:mode:set production -q
  mage bin/magento deploy:mode:show
fi
[ "$(sql "SELECT value FROM openreceive_meta WHERE \`key\` = 'schema_version'")" = 1 ] || fail "no schema_version row"

step "Configure the test wallet and run the doctor"
curl -fsS "$wallet/uri" | mage bin/magento openreceive:configure --nwc-uri=-
if [ "$swap" = 1 ]; then
  mage bin/magento openreceive:configure --lsc-uri-primary=- < "$jar/swap/lsc-uri"
fi
mage bin/magento openreceive:doctor

step "A product and a guest order with the method"
mage php < "$here/seed-product.php"
# The stock status index holds the product as saleable only once it is built.
mage bin/magento indexer:reindex > /dev/null
order="$(place_order)"
increment="$(sql "SELECT increment_id FROM sales_order WHERE entity_id = $order")"
echo "Order #$increment (entity $order): $(sql "SELECT CONCAT(state, '/', status, ', ', grand_total, ' ', order_currency_code, ', email_sent=', IFNULL(email_sent, 'NULL')) FROM sales_order WHERE entity_id = $order")"
[ "$(sql "SELECT state FROM sales_order WHERE entity_id = $order")" = pending_payment ] || fail "the order is not pending_payment"

step "Strangers are refused"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$base/openreceive/checkouts" -H 'Content-Type: application/json' -d "{\"reference\":\"$order\"}")"
[ "$code" = 403 ] || fail "a write without the form key answered $code, not 403"
code="$(curl -s -o /dev/null -w '%{http_code}' "$base/openreceive/pay?order=$order&token=$(printf '0%.0s' $(seq 64))")"
[ "$code" = 404 ] || fail "a wrong pay token answered $code, not 404"
echo "no form key: 403; wrong pay token: 404"

step "The merchant's test invoice, then the customer's pay page"
invoice_out="$(mage bin/magento openreceive:test-invoice "$order")"
printf '%s\n' "$invoice_out" | grep -v '^Invoice: '
hash="$(printf '%s\n' "$invoice_out" | sed -n 's/^Payment hash: //p')"
pay_url="$(printf '%s\n' "$invoice_out" | sed -n 's/^Pay page[^:]*: //p')"
page="$(curl -fsS -c "$jar/cookies" -b "$jar/cookies" "$pay_url")"
form_key="$(printf '%s' "$page" | sed -n 's/.*<meta name="csrf-token" content="\([^"]*\)".*/\1/p' | head -1)"
[ -n "$form_key" ] || fail "the pay page has no csrf-token"
[[ "$page" == *"<openreceive-checkout reference=\"$order\""* ]] || fail "the pay page has no checkout"
answer="$(curl -fsS -c "$jar/cookies" -b "$jar/cookies" -X POST "$base/openreceive/checkouts" \
  -H 'Content-Type: application/json' -H "X-CSRF-Token: $form_key" -H 'Sec-Fetch-Site: same-origin' \
  -d "{\"reference\":\"$order\"}")"
browser_hash="$(printf '%s' "$answer" | php -r 'echo json_decode(stream_get_contents(STDIN), true)["checkout"]["payment_hash"] ?? "";')"
[ "$browser_hash" = "$hash" ] || fail "the pay page did not re-serve the live invoice"
echo "pay page re-served the live invoice $hash"

step "The test wallet settles it"
curl -fsS -X POST "$wallet/settle/$hash" >/dev/null
for _ in $(seq 1 30); do
  curl -fsS -o /dev/null -c "$jar/cookies" -b "$jar/cookies" -X POST "$base/openreceive/payments/check" \
    -H 'Content-Type: application/json' -H "X-CSRF-Token: $form_key" -H 'Sec-Fetch-Site: same-origin' \
    -d "{\"reference\":\"$order\",\"payment_hash\":\"$hash\"}"
  [ "$(sql "SELECT state FROM sales_order WHERE entity_id = $order")" = processing ] && break
  sleep 4
done

step "Evidence"
sql "SELECT CONCAT('order #', increment_id, ': ', state, '/', status, ', total paid ', total_paid, ' ', order_currency_code) FROM sales_order WHERE entity_id = $order"
sql "SELECT CONCAT('invoice #', increment_id, ' (entity ', entity_id, '): state ', state, ', transaction ', transaction_id, ', ', grand_total) FROM sales_invoice WHERE order_id = $order"
sql "SELECT CONCAT('payment row: ', status, ', paid_at ', paid_at) FROM openreceive_payments WHERE payment_hash = '$hash'"
sql "SELECT CONCAT('order grid: ', status) FROM sales_order_grid WHERE entity_id = $order"
sql "SELECT CONCAT('comment: ', comment) FROM sales_order_status_history WHERE parent_id = $order AND comment LIKE 'OpenReceive%'"
[ "$(sql "SELECT state FROM sales_order WHERE entity_id = $order")" = processing ] || fail "the order is not processing"
[ "$(sql "SELECT COUNT(*) FROM sales_invoice WHERE order_id = $order AND transaction_id = '$hash' AND state = 2")" = 1 ] \
  || fail "no paid invoice with the payment hash"
page="$(curl -fsS -b "$jar/cookies" "$pay_url")"
[[ "$page" == *'Payment received'* ]] || fail "the pay page does not show the order paid"
echo "pay page: Payment received"

step "The cron pass and the doctor after payment"
mage bin/magento openreceive:reconcile
mage bin/magento openreceive:doctor | tail -4

step "The Luma storefront in a real browser"
if node -e "require('node:module').createRequire(process.argv[1]).resolve('playwright')" "${PLAYWRIGHT_FROM:-$root/package.json}" 2>/dev/null; then
  MAGENTO_URL="$base" OPENRECEIVE_TESTKIT_URL="$wallet" node "$here/storefront.mjs" || fail "the storefront checkout"
else
  echo "skipped: Playwright is not installed (npm ci at the repository root)"
fi

step "Magento's pending-order cleanup keeps an order whose payment may still settle"
kept="$(place_order)"
mage bin/magento openreceive:test-invoice "$kept" | grep '^Payment hash'
sql "UPDATE sales_order SET updated_at = NOW() - INTERVAL 10 HOUR WHERE entity_id = $kept"
magento_orders -e MODE=cleanup
[ "$(sql "SELECT state FROM sales_order WHERE entity_id = $kept")" = pending_payment ] \
  || fail "the cleanup canceled an order with a pending attempt"
echo "order $kept, aged 10 hours with a pending attempt: still pending_payment"
# A wallet scan after the invoice's expiry plus grace closes an attempt; this stands in for it.
sql "UPDATE openreceive_payments SET status = 'expired' WHERE reference = '$kept'"
sql "UPDATE sales_order SET updated_at = NOW() - INTERVAL 10 HOUR WHERE entity_id = $kept"
magento_orders -e MODE=cleanup
[ "$(sql "SELECT state FROM sales_order WHERE entity_id = $kept")" = canceled ] \
  || fail "the cleanup kept an order whose attempts are all closed"
echo "order $kept, every attempt closed: canceled by the cleanup"

step "A payment on an order the merchant canceled by hand"
dropped="$(place_order)"
late="$(mage bin/magento openreceive:test-invoice "$dropped" | sed -n 's/^Payment hash: //p')"
magento_orders -e MODE=cancel -e ORDER="$dropped"
curl -fsS -X POST "$wallet/settle/$late" >/dev/null
for _ in $(seq 1 10); do
  sleep 4
  mage bin/magento openreceive:reconcile >/dev/null
  [ "$(sql "SELECT status FROM openreceive_payments WHERE payment_hash = '$late'")" = settled ] && break
done
[ "$(sql "SELECT status FROM openreceive_payments WHERE payment_hash = '$late'")" = settled ] || fail "the late payment did not settle"
[ "$(sql "SELECT state FROM sales_order WHERE entity_id = $dropped")" = canceled ] || fail "the canceled order moved"
[ "$(sql "SELECT COUNT(*) FROM sales_invoice WHERE order_id = $dropped")" = 0 ] || fail "the canceled order was invoiced"
sql "SELECT CONCAT('comment: ', comment) FROM sales_order_status_history WHERE parent_id = $dropped AND comment LIKE 'OpenReceive%'"
doctor="$(mage bin/magento openreceive:doctor)"
[[ "$doctor" == *"paid while canceled, on hold or closed: #"* ]] || fail "the doctor does not list the paid canceled order"
printf '%s\n' "$doctor" | grep 'paid while'

if [ "$swap" = 1 ]; then
  # An order's pay page link, made by the module's own PayToken inside Magento.
  pay_url() {
    local protect token
    protect="$(sql "SELECT protect_code FROM sales_order WHERE entity_id = $1")"
    token="$(mage php -r 'require "vendor/autoload.php"; $env = include "app/etc/env.php"; echo OpenReceive\Payment\Model\PayToken::make((int) $argv[1], $argv[2], OpenReceive\Payment\Model\PayToken::newestKey($env["crypt"]["key"]));' "$1" "$protect")"
    echo "$base/openreceive/pay?order=$1&token=$token"
  }
  json() { php -r '$j = json_decode(stream_get_contents(STDIN), true); foreach (explode(".", $argv[1]) as $k) { $j = $j[$k] ?? null; } echo is_scalar($j) ? $j : json_encode($j);' "$1"; }
  swap_browser() {
    MODE="$1" PAY_URL="$2" OUT_DIR="${OPENRECEIVE_E2E_OUT:-$jar}" FAKE_LSC_CA="$jar/swap/ca.crt" TESTKIT_URL="$wallet" node "$here/swap.mjs"
  }
  node -e "require('node:module').createRequire(process.argv[1]).resolve('playwright')" "${PLAYWRIGHT_FROM:-$root/package.json}" 2>/dev/null \
    || fail "the swap leg needs Playwright (npm ci at the repository root)"

  step "A guest order paid with USDT on Solana through the test swap provider (Chromium)"
  swapped="$(place_order)"
  answer="$(swap_browser swap "$(pay_url "$swapped")")" || { echo "$answer"; fail "the swap payment"; }
  echo "$answer"
  swap_hash="$(printf '%s' "$answer" | json paymentHash)"
  for _ in $(seq 1 15); do
    [ "$(sql "SELECT state FROM sales_order WHERE entity_id = $swapped")" = processing ] && break
    sleep 2
  done
  sql "SELECT CONCAT('order #', increment_id, ': ', state, '/', status, ', total paid ', total_paid, ' ', order_currency_code) FROM sales_order WHERE entity_id = $swapped"
  sql "SELECT CONCAT('invoice #', increment_id, ': state ', state, ', transaction ', transaction_id) FROM sales_invoice WHERE order_id = $swapped"
  sql "SELECT CONCAT('payment row: ', status, IF(swap_data IS NULL, ', lightning', ', swap'), ', paid_at ', paid_at) FROM openreceive_payments WHERE payment_hash = '$swap_hash'"
  [ "$(sql "SELECT state FROM sales_order WHERE entity_id = $swapped")" = processing ] || fail "the swapped order is not processing"
  [ "$(sql "SELECT COUNT(*) FROM sales_invoice WHERE order_id = $swapped AND transaction_id = '$swap_hash' AND state = 2")" = 1 ] \
    || fail "no paid invoice with the swap's payment hash"
  [ "$(sql "SELECT CONCAT(status, IF(swap_data IS NULL, ' lightning', ' swap')) FROM openreceive_payments WHERE payment_hash = '$swap_hash'")" = "settled swap" ] \
    || fail "the swap's payment row is not a settled swap"

  step "A swap the test provider reports underpaid is refunded (Chromium)"
  refunded="$(place_order)"
  answer="$(swap_browser refund "$(pay_url "$refunded")")" || { echo "$answer"; fail "the swap refund"; }
  echo "$answer"
  [ "$(printf '%s' "$answer" | json refund.state)" = refund_pending ] || fail "the refund is not pending"
  [ "$(sql "SELECT state FROM sales_order WHERE entity_id = $refunded")" = pending_payment ] || fail "the refunded order moved"
  [ "$(sql "SELECT CONCAT(status, IF(swap_data IS NULL, ' lightning', ' swap')) FROM openreceive_payments WHERE payment_hash = '$(printf '%s' "$answer" | json paymentHash)'")" = "pending swap" ] \
    || fail "the refunded swap's payment row is not pending"
  echo "order $refunded: refund pending at the provider, still pending_payment"

  step "A swap whose deposit arrives after the order was canceled is refunded from the pay page (Chromium)"
  late_order="$(place_order)"
  late_url="$(pay_url "$late_order")"
  answer="$(swap_browser leave "$late_url")" || { echo "$answer"; fail "the swap the customer leaves"; }
  left_swap="$(printf '%s' "$answer" | json swap)"
  late_hash="$(printf '%s' "$answer" | json paymentHash)"
  magento_orders -e MODE=cancel -e ORDER="$late_order"
  [ "$(sql "SELECT state FROM sales_order WHERE entity_id = $late_order")" = canceled ] || fail "the order was not canceled"
  answer="$(SWAP="$left_swap" swap_browser late-refund "$late_url")" || { echo "$answer"; fail "the late swap refund"; }
  echo "$answer"
  [ "$(printf '%s' "$answer" | json refund.state)" = refund_pending ] || fail "the late refund is not pending"
  [ "$(sql "SELECT state FROM sales_order WHERE entity_id = $late_order")" = canceled ] || fail "the canceled order moved"
  [ "$(sql "SELECT CONCAT(status, IF(swap_data IS NULL, ' lightning', ' swap')) FROM openreceive_payments WHERE payment_hash = '$late_hash'")" = "pending swap" ] \
    || fail "the refunded swap's payment row is not pending"
  echo "order $late_order: canceled, its swap's refund pending at the provider"
fi

echo
echo "PASSED: order #$increment invoiced and in processing$([ "$swap" = 1 ] && echo "; swap leg passed")"
