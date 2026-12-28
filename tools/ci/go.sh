#!/usr/bin/env bash
#
# The go command for the scripts in this repository:
#
#   tools/ci/go.sh test ./...
#   GOTOOL=gofmt tools/ci/go.sh -l .
#
# It runs in packages/go, whatever folder it is called from. It uses the Go on
# PATH, and the golang image where there is none, so a machine without Go needs
# only Docker. It first makes the workspace file (go.work, never committed)
# that joins the library with its database tests and examples.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root/packages/go"

if [ ! -f go.work ]; then
  printf 'go 1.26.0\n\nuse (\n\t.\n\t./examples\n\t./integration\n)\n' >go.work
fi

tool="${GOTOOL:-go}"
if command -v "$tool" >/dev/null 2>&1; then exec "$tool" "$@"; fi
command -v docker >/dev/null || { echo "go.sh: neither $tool nor docker is installed" >&2; exit 1; }

# Codes and settings go in by name, so no value shows in a process list.
options=()
while IFS='=' read -r name _; do
  case "$name" in
    GOFLAGS | GOWORK | GOPROXY | CGO_ENABLED | NWC_URI | LSC_URI_* | OPENRECEIVE_*) options+=(-e "$name") ;;
  esac
done < <(env)
# A certificate the caller trusts (local-relay.mjs), and files named by path.
if [ -n "${SSL_CERT_FILE:-}" ]; then
  options+=(-v "$SSL_CERT_FILE":/run/trusted.pem:ro -e SSL_CERT_FILE=/run/trusted.pem)
fi
for argument in "$@"; do
  if [[ "$argument" == /* && "$argument" != "$root"/* && -f "$argument" ]]; then
    options+=(-v "$argument":"$argument":ro)
  fi
done
cache="$root/.cache/go"
mkdir -p "$cache/home" "$cache/build" "$cache/mod"
exec docker run --rm --init -i --network host --memory "${GO_MEMORY:-6g}" --user "$(id -u):$(id -g)" \
  -e HOME=/cache/home -e GOCACHE=/cache/build -e GOMODCACHE=/cache/mod \
  "${options[@]}" -v "$cache":/cache -v "$root":"$root" -w "$PWD" \
  "${GO_IMAGE:-golang:1.27-bookworm}" "$tool" "$@"
