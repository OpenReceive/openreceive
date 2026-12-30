#!/usr/bin/env bash
#
# The plugin end to end, in Docker: a Sylius 2 shop (sylius/test-application
# with the OpenReceive bundle and this plugin from the path repositories, on
# the newest Sylius the PHP image resolves) over MariaDB, its default demo
# fixtures, the shop's frontend built, and an "OPENRECEIVE" payment method
# whose wallet code is the TESTKIT wallet's. An order is placed through the
# shop API, paid on the shop's own pay page in Chromium (Playwright): the
# checkout element mints the invoice through POST /openreceive/checkouts, the
# testkit settles it, and Sylius's order must end up paid. Opened again by
# its token link, that order's thank-you page loads nothing of the checkout.
#
# Only the testkit wallet is ever used: its code comes from
#   curl -s "$TESTKIT_URL/uri"      (default http://127.0.0.1:17890)
# and is written to a private file in the work directory, never printed.
# Every container, the network and the volume are removed on exit.
#
#   packages/php/sylius/tests/E2E/run.sh
#
# Environment: OPENRECEIVE_E2E_WORK (a work directory; default a new temp
# dir), OPENRECEIVE_STANDALONE_DIR (the built standalone checkout; default
# packages/js/elements/dist/standalone, from npm run build:packages),
# OPENRECEIVE_E2E_PORT (default 18431), OPENRECEIVE_E2E_NAME (container
# name prefix; default or-sylius-e2e), TESTKIT_URL.
#
# OPENRECEIVE_E2E_SWAP=1 adds the swap leg (tests/e2e-php-swap): the method
# gets the TEST swap provider's code (the trial wallet stack's fake-lsc)
# through openreceive:configure, and two more customers check out. One pays
# with USDT on Solana: the element creates the swap, the test provider
# completes it, the testkit settles the swap's invoice, and the order must be
# paid. The other's swap is reported underpaid by the test provider and
# refunded to a Solana address through the element; that order stays unpaid.
# Two more leave a swap waiting. One order is then cancelled in the admin
# panel, the other paid with a new Lightning invoice; the test provider
# reports each swap's deposit late, and a new browser that holds the order's
# token finds the swap's refund screen on the thank-you page and on the
# order's own page, with no checkout, and is refunded there. A browser
# without the token gets nothing, and neither order moves.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../../../.." && pwd)"
work="${OPENRECEIVE_E2E_WORK:-$(mktemp -d)}"
standalone="${OPENRECEIVE_STANDALONE_DIR:-$repo/packages/js/elements/dist/standalone}"
testkit="${TESTKIT_URL:-http://127.0.0.1:17890}"
port="${OPENRECEIVE_E2E_PORT:-18431}"
name="${OPENRECEIVE_E2E_NAME:-or-sylius-e2e}"
swap="${OPENRECEIVE_E2E_SWAP:-0}"
image="or-sylius-php:e2e"
playwright="mcr.microsoft.com/playwright:v1.65.0-noble"
user="$(id -u):$(id -g)"

cleanup() {
  docker rm -f "$name-web" "$name-db" "$name-browser" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  docker volume rm "$name-db" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

[ -f "$standalone/openreceive-checkout.js" ] || { echo "No standalone checkout in $standalone: run npm run build:packages" >&2; exit 1; }
curl -sf "$testkit/uri" -o /dev/null || { echo "The testkit wallet is not answering at $testkit" >&2; exit 1; }
mkdir -p "$work/swap"
if [ "$swap" = 1 ]; then
  echo "== the test swap provider"
  swap_network="$("$repo/tests/e2e-php-swap/prepare.sh" "$work/swap")"
  echo "fake-lsc on the $swap_network network; its code is in a private file"
fi

echo "== work directory $work"
app="$work/packages/php/sylius"
# OPENRECEIVE_E2E_REUSE=1 keeps a previous run's vendor/ and built frontend
# and copies only the sources again.
fresh=1
if [ "${OPENRECEIVE_E2E_REUSE:-}" = 1 ] && [ -d "$app/vendor/sylius/test-application/public/build/shop" ]; then
  fresh=0
fi
mkdir -p "$work/packages/php" "$work/out" "$work/composer-cache" "$work/npm-cache"
for package in openreceive symfony sylius; do
  if [ "$fresh" = 1 ]; then
    rm -rf "$work/packages/php/$package"
  fi
  mkdir -p "$work/packages/php/$package"
  tar -C "$repo/packages/php/$package" --exclude=./vendor --exclude=./var --exclude=./.phpunit.cache \
    --exclude=./composer.json --exclude=./composer.lock -cf - . | tar -C "$work/packages/php/$package" -xf -
  cp "$repo/packages/php/$package/composer.json" "$work/packages/php/$package/composer.json"
done
rm -rf "$app/var/cache"
# The newest Sylius this PHP resolves (the committed lock pins PHP 8.2, so 2.2).
php -r '$f = $argv[1]; $j = json_decode(file_get_contents($f), true); unset($j["config"]["platform"]); file_put_contents($f, json_encode($j, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES));' "$app/composer.json"
mkdir -p "$app/public"
cp "$standalone/openreceive-checkout.js" "$standalone/openreceive-checkout.css" "$app/public/"
# The skeleton entry points the test application's webpack config imports.
mkdir -p "$app/assets/shop" "$app/assets/admin"
echo '{"controllers": {}, "entrypoints": []}' > "$app/assets/controllers.json"
for side in shop admin; do
  echo '{"controllers": {}, "entrypoints": []}' > "$app/assets/$side/controllers.json"
  : > "$app/assets/$side/entrypoint.js"
done
umask 077
curl -sf "$testkit/uri" > "$work/nwc-uri"
umask 022

# An environment of its own: the test application's prod config wants a
# Doctrine cache adapter Sylius no longer installs, and its test config swaps
# the wallet for the fake. "e2e" gets neither.
cat > "$work/app.env" <<ENV
APP_ENV=e2e
APP_DEBUG=0
APP_SECRET=openreceive-e2e
APP_CACHE_DIR=/work/packages/php/sylius/var/cache
APP_LOG_DIR=/work/packages/php/sylius/var/log
SYLIUS_TEST_APP_BUNDLES_PATH=tests/TestApplication/config/bundles.php
SYLIUS_TEST_APP_CONFIGS_TO_IMPORT=@OpenReceiveSyliusPlugin/tests/TestApplication/config/config.yaml
SYLIUS_TEST_APP_ROUTES_TO_IMPORT=@OpenReceiveSyliusPlugin/tests/TestApplication/config/routes.yaml
DATABASE_URL=mysql://root:e2e@$name-db:3306/sylius_e2e?serverVersion=11.4.0-MariaDB&charset=utf8mb4
SYLIUS_PAYMENT_ENCRYPTION_KEY_PATH=/work/packages/php/sylius/var/encryption.key
SYLIUS_MESSENGER_TRANSPORT_PAYMENT_REQUEST_DSN=sync://
SYLIUS_MESSENGER_TRANSPORT_PAYMENT_REQUEST_FAILED_DSN=sync://
SYLIUS_MESSENGER_TRANSPORT_MAIN_DSN=sync://
SYLIUS_MESSENGER_TRANSPORT_MAIN_FAILED_DSN=sync://
SYLIUS_MESSENGER_TRANSPORT_CATALOG_PROMOTION_REMOVAL_DSN=sync://
SYLIUS_MESSENGER_TRANSPORT_CATALOG_PROMOTION_REMOVAL_FAILED_DSN=sync://
MAILER_DSN=null://null
PHP_CLI_SERVER_WORKERS=4
OPENRECEIVE_E2E_NWC_FILE=/work/nwc-uri
ENV

echo "== PHP image"
docker build -q -t "$image" "$here" >/dev/null

docker network create "$name" >/dev/null
docker volume create "$name-db" >/dev/null
docker run -d --name "$name-db" --network "$name" -v "$name-db:/var/lib/mysql" \
  -e MARIADB_ROOT_PASSWORD=e2e -e MARIADB_DATABASE=sylius_e2e mariadb:11.4 >/dev/null

php_run() {
  docker run --rm --user "$user" --network "$name" --env-file "$work/app.env" -e HOME=/tmp \
    -e COMPOSER_CACHE_DIR=/composer-cache -v "$work/composer-cache:/composer-cache" \
    -v "$work:/work" -w /work/packages/php/sylius "$image" "$@"
}

if [ "$fresh" = 1 ]; then
  echo "== composer update (plugin and bundle from the path repositories)"
  php_run composer update --no-interaction --no-progress --prefer-dist 2>&1 | grep -E 'Locking (sylius/sylius|openreceive/)|Symlinking|Writing lock' || true

  echo "== shop frontend (webpack)"
  # --install-links: the test application's file: dependencies get their own
  # packages; webpack below 5.109 is what Encore and the Stimulus bridge support.
  docker run --rm --user "$user" -e HOME=/tmp -e npm_config_cache=/npm-cache -v "$work/npm-cache:/npm-cache" \
    -v "$work:/work" -w /work/packages/php/sylius/vendor/sylius/test-application node:26 \
    sh -c 'npm install --install-links --no-audit --no-fund --loglevel=error --save-dev webpack@~5.108.0 && npm run build' 2>&1 | grep -E 'compiled|rror' || true
  [ -f "$app/vendor/sylius/test-application/public/build/shop/entrypoints.json" ] || { echo "The shop frontend did not build" >&2; exit 1; }
fi
php_run composer show sylius/sylius 2>/dev/null | grep -E '^versions' || true

echo "== database, migrations (Sylius's and the plugin's), fixtures"
for _ in $(seq 1 60); do
  docker exec "$name-db" mariadb -uroot -pe2e -e 'SELECT 1' >/dev/null 2>&1 && break
  sleep 1
done
php_run vendor/bin/console sylius:payment:generate-key -n >/dev/null
php_run vendor/bin/console doctrine:migrations:migrate -n 2>&1 | tail -2
php_run vendor/bin/console sylius:fixtures:load default -n 2>&1 | tail -1
php_run vendor/bin/console assets:install vendor/sylius/test-application/public -n 2>&1 | tail -1
php_run vendor/bin/console cache:clear -n 2>&1 | tail -1
setup="$(php_run php tests/E2E/setup.php)"
echo "shop: $setup"
web_args=()
if [ "$swap" = 1 ]; then
  echo "== the test swap provider's code, through openreceive:configure"
  docker run --rm -i --user "$user" --network "$name" --env-file "$work/app.env" -e HOME=/tmp \
    -v "$work:/work" -w /work/packages/php/sylius "$image" \
    vendor/bin/console openreceive:configure --lsc-uri-primary=- < "$work/swap/lsc-uri"
  # The shop reaches fake-lsc by name on the trial network and trusts its CA.
  web_args=(-v "$work/swap/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro")
fi

echo "== shop on http://127.0.0.1:$port"
docker run -d --name "$name-web" --user "$user" --network "$name" --env-file "$work/app.env" -e HOME=/tmp \
  "${web_args[@]}" -p "127.0.0.1:$port:8000" -v "$work:/work" -w /work/packages/php/sylius "$image" \
  php -S 0.0.0.0:8000 -t vendor/sylius/test-application/public >/dev/null
if [ "$swap" = 1 ]; then docker network connect "$swap_network" "$name-web"; fi
for _ in $(seq 1 60); do
  curl -sf -o /dev/null "http://127.0.0.1:$port/en_US/" && break
  sleep 1
done

# The customer in Chromium: MODE bitcoin (default), swap, refund, late-refund
# or late-paid (pay.mjs).
customer() {
  docker run --rm --name "$name-browser" --network host --user "$user" -e HOME=/tmp -e npm_config_cache=/npm-cache \
    -e SHOP_URL="http://127.0.0.1:$port" -e TESTKIT_URL="$testkit" -e SHOP_SETUP="$setup" -e OUT_DIR=/out \
    -e MODE="$1" -e FAKE_LSC_CA=/swap/ca.crt -v "$work/swap:/swap:ro" \
    -v "$work/npm-cache:/npm-cache" -v "$work/out:/out" -v "$here:/e2e:ro" \
    -v "$repo/tests/e2e-php-swap:/e2e-swap:ro" "$playwright" \
    sh -c 'mkdir -p /tmp/pw && cd /tmp/pw && npm init -y >/dev/null && npm install --no-audit --no-fund --loglevel=error playwright@1.65.0 >/dev/null && cp /e2e/pay.mjs /e2e-swap/swap-leg.mjs . && node pay.mjs'
}
sql() { docker exec "$name-db" mariadb -uroot -pe2e sylius_e2e -N -e "$1"; }

echo "== the customer pays (Chromium)"
customer bitcoin

echo "== the order in MariaDB"
token="$(php -r 'echo json_decode(file_get_contents($argv[1]), true)["token"];' "$work/out/result.json")"
docker exec "$name-db" mariadb -uroot -pe2e sylius_e2e -e "
  SELECT o.number, o.state, o.checkout_state, o.payment_state, p.state AS payment, m.code AS method
    FROM sylius_order o JOIN sylius_payment p ON p.order_id = o.id JOIN sylius_payment_method m ON m.id = p.method_id
   WHERE o.token_value = '$token';
  SELECT r.action, r.state FROM sylius_payment_request r JOIN sylius_payment p ON p.id = r.payment_id JOIN sylius_order o ON o.id = p.order_id
   WHERE o.token_value = '$token' ORDER BY r.created_at;
  SELECT reference, status, payment_hash, paid_at FROM openreceive_payments;"
paid="$(docker exec "$name-db" mariadb -uroot -pe2e sylius_e2e -N -e "SELECT payment_state FROM sylius_order WHERE token_value = '$token'")"
if [ "$paid" != "paid" ]; then
  echo "E2E FAILED: the order's payment state is '$paid'" >&2
  grep -hiE 'CRITICAL|ERROR' "$app/var/log/"*.log 2>/dev/null | tail -20 >&2 || true
  exit 1
fi

if [ "$swap" = 1 ]; then
  swap_failed() {
    echo "E2E FAILED: $*" >&2
    grep -hiE 'CRITICAL|ERROR' "$app/var/log/"*.log 2>/dev/null | tail -20 >&2 || true
    exit 1
  }
  field() { php -r '$j = json_decode(file_get_contents($argv[1]), true); foreach (explode(".", $argv[2]) as $k) { $j = $j[$k] ?? null; } echo is_scalar($j) ? $j : json_encode($j);' "$1" "$2"; }

  echo "== a customer pays with USDT on Solana through the test swap provider (Chromium)"
  customer swap || swap_failed "the swap payment (screenshots in $work/out)"
  swapped="$(field "$work/out/result-swap.json" token)"
  swap_hash="$(field "$work/out/result-swap.json" paymentHash)"
  sql "SELECT CONCAT('order #', o.number, ': ', o.state, ', payment ', o.payment_state, ' (', p.state, ')')
         FROM sylius_order o JOIN sylius_payment p ON p.order_id = o.id WHERE o.token_value = '$swapped'"
  sql "SELECT CONCAT('payment row: ', status, IF(swap_data IS NULL, ', lightning', ', swap'), ', paid_at ', paid_at) FROM openreceive_payments WHERE payment_hash = '$swap_hash'"
  [ "$(sql "SELECT payment_state FROM sylius_order WHERE token_value = '$swapped'")" = paid ] || swap_failed "the swapped order is not paid"
  [ "$(sql "SELECT CONCAT(status, IF(swap_data IS NULL, ' lightning', ' swap')) FROM openreceive_payments WHERE payment_hash = '$swap_hash'")" = "settled swap" ] \
    || swap_failed "the swap's payment row is not a settled swap"

  echo "== a swap the provider reports underpaid is refunded (Chromium)"
  customer refund || swap_failed "the swap refund (screenshots in $work/out)"
  refunded="$(field "$work/out/result-refund.json" token)"
  refund_hash="$(field "$work/out/result-refund.json" paymentHash)"
  [ "$(field "$work/out/result-refund.json" refund.state)" = refund_pending ] || swap_failed "the refund is not pending"
  [ "$(sql "SELECT payment_state FROM sylius_order WHERE token_value = '$refunded'")" = awaiting_payment ] || swap_failed "the refunded order moved"
  [ "$(sql "SELECT CONCAT(status, IF(swap_data IS NULL, ' lightning', ' swap')) FROM openreceive_payments WHERE payment_hash = '$refund_hash'")" = "pending swap" ] \
    || swap_failed "the refunded swap's payment row is not pending"
  echo "order #$(field "$work/out/result-refund.json" number): refund pending at the provider, payment state awaiting_payment"

  # A deposit that arrives after the order closed: mode, the order's state and
  # payment state before and after, and the page the refund is asked on.
  late_refund() {
    customer "$1" || swap_failed "the late swap refund, mode $1 (screenshots in $work/out)"
    local result="$work/out/result-$1.json"
    local late_token late_hash
    late_token="$(field "$result" token)"
    late_hash="$(field "$result" paymentHash)"
    [ "$(field "$result" refund.state)" = refund_pending ] || swap_failed "the late refund is not pending"
    [ "$(field "$result" refund.reason)" = late_deposit ] || swap_failed "the refund is not for a late deposit"
    [ "$(sql "SELECT CONCAT(state, '/', payment_state) FROM sylius_order WHERE token_value = '$late_token'")" = "$2" ] || swap_failed "the order moved from $2"
    [ "$(sql "SELECT CONCAT(status, IF(swap_data IS NULL, ' lightning', ' swap')) FROM openreceive_payments WHERE payment_hash = '$late_hash'")" = "pending swap" ] \
      || swap_failed "the refunded swap's payment row is not pending"
    echo "order #$(field "$result" number): $2, its swap's refund pending at the provider, asked on $3"
  }

  echo "== a swap whose deposit arrives after the order was cancelled is refunded from the thank-you page (Chromium)"
  late_refund late-refund cancelled/cancelled "the thank-you page"

  echo "== a swap whose deposit arrives after the order was paid by Lightning is refunded from the order's page (Chromium)"
  late_refund late-paid new/paid "the order's own page"
  echo "E2E PASSED (swap leg on): screenshots and result*.json in $work/out"
  exit 0
fi
echo "E2E PASSED: screenshots and result.json in $work/out"
