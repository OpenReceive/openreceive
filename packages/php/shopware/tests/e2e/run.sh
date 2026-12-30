#!/usr/bin/env bash
#
# The Shopware plugin end to end, in Docker: Shopware 6 from the official
# project template (shopware/production) on MariaDB, served by PHP's own
# server, the plugin placed in custom/plugins the way a ZIP upload places
# it and installed with `plugin:install --activate` (Shopware then runs
# `composer require openreceive/shopware-plugin`, the plugin's
# executeComposerCommands), the TEST wallet's code saved through
# `openreceive:configure`, and then:
#
#   1. a guest buys a product through Shopware's own storefront checkout in
#      Chromium (Playwright, storefront.mjs), lands on the order's pay page,
#      the checkout element mints the invoice through POST
#      /openreceive/checkouts, the testkit settles it, and the order
#      transaction must be `paid`;
#   2. a guest who leaves the pay page unpaid: the testkit settles the
#      invoice and Shopware's scheduled task openreceive.reconcile marks the
#      transaction paid;
#   3. an order the merchant cancelled before the payment arrived stays
#      cancelled, the payment row is settled, and the doctor lists it.
#
# Only the testkit wallet is ever used: its code comes from
#   curl -s "$TESTKIT_URL/uri"      (default http://127.0.0.1:17890)
# and is piped straight into openreceive:configure, never printed; invoices
# are settled with POST $TESTKIT_URL/settle/<payment_hash>. Every container
# and the network are removed on exit (KEEP=1 keeps them).
#
#   packages/php/shopware/tests/e2e/run.sh
#
# Environment: SHOPWARE_VERSION (default 6.7.17.1; 6.6.10.x works too),
# OPENRECEIVE_E2E_WORK (a work directory; default a new temp dir; reusing
# one skips create-project), OPENRECEIVE_STANDALONE_DIR (the built
# standalone checkout; default packages/js/elements/dist/standalone, from
# npm run build:packages), OPENRECEIVE_E2E_PORT (default 18432),
# OPENRECEIVE_E2E_NAME (container name prefix; default or-shopware-e2e),
# TESTKIT_URL.
#
# OPENRECEIVE_E2E_SWAP=1 adds the swap leg (tests/e2e-php-swap): the TEST swap
# provider's code (the trial wallet stack's fake-lsc) saved with
# `openreceive:configure --lsc-uri-primary=-` and checked by the doctor, then
#   4. a guest pays with USDT on Solana: the element creates the swap, the
#      test provider completes it, the testkit settles the swap's invoice, and
#      the order transaction must be `paid`;
#   5. a guest's swap the test provider reports underpaid is refunded to a
#      Solana address through the element, and the transaction stays open;
#   6. a guest starts a swap and leaves, the merchant cancels the order, the
#      test provider reports a late deposit: a new browser finds the swap's
#      refund screen on the cancelled order's pay page and is refunded there.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../../../.." && pwd)"
work="${OPENRECEIVE_E2E_WORK:-$(mktemp -d)}"
standalone="${OPENRECEIVE_STANDALONE_DIR:-$repo/packages/js/elements/dist/standalone}"
testkit="${TESTKIT_URL:-http://127.0.0.1:17890}"
port="${OPENRECEIVE_E2E_PORT:-18432}"
version="${SHOPWARE_VERSION:-6.7.17.1}"
php_version="${PHP_VERSION:-8.3}"
base="http://127.0.0.1:$port"
name="${OPENRECEIVE_E2E_NAME:-or-shopware-e2e}"
swap="${OPENRECEIVE_E2E_SWAP:-0}"
image="or-shopware-php:e2e-$php_version"
playwright="mcr.microsoft.com/playwright:v1.65.0-noble"
user="$(id -u):$(id -g)"

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'E2E FAILED: %s\n' "$*" >&2; exit 1; }
cleanup() {
  if [ "${KEEP:-0}" = 1 ]; then return; fi
  docker rm -f "$name-web" "$name-db" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

[ -f "$standalone/openreceive-checkout.js" ] || fail "no standalone checkout in $standalone: run npm run build:packages"
curl -sf "$testkit/uri" -o /dev/null || fail "the testkit wallet is not answering at $testkit"
mkdir -p "$work/swap"
# The shop's containers: on the run's network, and with the swap leg also on
# the trial network (fake-lsc by name) trusting its CA.
shop_args=(--network "$name")
if [ "$swap" = 1 ]; then
  step "The test swap provider"
  swap_network="$("$repo/tests/e2e-php-swap/prepare.sh" "$work/swap")"
  echo "fake-lsc on the $swap_network network; its code is in a private file"
  shop_args+=(--network "$swap_network" -v "$work/swap/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro")
fi

shop_env="$work/shop.env"
php_run() {
  docker run --rm -i --user "$user" "${shop_args[@]}" --env-file "$shop_env" -e HOME=/tmp \
    -v "$work/composer-cache:/composer-cache" -v "$work:/work" -w /work/shop "$image" "$@"
}
console() { php_run php bin/console "$@"; }
sql() { docker exec "$name-db" mariadb -uroot -pe2e shopware -N -e "$1"; }
playwright_run() {
  docker run --rm --network host --user "$user" -e HOME=/tmp -e npm_config_cache=/npm-cache \
    -e SHOP_URL="$base" -e TESTKIT_URL="$testkit" -e OUT_DIR=/out -e FAKE_LSC_CA=/swap/ca.crt "$@" \
    -v "$work/npm-cache:/npm-cache" -v "$work/out:/out" -v "$work/pw:/pw" -v "$here:/e2e:ro" \
    -v "$work/swap:/swap:ro" -v "$repo/tests/e2e-php-swap:/e2e-swap:ro" "$playwright" \
    sh -c 'cd /pw && { [ -d node_modules/playwright ] || { npm init -y >/dev/null && npm install --no-audit --no-fund --loglevel=error playwright@1.65.0 >/dev/null; }; } && cp /e2e/storefront.mjs /e2e-swap/swap-leg.mjs . && node storefront.mjs'
}
admin_token() {
  curl -fsS -X POST "$base/api/oauth/token" -H 'Content-Type: application/json' \
    -d '{"grant_type":"password","client_id":"administration","scopes":"write","username":"admin","password":"shopware"}' \
    | php -r 'echo json_decode(stream_get_contents(STDIN), true)["access_token"];'
}
field() { php -r '$j = json_decode(file_get_contents($argv[1]), true); foreach (explode(".", $argv[2]) as $k) { $j = $j[$k] ?? null; } echo is_scalar($j) ? $j : json_encode($j);' "$1" "$2"; }

echo "== work directory $work"
mkdir -p "$work/composer-cache" "$work/npm-cache" "$work/out" "$work/pw"
rm -f "$work/out/"*

step "PHP $php_version image"
docker build -q --build-arg PHP_VERSION="$php_version" -t "$image" "$here" >/dev/null

docker network create "$name" >/dev/null
docker run -d --name "$name-db" --network "$name" -e MARIADB_ROOT_PASSWORD=e2e -e MARIADB_DATABASE=shopware mariadb:11.4 >/dev/null
# The shop's own settings, as real environment variables: Symfony lets them
# win over the template's .env, which this script never reads.
cat > "$shop_env" <<ENV
APP_ENV=prod
APP_DEBUG=0
APP_SECRET=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
APP_URL=$base
DATABASE_URL=mysql://root:e2e@$name-db:3306/shopware
MAILER_DSN=null://null
SHOPWARE_ES_ENABLED=0
SHOPWARE_HTTP_CACHE_ENABLED=0
LOCK_DSN=flock
COMPOSER_HOME=/tmp/composer
COMPOSER_CACHE_DIR=/composer-cache
PHP_CLI_SERVER_WORKERS=4
ENV

if [ ! -f "$work/shop/bin/console" ] || [ "$(cat "$work/shop/.or-version" 2>/dev/null)" != "$version" ]; then
  step "Shopware $version (composer create-project shopware/production)"
  rm -rf "$work/shop"
  docker run --rm --user "$user" -e HOME=/tmp -e COMPOSER_CACHE_DIR=/composer-cache -v "$work/composer-cache:/composer-cache" \
    -v "$work:/work" -w /work "$image" composer create-project --no-interaction --no-progress "shopware/production:$version" shop 2>&1 \
    | grep -E 'Installing shopware/core|Error|error' || true
  echo "$version" > "$work/shop/.or-version"
fi
[ -f "$work/shop/bin/console" ] || fail "create-project did not make a shop"

for _ in $(seq 1 60); do
  docker exec "$name-db" mariadb -uroot -pe2e -e 'SELECT 1' >/dev/null 2>&1 && break
  sleep 1
done
step "system:install --basic-setup"
console system:install --basic-setup --create-database --drop-database --force --no-interaction > "$work/out/system-install.log" 2>&1 \
  || { tail -20 "$work/out/system-install.log"; fail "system:install"; }
echo "installed (log in $work/out/system-install.log)"

step "The plugin in custom/plugins, as a ZIP upload places it"
plugin="$work/shop/custom/plugins/OpenReceivePayment"
rm -rf "$plugin" "$work/engine"
mkdir -p "$plugin" "$work/engine" "$plugin/src/Resources/public/checkout"
tar -C "$repo/packages/php/shopware" --exclude=./vendor --exclude=./composer.lock --exclude=./.phpunit.cache --exclude=./tests \
  --exclude=./phpstan.neon --exclude=./phpunit.xml -cf - . | tar -C "$plugin" -xf -
cp "$standalone/openreceive-checkout.js" "$standalone/openreceive-checkout.css" "$plugin/src/Resources/public/checkout/"
[ -f "$standalone/MANIFEST.json" ] && cp "$standalone/MANIFEST.json" "$plugin/src/Resources/public/checkout/"
# The engine in this checkout stands in for the Packagist release the
# plugin's composer.json names.
for entry in src composer.json LICENSE README.md; do cp -r "$repo/packages/php/openreceive/$entry" "$work/engine/"; done
php -r '$f = $argv[1]; $j = json_decode(file_get_contents($f), true); unset($j["repositories"], $j["config"], $j["require-dev"], $j["autoload-dev"], $j["scripts"]); file_put_contents($f, json_encode($j, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n");' "$plugin/composer.json"
plugin_version="$(php -r 'echo json_decode(file_get_contents($argv[1]), true)["version"];' "$plugin/composer.json")"
php_run composer config repositories.openreceive-engine \
  "{\"type\":\"path\",\"url\":\"/work/engine\",\"options\":{\"symlink\":false,\"versions\":{\"openreceive/openreceive\":\"$plugin_version\"}}}"

step "plugin:install --activate (Shopware runs composer require for it)"
console plugin:refresh >/dev/null
console plugin:install --activate OpenReceivePayment 2>&1 | grep -E 'installed|ERROR|rror' || true
grep -q '"openreceive/shopware-plugin"' "$work/shop/composer.json" || fail "Shopware did not require the plugin with Composer"
[ -f "$work/shop/vendor/openreceive/openreceive/src/Server/Engine.php" ] || fail "the engine was not installed into the shop's vendor/"
[ "$(sql "SELECT value FROM openreceive_meta WHERE \`key\` = 'schema_version'")" = 1 ] || fail "the migration did not make the tables"
[ "$(sql "SELECT active FROM payment_method WHERE technical_name = 'payment_openreceive_lightning'")" = 0 ] || fail "the method is on before a wallet code"
echo "composer.json requires openreceive/shopware-plugin; vendor/openreceive/openreceive installed; tables made; method off"
console cache:clear >/dev/null

step "The shop on $base"
docker run -d --name "$name-web" --user "$user" "${shop_args[@]}" --env-file "$shop_env" -e HOME=/tmp \
  -p "127.0.0.1:$port:8000" -v "$work:/work" -w /work/shop "$image" php -S 0.0.0.0:8000 -t public >/dev/null
for _ in $(seq 1 60); do
  curl -sf -o /dev/null "$base/" && break
  sleep 1
done
curl -sf -o /dev/null "$base/" || fail "the storefront does not answer"

step "Configure the test wallet; the doctor"
curl -fsS "$testkit/uri" | console openreceive:configure --nwc-uri=-
if [ "$swap" = 1 ]; then
  console openreceive:configure --lsc-uri-primary=- < "$work/swap/lsc-uri"
fi
console openreceive:doctor || fail "the doctor is not happy"
[ "$(sql "SELECT LOCATE('walletconnect', configuration_value) FROM system_config WHERE configuration_key = 'OpenReceivePayment.config.nwcUri'")" = 0 ] \
  || fail "the code is stored in plain text"
echo "system_config holds the code sealed"

step "The admin API: a bad code is refused and nothing changes; the stored value round-trips"
token="$(admin_token)"
before="$(sql "SELECT configuration_value FROM system_config WHERE configuration_key = 'OpenReceivePayment.config.nwcUri'")"
code="$(curl -s -o "$work/out/refused.json" -w '%{http_code}' -X POST "$base/api/_action/system-config/batch" \
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -d '{"null":{"OpenReceivePayment.config.nwcUri":"nostr+walletconnect://not-a-wallet-code"}}')"
[ "$code" = 400 ] || fail "a bad code answered $code"
grep -q OPENRECEIVE__CODE_REJECTED "$work/out/refused.json" || fail "the refusal is not the plugin's"
[ "$(sql "SELECT configuration_value FROM system_config WHERE configuration_key = 'OpenReceivePayment.config.nwcUri'")" = "$before" ] || fail "a refused code changed the setting"
stored="$(curl -fsS "$base/api/_action/system-config?domain=OpenReceivePayment.config" -H "Authorization: Bearer $token" \
  | php -r 'echo json_encode(["null" => json_decode(stream_get_contents(STDIN), true)]);')"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$base/api/_action/system-config/batch" \
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' -d "$stored")"
[ "$code" = 204 ] || fail "saving the config page unchanged answered $code"
[ "$(sql "SELECT configuration_value FROM system_config WHERE configuration_key = 'OpenReceivePayment.config.nwcUri'")" = "$before" ] || fail "an unchanged save changed the code"
echo "bad code: 400 OPENRECEIVE__CODE_REJECTED, nothing saved; unchanged config page save: 204"

step "Strangers are refused"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$base/openreceive/checkouts" -H 'Content-Type: application/json' \
  -d "{\"reference\":\"$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')\"}")"
[ "$code" = 403 ] || fail "a checkout for a stranger's order answered $code"
code="$(curl -s -o /dev/null -w '%{http_code}' "$base/openreceive/pay/$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')")"
[ "$code" = 404 ] || fail "an unknown deep-link code answered $code"
echo "no grant: 403; unknown deep-link code: 404"

step "1. A guest checks out in the storefront and pays (Chromium)"
playwright_run || fail "the storefront checkout (screenshots in $work/out)"
result="$work/out/result.json"
order_id="$(field "$result" orderId)"
hash="$(field "$result" paymentHash)"
[ "$(field "$result" transactions.0.state)" = paid ] || fail "the order transaction is not paid"
[ "$(field "$result" carriesReturnUrl)" = 1 ] || fail "the pay page lost Shopware's return URL"
[ "$(field "$result" continuedTo)" = /checkout/finish ] || fail "the customer did not reach Shopware's finish page"

step "Evidence in MariaDB"
sql "SELECT CONCAT('order ', o.order_number, ': order ', os.technical_name, ', transaction ', ts.technical_name, ' (', pm.technical_name, '), ', ROUND(o.amount_total, 2), ' ', c.iso_code)
       FROM \`order\` o JOIN state_machine_state os ON os.id = o.state_id JOIN currency c ON c.id = o.currency_id
       JOIN order_transaction ot ON ot.order_id = o.id AND ot.version_id = o.version_id
       JOIN state_machine_state ts ON ts.id = ot.state_id JOIN payment_method pm ON pm.id = ot.payment_method_id
      WHERE o.id = UNHEX('$order_id') AND o.version_id = UNHEX('0fa91ce3e96a4bc2be4bd9ce752c3425')"
sql "SELECT CONCAT('transaction history: ', fs.technical_name, ' -> ', ts.technical_name, ' at ', h.created_at)
       FROM state_machine_history h JOIN state_machine_state fs ON fs.id = h.from_state_id JOIN state_machine_state ts ON ts.id = h.to_state_id
      WHERE h.entity_name = 'order_transaction' AND h.referenced_id = (SELECT id FROM order_transaction WHERE order_id = UNHEX('$order_id') LIMIT 1)"
sql "SELECT CONCAT('payment row: ', status, ', paid_at ', paid_at, ', hash ', payment_hash) FROM openreceive_payments WHERE reference = '$order_id'"
[ "$(sql "SELECT status FROM openreceive_payments WHERE payment_hash = '$hash'")" = settled ] || fail "the payment row is not settled"
order_number="$(field "$result" orderNumber)"

step "2. A guest leaves the pay page unpaid; the scheduled task settles it"
playwright_run -e MODE=leave || fail "the second checkout (screenshots in $work/out)"
left="$work/out/leave-result.json"
left_order="$(field "$left" orderId)"
left_hash="$(field "$left" paymentHash)"
[ "$(field "$left" transactions.0.state)" = open ] || fail "the unpaid order's transaction is not open"
curl -fsS -X POST "$testkit/settle/$left_hash" >/dev/null
console scheduled-task:register >/dev/null
for _ in $(seq 1 10); do
  sleep 4
  console scheduled-task:run-single openreceive.reconcile >/dev/null
  [ "$(sql "SELECT status FROM openreceive_payments WHERE payment_hash = '$left_hash'")" = settled ] && break
done
[ "$(sql "SELECT ts.technical_name FROM order_transaction ot JOIN state_machine_state ts ON ts.id = ot.state_id WHERE ot.order_id = UNHEX('$left_order')")" = paid ] \
  || fail "the scheduled task did not mark the order paid"
echo "order $(field "$left" orderNumber): paid by the scheduled task openreceive.reconcile"

step "3. The merchant cancels an order; its late payment leaves it cancelled"
playwright_run -e MODE=leave || fail "the third checkout (screenshots in $work/out)"
dropped="$(field "$left" orderId)"
dropped_hash="$(field "$left" paymentHash)"
dropped_tx="$(sql "SELECT LOWER(HEX(id)) FROM order_transaction WHERE order_id = UNHEX('$dropped')")"
token="$(admin_token)"
curl -fsS -o /dev/null -X POST "$base/api/_action/order/$dropped/state/cancel" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' -d '{}'
curl -fsS -o /dev/null -X POST "$base/api/_action/order_transaction/$dropped_tx/state/cancel" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' -d '{}'
curl -fsS -X POST "$testkit/settle/$dropped_hash" >/dev/null
for _ in $(seq 1 10); do
  sleep 4
  console openreceive:reconcile >/dev/null
  [ "$(sql "SELECT status FROM openreceive_payments WHERE payment_hash = '$dropped_hash'")" = settled ] && break
done
[ "$(sql "SELECT status FROM openreceive_payments WHERE payment_hash = '$dropped_hash'")" = settled ] || fail "the late payment did not settle"
[ "$(sql "SELECT ts.technical_name FROM order_transaction ot JOIN state_machine_state ts ON ts.id = ot.state_id WHERE ot.id = UNHEX('$dropped_tx')")" = cancelled ] \
  || fail "the cancelled order's transaction moved"
doctor="$(console openreceive:doctor || true)"
[[ "$doctor" == *"$(field "$left" orderNumber) (order cancelled, payment cancelled)"* ]] || fail "the doctor does not list the paid cancelled order"
printf '%s\n' "$doctor" | grep 'paid while'

if [ "$swap" = 1 ]; then
  transaction_state() { sql "SELECT ts.technical_name FROM order_transaction ot JOIN state_machine_state ts ON ts.id = ot.state_id WHERE ot.order_id = UNHEX('$1')"; }
  payment_row() { sql "SELECT CONCAT(status, IF(swap_data IS NULL, ' lightning', ' swap')) FROM openreceive_payments WHERE payment_hash = '$1'"; }

  step "4. A guest pays with USDT on Solana through the test swap provider (Chromium)"
  playwright_run -e MODE=swap || fail "the swap payment (screenshots in $work/out)"
  swapped="$work/out/swap-result.json"
  [ "$(field "$swapped" transactions.0.state)" = paid ] || fail "the swapped order's transaction is not paid"
  [ "$(transaction_state "$(field "$swapped" orderId)")" = paid ] || fail "the swapped order's transaction is not paid in MariaDB"
  [ "$(payment_row "$(field "$swapped" paymentHash)")" = "settled swap" ] || fail "the swap's payment row is not a settled swap"
  [ "$(field "$swapped" continuedTo)" = /checkout/finish ] || fail "the swap customer did not reach Shopware's finish page"
  echo "order $(field "$swapped" orderNumber): paid by a $(field "$swapped" depositAmount) swap (test provider order $(field "$swapped" providerOrderId))"

  step "5. A swap the test provider reports underpaid is refunded (Chromium)"
  playwright_run -e MODE=refund || fail "the swap refund (screenshots in $work/out)"
  refunded="$work/out/refund-result.json"
  [ "$(field "$refunded" refund.state)" = refund_pending ] || fail "the refund is not pending"
  [ "$(transaction_state "$(field "$refunded" orderId)")" = open ] || fail "the refunded order's transaction moved"
  [ "$(payment_row "$(field "$refunded" paymentHash)")" = "pending swap" ] || fail "the refunded swap's payment row is not pending"
  echo "order $(field "$refunded" orderNumber): refund pending at the provider, transaction open"

  step "6. A swap whose deposit arrives after the order was cancelled is refunded from the pay page (Chromium)"
  playwright_run -e MODE=late-refund || fail "the late swap refund (screenshots in $work/out)"
  late="$work/out/late-refund-result.json"
  [ "$(field "$late" refund.state)" = refund_pending ] || fail "the late refund is not pending"
  [ "$(transaction_state "$(field "$late" orderId)")" = cancelled ] || fail "the cancelled order's transaction moved"
  [ "$(payment_row "$(field "$late" paymentHash)")" = "pending swap" ] || fail "the refunded swap's payment row is not pending"
  echo "order $(field "$late" orderNumber): cancelled, its swap's refund pending at the provider"
fi

echo
echo "E2E PASSED on Shopware $version (swap leg: $([ "$swap" = 1 ] && echo on || echo off)): order $order_number's transaction is paid (payment $hash); screenshots and result.json in $work/out"
