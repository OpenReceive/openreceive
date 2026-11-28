#!/usr/bin/env bash
# Build the nopCommerce plugin in the .NET SDK container (no host SDK) and lay it out as
# nopCommerce expects a plugin folder: packages/dotnet/docker/.state/nopcommerce/Payments.OpenReceive/
# with plugin.json, logo.png, the plugin and engine assemblies, Views/ and Content/ (the
# standalone checkout). That folder is what goes into nopCommerce's Plugins/ directory, and
# zipped with the folder at its root, what Configuration → Local plugins → Upload takes.
#
# Fetches the pinned nopCommerce source and the standalone checkout first when missing.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

bash "$HERE/fetch-nopcommerce.sh"
nop_source="${NOPCOMMERCE_ROOT:-$DOTNET_DIR/external/nopCommerce}"
nop_source="$(cd "$nop_source" && pwd)"
[ -f "$DOTNET_DIR/Nop.Plugin.Payments.OpenReceive/Content/MANIFEST.json" ] || bash "$HERE/fetch-standalone-checkout.sh"

out="$HERE/.state/nopcommerce/Payments.OpenReceive"
log "building Nop.Plugin.Payments.OpenReceive (Release) in $SDK_IMAGE"
docker run --rm \
  -v "$REPO_ROOT":/work \
  -v "$nop_source":/work/packages/dotnet/external/nopCommerce \
  -v "$NUGET_VOLUME":/root/.nuget \
  -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_NOLOGO=1 \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  -w /work/packages/dotnet \
  "$SDK_IMAGE" \
  sh -ec '
    dotnet build Nop.Plugin.Payments.OpenReceive -c Release -nologo -v q \
      -p:BaseIntermediateOutputPath=obj-docker/ -p:BaseOutputPath=bin-docker/
    out=docker/.state/nopcommerce/Payments.OpenReceive
    rm -rf "$out" && mkdir -p "$out"
    cp -R Nop.Plugin.Payments.OpenReceive/bin-docker/Release/net10.0/. "$out/"
    rm -rf "$out"/*.pdb "$out/refs"
    chown -R "$HOST_UID:$HOST_GID" docker/.state/nopcommerce
  '
for required in plugin.json logo.png Nop.Plugin.Payments.OpenReceive.dll OpenReceive.dll OpenReceive.AspNetCore.dll NNostr.Client.dll \
  Views/Configure.cshtml Views/Pay.cshtml Content/openreceive-checkout.js Content/openreceive-checkout.css; do
  [ -f "$out/$required" ] || die "the plugin folder is missing $required"
done
if ls "$out" | grep -E '^Nop\.(Core|Data|Services|Web)' >/dev/null; then die "nopCommerce's own assemblies leaked into the plugin folder"; fi
log "plugin folder ready: packages/dotnet/docker/.state/nopcommerce/Payments.OpenReceive"
