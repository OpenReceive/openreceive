#!/usr/bin/env bash
# Build the nopCommerce plugin solution (Nop.Plugin.Payments.OpenReceive.slnx: the engine,
# its ASP.NET Core mount, the plugin and its tests) against the pinned nopCommerce source
# and run the plugin's unit suite in the .NET SDK container. No host SDK, no database
# server: the host flow tests run the engine on SQLite with FakeWallet.
#
# A sibling of test-unit.sh, which keeps building the BTCPay solution only, so neither
# needs the other's source tree. Extra arguments go to `dotnet test`.
#
# NOPCOMMERCE_VERSION=4.90 runs the same suite against nopCommerce 4.90 on .NET 9.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
source "$HERE/nopcommerce-line.sh"

command -v docker >/dev/null 2>&1 || die "Docker is required; no host .NET SDK is needed."
docker info >/dev/null 2>&1 || die "Docker is not available."
bash "$HERE/fetch-nopcommerce.sh"
nop_source="$(cd "$NOP_SOURCE" && pwd)"
ensure_nop_test_image

log "building the nopCommerce $NOP_LINE plugin solution ($NOP_TFM) and running its tests in $NOP_TEST_IMAGE"
docker run --rm \
  -v "$REPO_ROOT":/work \
  -v "$nop_source":/work/packages/dotnet/external/nopCommerce \
  -v "$NUGET_VOLUME":/root/.nuget \
  -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_NOLOGO=1 \
  -e NOP_BUILD_ARGS="$NOP_BUILD_ARGS" \
  -w /work/packages/dotnet \
  "$NOP_TEST_IMAGE" \
  sh -ec '
    dotnet build Nop.Plugin.Payments.OpenReceive.slnx -nologo -v q $NOP_BUILD_ARGS
    dotnet test Nop.Plugin.Payments.OpenReceive.Tests --no-build -nologo -v q $NOP_BUILD_ARGS "$@"
  ' nop-tests "$@"
