#!/usr/bin/env bash
#
# The PHP engine suites plus the cross-language conformance harness.
#
# This is the single source of truth for "run the PHP tests": `npm run
# test:php` calls it for local development, and CI calls it inside a php
# container. It shells out to plain `php`/`composer` so the container needs
# PHP only — no Node.
#
# Packages are discovered by glob (packages/php/*/composer.json) and each
# package's PHPUnit suite runs from its own phpunit.xml; an empty glob, a
# package without tests, or a package whose test glob matches nothing is a hard
# failure so a moved suite directory cannot silently skip its tests.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

shopt -s nullglob

command -v php >/dev/null || { echo "php-tests.sh: php is not installed" >&2; exit 1; }
command -v composer >/dev/null || { echo "php-tests.sh: composer is not installed" >&2; exit 1; }

packages=(packages/php/*/composer.json)
if [ "${#packages[@]}" -eq 0 ]; then
  echo "php-tests.sh: no composer.json matched packages/php/*/composer.json" >&2
  exit 1
fi

skipped=()
for manifest in "${packages[@]}"; do
  dir="$(dirname "$manifest")"
  echo "== $dir"
  # A package may need a newer PHP than this run has: Grav's plugin needs 8.3,
  # and CI runs this script on 8.2 and 8.4. Name it and go on; the newer lane
  # runs it. A constraint of any other shape is a failure, not a skip.
  needs="$(php -r '
    $php = json_decode(file_get_contents($argv[1]), true)["require"]["php"] ?? "";
    if (!preg_match("/^\^(\d+\.\d+)$/", $php, $m)) {
      fwrite(STDERR, "php-tests.sh: $argv[1] must require php as ^X.Y, not \"$php\"\n");
      exit(1);
    }
    if (version_compare(PHP_VERSION, $m[1], "<")) echo $m[1];
  ' "$manifest")"
  if [ -n "$needs" ]; then
    echo "SKIP $dir: it needs PHP $needs, and this is PHP $(php -r 'echo PHP_VERSION;')"
    skipped+=("$dir (PHP $needs)")
    continue
  fi
  (cd "$dir" && composer validate --no-check-publish --no-interaction)
  # Install every time: it does nothing when vendor/ already matches the lock,
  # and it applies a lock that changed since vendor/ was built.
  (cd "$dir" && composer install --no-interaction --no-progress --prefer-dist)
  # A path repository with "symlink": false (the WordPress plugin's engine) is
  # a copy, and install never refreshes a copy whose version is unchanged.
  # Mirror it again so the suite runs against the engine in this checkout.
  copied="$(cd "$dir" && php -r '
    foreach (json_decode(file_get_contents("composer.json"), true)["repositories"] ?? [] as $repo) {
      if (($repo["type"] ?? "") === "path" && ($repo["options"]["symlink"] ?? null) === false) {
        echo json_decode(file_get_contents($repo["url"] . "/composer.json"), true)["name"], "\n";
      }
    }')"
  if [ -n "$copied" ]; then
    # shellcheck disable=SC2086 # one package name per word
    (cd "$dir" && composer reinstall --no-interaction --no-progress $copied)
    # Reinstall runs no scripts; the dump runs post-autoload-dump, which
    # prefixes the fresh copy again in a package that does (Magento's Strauss).
    (cd "$dir" && composer dump-autoload --no-interaction)
  fi
  tests=("$dir"/tests/*Test.php "$dir"/tests/*/*Test.php)
  if [ "${#tests[@]}" -eq 0 ]; then
    echo "php-tests.sh: no test files matched $dir/tests/**/*Test.php" >&2
    exit 1
  fi
  (cd "$dir" && vendor/bin/phpunit)
  if [ -f "$dir/phpstan.neon" ]; then
    (cd "$dir" && vendor/bin/phpstan analyse --no-progress)
  fi
done

# The cross-language conformance harness always runs last.
php tools/conformance/php-crosslang.php

if [ "${#skipped[@]}" -gt 0 ]; then
  echo "php-tests.sh: not run on this PHP: ${skipped[*]}"
fi
