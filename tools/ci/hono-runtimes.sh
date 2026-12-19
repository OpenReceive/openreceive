#!/usr/bin/env bash
# @openreceive/hono on Bun and Deno: tests/hono-runtimes/smoke.mjs serves a
# Hono app on each runtime's own server, in its official image with no
# network, against this tree's built packages. Run `npm run build:packages`
# first.
set -euo pipefail
cd "$(dirname "$0")/../.."
for built in packages/js/hono/dist/index.js packages/js/node/dist/index.js packages/js/testkit/dist/index.js; do
  [[ -f "$built" ]] || { echo "Missing $built: run npm run build:packages first." >&2; exit 1; }
done
common=(--rm --init --network none --memory 2g --user "$(id -u):$(id -g)" -e HOME=/tmp -w /repo -v "$PWD":/repo:ro)
docker run "${common[@]}" oven/bun:1.4.5 bun tests/hono-runtimes/smoke.mjs
docker run "${common[@]}" -e DENO_DIR=/tmp/deno denoland/deno:2.9.7 run --node-modules-dir=manual \
  --allow-read=/repo --allow-net=127.0.0.1 --allow-env --allow-sys --no-prompt tests/hono-runtimes/smoke.mjs
