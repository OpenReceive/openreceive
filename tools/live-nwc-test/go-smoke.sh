#!/usr/bin/env bash
#
# The Go engine's live smokes (packages/go/integration/livesmoke):
#
#   go-smoke.sh nwc    the wallet in NWC_URI
#   go-smoke.sh swap   the swap provider in LSC_URI_PRIMARY / LSC_URI_BACKUP
#
# The codes come from the environment or the root .env and reach the program on
# stdin only. With the code unset it skips with one clear line, like the other
# live smokes; OPENRECEIVE_LIVE_REQUIRED=1 turns that skip into a failure.
# Needs Go, or Docker (tools/ci/go.sh).
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

mode="${1:-}"
case "$mode" in
  nwc) code=NWC_URI ;;
  swap) code=LSC_URI_PRIMARY ;;
  *) echo "usage: go-smoke.sh <nwc|swap>" >&2; exit 2 ;;
esac

# A dotenv parser, not `source`: a code holds unquoted `&`. Only the codes this
# mode needs leave this line.
codes="$(node -e '
  try { process.loadEnvFile(".env"); } catch {}
  const names = process.argv[1] === "nwc" ? ["NWC_URI"] : ["LSC_URI_PRIMARY", "LSC_URI_BACKUP"];
  for (const name of names) {
    const value = (process.env[name] ?? "").trim();
    if (value) console.log(`${name}=${value}`);
  }' "$mode")"
if [[ "$codes" != "$code="* ]]; then
  if [ "${OPENRECEIVE_LIVE_REQUIRED:-}" = "1" ]; then
    echo "$code is not set, and OPENRECEIVE_LIVE_REQUIRED=1: the Go $mode smoke did not run." >&2
    exit 1
  fi
  echo "$code is not set; skipping the Go $mode smoke."
  exit 0
fi

unset NWC_URI LSC_URI_PRIMARY LSC_URI_BACKUP
printf '%s\n' "$codes" | bash tools/ci/go.sh run ./integration/livesmoke "$mode"
