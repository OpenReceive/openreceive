#!/usr/bin/env bash
#
# Known advisories in the PHP packages our ZIPs carry.
#
# The WordPress, PrestaShop, thirty bees, LiteCart, Paymenter, FOSSBilling, HikaShop and Grav
# ZIPs and the Magento engine package bundle the engine with its dependencies, at the
# versions these lockfiles pin. A merchant who installs a ZIP cannot update
# what is inside it, so an advisory against a bundled package is ours to fix
# with a release. `composer audit` on each lockfile's runtime packages fails
# this lane when one is published; the fix is `composer update <package>` in
# every directory listed here, then a release.
#
# The packages a shop installs with Composer (Laravel, Symfony, Sylius,
# Shopware, the Magento module) are not listed: their lockfiles pin the host
# framework for our own tests, and the shop's lockfile decides what it runs.
#
# From 0.6.4 to 0.6.11 nothing checked these lockfiles, and the ZIPs shipped a
# Guzzle that seven advisories named.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

command -v composer >/dev/null || { echo "php-bundled-audit.sh: composer is not installed" >&2; exit 1; }

bundled=(
  packages/php/openreceive
  packages/php/wordpress
  packages/php/paymenter
  packages/php/fossbilling
  packages/php/prestashop
  packages/php/thirtybees
  packages/php/litecart
  packages/php/hikashop
  packages/php/grav
  packages/php/magento
)

failed=0
for dir in "${bundled[@]}"; do
  [ -f "$dir/composer.lock" ] || { echo "php-bundled-audit.sh: $dir has no composer.lock" >&2; exit 1; }
  echo "== $dir (runtime packages)"
  # An abandoned package is reported, not failed: only an advisory means a
  # merchant is running something with a known defect.
  (cd "$dir" && composer audit --locked --no-dev --abandoned=report --no-interaction) || failed=1
done

if [ "$failed" -ne 0 ]; then
  echo "php-bundled-audit.sh: a package our ZIPs carry has a known advisory. Update it in every lockfile above and release." >&2
  exit 1
fi
echo "No known advisories in the PHP packages our ZIPs carry."
