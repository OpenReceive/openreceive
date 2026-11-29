#!/usr/bin/env bash
# Fetch the nopCommerce source the nopCommerce plugin builds against: a shallow clone of
# one pinned release tag into packages/dotnet/external/nopCommerce (gitignored). This is
# deliberately not a git submodule; the plugin references nopCommerce's own projects the
# way nopCommerce's bundled plugins do, so the same tag is what the plugin was tested on.
#
#   NOPCOMMERCE_VERSION  5.00 (default) or 4.90: which line, and so which folder and tag.
#                        4.90 goes to packages/dotnet/external/nopCommerce-4.90.
#   NOPCOMMERCE_TAG      release tag to fetch (default below, per line)
#   NOPCOMMERCE_ROOT     an existing nopCommerce checkout to use instead (nothing is fetched)
#
# Re-running with the tag already checked out is a no-op; a different tag is re-fetched.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOTNET_DIR="$(cd "$HERE/.." && pwd)"
case "${NOPCOMMERCE_VERSION:-5.00}" in
  5.00) TAG="${NOPCOMMERCE_TAG:-release-5.00.1}"; FOLDER=nopCommerce ;;
  4.90) TAG="${NOPCOMMERCE_TAG:-release-4.90.8}"; FOLDER=nopCommerce-4.90 ;;
  *) echo "error: NOPCOMMERCE_VERSION must be 5.00 or 4.90" >&2; exit 1 ;;
esac
TARGET="$DOTNET_DIR/external/$FOLDER"

if [ -n "${NOPCOMMERCE_ROOT:-}" ]; then
  [ -f "$NOPCOMMERCE_ROOT/src/Presentation/Nop.Web.Framework/Nop.Web.Framework.csproj" ] \
    || { echo "error: NOPCOMMERCE_ROOT has no src/Presentation/Nop.Web.Framework" >&2; exit 1; }
  echo "using NOPCOMMERCE_ROOT=$NOPCOMMERCE_ROOT"
  exit 0
fi

if [ -d "$TARGET/.git" ]; then
  current="$(git -C "$TARGET" describe --tags --exact-match 2>/dev/null || true)"
  if [ "$current" = "$TAG" ]; then
    echo "nopCommerce $TAG already at packages/dotnet/external/$FOLDER"
    exit 0
  fi
  echo "replacing nopCommerce ${current:-unknown} with $TAG"
  rm -rf "$TARGET"
fi

mkdir -p "$DOTNET_DIR/external"
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$TAG" https://github.com/nopSolutions/nopCommerce.git "$TARGET"
echo "nopCommerce $TAG fetched into packages/dotnet/external/$FOLDER"
