#!/usr/bin/env bash
#
# The Symfony bundle end to end, in Docker: the examples/symfony-starter shop
# (Symfony 7.4, SQLite) with openreceive/symfony-bundle and the engine
# installed from this checkout through Composer path repositories, the
# standalone checkout from npm run build:packages, migrations run, and PHP's
# own server. Then, in Chromium (Playwright, shop.mjs), a buyer orders the
# sticker and pays with Bitcoin on the order's page: the element mints the
# invoice, the TEST wallet settles it, `onPaid` marks the order row paid.
#
# OPENRECEIVE_E2E_SWAP=1 adds the swap leg (tests/e2e-php-swap): the shop
# gets LSC_URI_PRIMARY for the TEST swap provider (the trial wallet stack's
# fake-lsc), and a second buyer pays with USDT on Solana: the element creates
# the swap, the test provider completes it, the test wallet settles the
# swap's invoice, and the order row must read paid. A third buyer's swap is
# reported underpaid by the test provider and refunded to a Solana address
# through the element; that order stays awaiting payment.
#
# Only the testkit wallet is ever used: its code comes from
#   curl -s "$TESTKIT_URL/uri"      (default http://127.0.0.1:17890)
# and is written to a private env file in the work directory, never printed.
# Every container and the network are removed on exit (KEEP=1 keeps them).
#
#   packages/php/symfony/tests/e2e/run.sh
#
# Environment: OPENRECEIVE_E2E_WORK (a work directory; default a new temp
# dir), OPENRECEIVE_STANDALONE_DIR, OPENRECEIVE_E2E_PORT (default 18433),
# OPENRECEIVE_E2E_NAME (container name prefix; default or-symfony-e2e),
# OPENRECEIVE_E2E_SWAP, TESTKIT_URL.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../../../.." && pwd)"
work="${OPENRECEIVE_E2E_WORK:-$(mktemp -d)}"
standalone="${OPENRECEIVE_STANDALONE_DIR:-$repo/packages/js/elements/dist/standalone}"
testkit="${TESTKIT_URL:-http://127.0.0.1:17890}"
port="${OPENRECEIVE_E2E_PORT:-18433}"
name="${OPENRECEIVE_E2E_NAME:-or-symfony-e2e}"
swap="${OPENRECEIVE_E2E_SWAP:-0}"
base="http://127.0.0.1:$port"
image="or-symfony-php:e2e"
playwright="mcr.microsoft.com/playwright:v1.65.0-noble"
user="$(id -u):$(id -g)"

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'E2E FAILED: %s\n' "$*" >&2; exit 1; }
cleanup() {
  if [ "${KEEP:-0}" = 1 ]; then return; fi
  docker rm -f "$name-web" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

[ -f "$standalone/openreceive-checkout.js" ] || fail "no standalone checkout in $standalone: run npm run build:packages"
curl -sf "$testkit/uri" -o /dev/null || fail "the testkit wallet is not answering at $testkit"

echo "== work directory $work"
mkdir -p "$work/composer-cache" "$work/npm-cache" "$work/out" "$work/pw" "$work/swap"
rm -f "$work/out/"*
if [ "$swap" = 1 ]; then
  step "The test swap provider"
  swap_network="$("$repo/tests/e2e-php-swap/prepare.sh" "$work/swap")"
  echo "fake-lsc on the $swap_network network; its code is in a private file"
fi

shop_env="$work/shop.env"
php_run() {
  docker run --rm -i --user "$user" --network "$name" --env-file "$shop_env" -e HOME=/tmp \
    -e COMPOSER_HOME=/tmp/composer -e COMPOSER_CACHE_DIR=/composer-cache \
    -v "$work/composer-cache:/composer-cache" -v "$work:/work" -w /work/shop "$image" "$@"
}
order_state() { php_run php -r '$db = new PDO("sqlite:/work/shop/var/data/shop.db"); $q = $db->prepare("SELECT state FROM orders WHERE id = ?"); $q->execute([$argv[1]]); echo $q->fetchColumn();' "$1"; }
# A payment row's status, and "swap" when it carries a swap's server-only data.
payment_row() { php_run php -r '$db = new PDO("sqlite:/work/shop/var/data/shop.db"); $q = $db->prepare("SELECT status, swap_data IS NOT NULL FROM openreceive_payments WHERE payment_hash = ?"); $q->execute([$argv[1]]); $r = $q->fetch(PDO::FETCH_NUM); echo $r === false ? "none" : $r[0] . ($r[1] ? " swap" : " lightning");' "$1"; }
field() { php -r '$j = json_decode(file_get_contents($argv[1]), true); foreach (explode(".", $argv[2]) as $k) { $j = $j[$k] ?? null; } echo is_scalar($j) ? $j : json_encode($j);' "$1" "$2"; }
buyer() {
  docker run --rm --network host --user "$user" -e HOME=/tmp -e npm_config_cache=/npm-cache \
    -e SHOP_URL="$base" -e TESTKIT_URL="$testkit" -e OUT_DIR=/out -e FAKE_LSC_CA=/swap/ca.crt -e MODE="$1" \
    -v "$work/npm-cache:/npm-cache" -v "$work/out:/out" -v "$work/pw:/pw" -v "$work/swap:/swap:ro" \
    -v "$here:/e2e:ro" -v "$repo/tests/e2e-php-swap:/e2e-swap:ro" "$playwright" \
    sh -c 'cd /pw && { [ -d node_modules/playwright ] || { npm init -y >/dev/null && npm install --no-audit --no-fund --loglevel=error playwright@1.65.0 >/dev/null; }; } && cp /e2e/shop.mjs /e2e-swap/swap-leg.mjs . && node shop.mjs'
}

step "The starter shop, with the bundle and the engine from this checkout"
rm -rf "$work/shop" "$work/packages"
mkdir -p "$work/shop" "$work/packages/php/openreceive" "$work/packages/php/symfony"
tar -C "$repo/examples/symfony-starter" --exclude=./vendor --exclude=./var --exclude=./.env --exclude=./.env.local \
  --exclude=./public/openreceive-checkout -cf - . | tar -C "$work/shop" -xf -
for package in openreceive symfony; do
  tar -C "$repo/packages/php/$package" --exclude=./vendor --exclude=./tests --exclude=./.phpunit.cache \
    --exclude=./composer.lock -cf - . | tar -C "$work/packages/php/$package" -xf -
done
mkdir -p "$work/shop/public/openreceive-checkout" "$work/shop/var/data"
cp "$standalone/openreceive-checkout.js" "$standalone/openreceive-checkout.css" "$work/shop/public/openreceive-checkout/"
# Symfony's runtime needs a .env to boot; the defaults a Symfony app commits.
cat > "$work/shop/.env" <<'ENV'
APP_ENV=prod
APP_DEBUG=0
DATABASE_URL="sqlite:///%kernel.project_dir%/var/data/shop.db"
ENV
if [ "$swap" = 1 ]; then
  # The test swap provider's smallest order is 10 USDT: the run's sticker costs more.
  sed -i "s/PRICE = '5.00'/PRICE = '25.00'/" "$work/shop/src/Catalog.php"
  grep -q "PRICE = '25.00'" "$work/shop/src/Catalog.php" || fail "could not raise the sticker's price"
fi
version="$(sed -n "s/.*VERSION = '\([^']*\)'.*/\1/p" "$repo/packages/php/openreceive/src/Version.php")"
umask 077
{
  echo "APP_SECRET=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
  echo "NWC_URI=$(curl -fsS "$testkit/uri")"
  if [ "$swap" = 1 ]; then echo "LSC_URI_PRIMARY=$(cat "$work/swap/lsc-uri")"; fi
} > "$shop_env"
umask 022

step "PHP image"
docker build -q -t "$image" "$here" >/dev/null
docker network create "$name" >/dev/null

step "composer install (path repositories)"
php_run composer config repositories.openreceive-engine \
  "{\"type\":\"path\",\"url\":\"/work/packages/php/openreceive\",\"options\":{\"symlink\":false,\"versions\":{\"openreceive/openreceive\":\"$version\"}}}"
php_run composer config repositories.openreceive-bundle \
  "{\"type\":\"path\",\"url\":\"/work/packages/php/symfony\",\"options\":{\"symlink\":false,\"versions\":{\"openreceive/symfony-bundle\":\"$version\"}}}"
php_run composer update --no-interaction --no-progress --prefer-dist --no-dev 2>&1 | grep -E 'openreceive/|Problem|rror' || true
[ -f "$work/shop/vendor/openreceive/symfony-bundle/src/OpenReceiveBundle.php" ] || fail "the bundle was not installed"
php_run bin/console doctrine:migrations:migrate --no-interaction --allow-no-migration 2>&1 | tail -1

step "The shop on $base"
web_args=()
if [ "$swap" = 1 ]; then
  # The shop reaches fake-lsc by name on the trial network and trusts its CA.
  web_args=(-v "$work/swap/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro")
fi
docker run -d --name "$name-web" --user "$user" --network "$name" --env-file "$shop_env" -e HOME=/tmp \
  -e PHP_CLI_SERVER_WORKERS=4 "${web_args[@]}" -p "127.0.0.1:$port:8000" -v "$work:/work" -w /work/shop "$image" \
  php -S 0.0.0.0:8000 -t public >/dev/null
if [ "$swap" = 1 ]; then docker network connect "$swap_network" "$name-web"; fi
for _ in $(seq 1 60); do
  curl -sf -o /dev/null "$base/" && break
  sleep 1
done
curl -sf -o /dev/null "$base/" || fail "the shop does not answer"
docker exec "$name-web" bin/console openreceive:doctor || fail "the doctor is not happy"

step "1. A buyer pays with Bitcoin (Chromium)"
buyer bitcoin || fail "the Bitcoin payment (screenshots in $work/out)"
order="$(field "$work/out/result-bitcoin.json" orderId)"
[ "$(order_state "$order")" = paid ] || fail "order $order is not paid"
echo "order $order: paid"

if [ "$swap" = 1 ]; then
  step "2. A buyer pays with USDT on Solana through the test swap provider (Chromium)"
  buyer swap || fail "the swap payment (screenshots in $work/out)"
  swapped="$(field "$work/out/result-swap.json" orderId)"
  [ "$(order_state "$swapped")" = paid ] || fail "the swapped order $swapped is not paid"
  [ "$(payment_row "$(field "$work/out/result-swap.json" paymentHash)")" = "settled swap" ] || fail "the swap's payment row is not a settled swap"
  echo "order $swapped: paid by a $(field "$work/out/result-swap.json" depositAmount) swap"

  step "3. A swap the provider reports underpaid is refunded (Chromium)"
  buyer refund || fail "the swap refund (screenshots in $work/out)"
  refunded="$(field "$work/out/result-refund.json" orderId)"
  [ "$(field "$work/out/result-refund.json" refund.state)" = refund_pending ] || fail "the refund is not pending"
  [ "$(order_state "$refunded")" = awaiting_payment ] || fail "the refunded order $refunded moved"
  [ "$(payment_row "$(field "$work/out/result-refund.json" paymentHash)")" = "pending swap" ] || fail "the refunded swap's payment row is not pending"
  echo "order $refunded: refund pending at the provider, order still awaiting payment"
fi

echo
echo "E2E PASSED: Symfony starter (swap leg: $([ "$swap" = 1 ] && echo on || echo off)); screenshots and results in $work/out"
