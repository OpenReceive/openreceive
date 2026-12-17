#!/usr/bin/env bash
#
# A new WordPress shop, set up the way a merchant sets it up, against a real wallet.
#
# Builds the plugin ZIP from this checkout (its bundled engine prefixed, as it
# ships), installs it on a brand-new WordPress with WooCommerce and Easy Digital
# Downloads, and then does what a merchant does with a wallet code:
#
#   1. saves it: `wp openreceive configure --nwc-uri=-`, the validate-before-save
#      path the Save button shares
#   2. turns the payment method on and runs the doctor
#   3. makes an invoice for a new order
#
# The wallet is the one in NWC_URI (the environment, or the root .env): a real
# NIP-47 wallet service on a real relay. Every other WordPress test runs on the
# testkit demo wallet, which never opens a relay socket, so this is the one
# that sends the plugin's own requests to a wallet that can refuse them. From
# 0.6.8 through 0.6.10 no PHP host could save a Rizful code, and step 1 here
# fails on each of them.
#
# With NWC_URI unset it skips with one clear line, like the other live smokes;
# OPENRECEIVE_LIVE_REQUIRED=1 turns that skip into a failure (the release gate).
# The code reaches the container on stdin only: never in argv, the environment,
# wp-config.php or a log. The invoice it makes is never paid and expires.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

# The longest a save may take. A wallet that answers takes about two seconds;
# the bug this guards against took the whole relay budget and then failed.
SAVE_SECONDS_MAX="${OPENRECEIVE_FRESH_SITE_SAVE_SECONDS_MAX:-20}"

nwc="${NWC_URI:-}"
if [ -z "$nwc" ] && [ -f .env ]; then
  # A dotenv parser, not `source`: the code holds unquoted `&`.
  nwc="$(node -e 'try { process.loadEnvFile(".env"); } catch {} process.stdout.write((process.env.NWC_URI ?? "").trim());')"
fi
if [ -z "$nwc" ]; then
  if [ "${OPENRECEIVE_LIVE_REQUIRED:-}" = "1" ]; then
    echo "NWC_URI is not set, and OPENRECEIVE_LIVE_REQUIRED=1: the fresh WordPress site check did not run." >&2
    exit 1
  fi
  echo "NWC_URI is not set; skipping the fresh WordPress site check."
  exit 0
fi

command -v docker >/dev/null || { echo "wordpress-fresh-site.sh: docker is not installed" >&2; exit 1; }

project="openreceive-wp-fresh-$$"
container="${project}-wordpress-1"
files=(-f examples/wordpress/compose.yml -f examples/wordpress/compose.fresh.yml)
# compose.yml names the root .env as an env_file, which the override resets;
# Compose still wants the file to exist before it reads the override.
created_env=""
if [ ! -f .env ]; then : > .env; created_env=1; fi
cleanup() {
  # Only this run's own stack, by its project name.
  docker compose -p "$project" "${files[@]}" down -v >/dev/null 2>&1 || true
  if [ -n "$created_env" ]; then rm -f .env; fi
}
trap cleanup EXIT

wp() { docker exec -i -u www-data "$container" wp "$@"; }
fail() { echo "fresh WordPress site: $*" >&2; exit 1; }

echo "== Building the plugin from this checkout and starting a brand-new WordPress ($project)"
docker compose -p "$project" "${files[@]}" up --build -d --wait

version="$(node -p "require('./package.json').version")"

# The image starts with the plugin's build folder, which still holds the demo
# wallet and the engine's test doubles: the demo shop needs them. A merchant
# gets the ZIP, which leaves them out. Replace the folder with the ZIP's
# contents, so everything below runs on exactly what ships, and a production
# file that reaches for a class the ZIP does not carry fails here.
zip="$(docker exec "$container" sh -c 'ls /opt/demo/openreceive-wordpress-*.zip')" || fail "the image holds no plugin ZIP"
[ "$(printf '%s\n' "$zip" | wc -l)" -eq 1 ] || fail "the image holds more than one plugin ZIP: $zip"
wp plugin install "$zip" --force --activate >/dev/null || fail "the plugin ZIP did not install"
plugin_dir="$(wp plugin path openreceive --dir)"
for left_out in src/DemoWallet.php vendor-prefixed/openreceive/openreceive/src/Testing; do
  if docker exec "$container" test -e "$plugin_dir/$left_out"; then
    fail "the installed plugin still holds $left_out: it is not the ZIP's contents"
  fi
done
echo "== Installed $(basename "$zip"), the ZIP a merchant gets"

installed="$(wp plugin get openreceive --field=version)"
[ "$installed" = "$version" ] || fail "the shop runs OpenReceive $installed, not this checkout's $version"
echo "== OpenReceive $installed on WordPress $(wp core version), WooCommerce $(wp plugin get woocommerce --field=version), Easy Digital Downloads $(wp plugin get easy-digital-downloads --field=version)"

# A new shop: no code saved, none in the environment or wp-config.php.
wp eval '
$env = OpenReceive\WP\Secrets::environment();
if ($env["NWC_URI"] !== "" || defined("OPENRECEIVE_NWC_URI") || getenv("NWC_URI")) { fwrite(STDERR, "a wallet code is already configured\n"); exit(1); }
if (OpenReceive\WP\Plugin::testkit()) { fwrite(STDERR, "the shop runs the testkit demo wallet\n"); exit(1); }
' || fail "the shop is not a new one"
if wp openreceive doctor >/dev/null 2>&1; then fail "the doctor passed before any wallet code was saved"; fi

echo "== 1. Saving the wallet code (stdin only)"
started="$(date +%s)"
if ! output="$(printf '%s' "$nwc" | wp openreceive configure --nwc-uri=- 2>&1)"; then
  # The plugin redacts the code from its own messages; redact again before printing.
  fail "saving the wallet code failed after $(( $(date +%s) - started )) s: $(printf '%s' "$output" | sed -E 's/(secret=)[^&[:space:]"]+/\1[REDACTED]/g')"
fi
elapsed=$(( $(date +%s) - started ))
[[ "$output" == *"wallet preflight passed"* ]] || fail "the save did not report a passed preflight: $output"
[ "$elapsed" -le "$SAVE_SECONDS_MAX" ] || fail "saving the wallet code took $elapsed s (limit $SAVE_SECONDS_MAX s)"
echo "   saved in $elapsed s: $output"

echo "== 2. Turning the payment method on, then the doctor"
wp openreceive configure --enable >/dev/null
doctor="$(wp openreceive doctor 2>&1)" || fail "the doctor failed: $doctor"
[[ "$doctor" == *"Wallet preflight: passed"* ]] || fail "the doctor did not pass the wallet preflight: $doctor"
[[ "$doctor" == *"NWC_URI: set"* ]] || fail "the doctor does not see the saved code: $doctor"
printf '%s\n' "$doctor" | sed 's/^/   /'

echo "== 3. An invoice for a new order"
invoice="$(wp openreceive test-invoice --new --amount=20.00 2>&1)" || fail "no invoice was made: $invoice"
[[ "$invoice" == *"Invoice: ln"* ]] || fail "the order got no Lightning invoice: $invoice"
[[ "$invoice" == *"Payment hash: "* ]] || fail "the invoice has no payment hash: $invoice"
printf '%s\n' "$invoice" | grep -E '^(Created test order|Success:)' | sed 's/^/   /'

# The scheduled pass asks the wallet for its history; it must run clean on the new invoice.
wp eval 'OpenReceive\WP\Plugin::resetEngine(); OpenReceive\WP\Plugin::reconcile();' || fail "the reconcile pass failed against the wallet"
echo "   reconcile pass: ran clean"

echo "Fresh WordPress site: a new shop saved the wallet code, passed the doctor and made an invoice."
