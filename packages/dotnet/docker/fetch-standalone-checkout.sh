#!/usr/bin/env bash
# Put the standalone checkout (openreceive-checkout.js, .css, MANIFEST.json) into the
# nopCommerce plugin's Content/ folder (gitignored), which the plugin build copies next to
# its assembly and nopCommerce serves at /Plugins/Payments.OpenReceive/Content/.
#
# Source, in order:
#   1. this checkout's build output, packages/js/elements/dist/standalone (npm run build:packages)
#   2. the GitHub release asset standalone-checkout-<version>.tar.gz, <version> being
#      OPENRECEIVE_CHECKOUT_VERSION or the workspace version in package.json
# The copied MANIFEST.json names the version it came from.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOTNET_DIR="$(cd "$HERE/.." && pwd)"
REPO_ROOT="$(cd "$DOTNET_DIR/../.." && pwd)"
DEST="$DOTNET_DIR/Nop.Plugin.Payments.OpenReceive/Content"
BUILT="$REPO_ROOT/packages/js/elements/dist/standalone"
FILES=(openreceive-checkout.js openreceive-checkout.css MANIFEST.json)

mkdir -p "$DEST"
if [ -f "$BUILT/MANIFEST.json" ]; then
  for file in "${FILES[@]}"; do cp "$BUILT/$file" "$DEST/$file"; done
  echo "standalone checkout copied from packages/js/elements/dist/standalone"
  exit 0
fi

version="${OPENRECEIVE_CHECKOUT_VERSION:-$(sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "$REPO_ROOT/package.json" | head -1)}"
[ -n "$version" ] || { echo "error: no version to fetch" >&2; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
url="https://github.com/OpenReceive/openreceive/releases/download/v$version/standalone-checkout-$version.tar.gz"
curl -fsSL "$url" -o "$work/standalone.tar.gz" || { echo "error: could not download $url (run npm run build:packages instead)" >&2; exit 1; }
mkdir "$work/out"
tar -xzf "$work/standalone.tar.gz" -C "$work/out"
for file in "${FILES[@]}"; do
  found="$(find "$work/out" -type f -name "$file" | head -1)"
  [ -n "$found" ] || { echo "error: $file is missing from standalone-checkout-$version.tar.gz" >&2; exit 1; }
  cp "$found" "$DEST/$file"
done
echo "standalone checkout $version copied from the GitHub release"
