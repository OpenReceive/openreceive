#!/usr/bin/env bash
#
# The .NET engine's live smokes, in the .NET SDK container (no host SDK):
#
#   dotnet-smoke.sh nwc    the wallet in NWC_URI
#   dotnet-smoke.sh swap   the swap provider in LSC_URI_PRIMARY / LSC_URI_BACKUP
#
# Until 0.6.14 the live wallet gate ran four of the five engines. The one it
# left out is the client the BTCPay Server and nopCommerce plugins and
# OpenReceive.AspNetCore use; dotnet-smoke/Program.cs drives it.
#
# The codes come from the environment or the root .env and reach the program on
# stdin only. With the code unset it skips with one clear line, like the other
# live smokes; OPENRECEIVE_LIVE_REQUIRED=1 turns that skip into a failure.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

mode="${1:-}"
case "$mode" in
  nwc) code=NWC_URI ;;
  swap) code=LSC_URI_PRIMARY ;;
  *) echo "usage: dotnet-smoke.sh <nwc|swap>" >&2; exit 2 ;;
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
    echo "$code is not set, and OPENRECEIVE_LIVE_REQUIRED=1: the .NET $mode smoke did not run." >&2
    exit 1
  fi
  echo "$code is not set; skipping the .NET $mode smoke."
  exit 0
fi

command -v docker >/dev/null || { echo "dotnet-smoke.sh: docker is not installed" >&2; exit 1; }

# The sources are mounted read-only and built from a copy inside the container,
# so nothing is written to the checkout and no other build's output is read.
# A test certificate the caller trusts (local-relay.mjs) is trusted inside too.
trust=()
if [ -n "${SSL_CERT_FILE:-}" ]; then
  trust=(-v "$SSL_CERT_FILE":/run/trusted.pem:ro -e SSL_CERT_FILE=/run/trusted.pem)
fi

printf '%s\n' "$codes" | docker run --rm --init -i --network host --memory 4g \
  -v "$PWD/packages/dotnet":/src/packages/dotnet:ro \
  -v "$PWD/tools/live-nwc-test/dotnet-smoke":/src/tools/live-nwc-test/dotnet-smoke:ro \
  -v "${NUGET_VOLUME:-btcpay-plugin-nuget}":/root/.nuget \
  ${trust[@]+"${trust[@]}"} \
  -e OPENRECEIVE_LIVE_CREATE_INVOICE \
  -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_NOLOGO=1 \
  "${SDK_IMAGE:-mcr.microsoft.com/dotnet/sdk:10.0}" \
  sh -ec '
    mkdir -p /work/packages/dotnet /work/tools/live-nwc-test
    cd /src/packages/dotnet
    cp Directory.Build.props global.json OpenReceive.Packaging.props icon.png /work/packages/dotnet/
    tar -c --exclude="obj*" --exclude="bin*" OpenReceive | tar -x -C /work/packages/dotnet
    cd /src/tools/live-nwc-test
    tar -c --exclude="obj*" --exclude="bin*" dotnet-smoke | tar -x -C /work/tools/live-nwc-test
    cd /work/tools/live-nwc-test/dotnet-smoke
    dotnet build -c Release -o /work/out -nologo -v q </dev/null >/work/build.log 2>&1 || { cat /work/build.log >&2; exit 1; }
    exec dotnet /work/out/dotnet-smoke.dll "$1"
  ' dotnet-smoke "$mode"
