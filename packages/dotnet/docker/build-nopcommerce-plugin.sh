#!/usr/bin/env bash
# Build the nopCommerce plugin in the .NET SDK container (no host SDK) and lay it out as
# nopCommerce expects a plugin folder: packages/dotnet/docker/.state/nopcommerce/Payments.OpenReceive/
# with plugin.json, logo.png, the plugin and engine assemblies, Views/ and Content/ (the
# standalone checkout). That folder is what goes into nopCommerce's Plugins/ directory, and
# zipped with the folder at its root, what Configuration → Local plugins → Upload takes.
#
# Fetches the pinned nopCommerce source and the standalone checkout first when missing.
#
# NOPCOMMERCE_VERSION=4.90 builds the nopCommerce 4.90 plugin instead (net9.0, against the
# 4.90 source), into .state/nopcommerce-4.90/Payments.OpenReceive, its plugin.json declaring
# SupportedVersions ["4.90"]. The two builds are separate plugins: each runs only on its line.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
source "$HERE/nopcommerce-line.sh"

bash "$HERE/fetch-nopcommerce.sh"
nop_source="$(cd "$NOP_SOURCE" && pwd)"
[ -f "$DOTNET_DIR/Nop.Plugin.Payments.OpenReceive/Content/MANIFEST.json" ] || bash "$HERE/fetch-standalone-checkout.sh"

out="$NOP_STATE/Payments.OpenReceive"
state_rel="${NOP_STATE#"$DOTNET_DIR"/}"
log "building Nop.Plugin.Payments.OpenReceive for nopCommerce $NOP_LINE ($NOP_TFM, Release) in $SDK_IMAGE"
docker run --rm \
  -v "$REPO_ROOT":/work \
  -v "$nop_source":/work/packages/dotnet/external/nopCommerce \
  -v "$NUGET_VOLUME":/root/.nuget \
  -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_NOLOGO=1 \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  -e NOP_BUILD_ARGS="$NOP_BUILD_ARGS" -e NOP_TFM="$NOP_TFM" -e NOP_LINE="$NOP_LINE" -e STATE="$state_rel" \
  -w /work/packages/dotnet \
  "$SDK_IMAGE" \
  sh -ec '
    dotnet build Nop.Plugin.Payments.OpenReceive -c Release -nologo -v q $NOP_BUILD_ARGS
    bin=Nop.Plugin.Payments.OpenReceive/bin-docker/Release/$NOP_TFM
    [ "$NOP_LINE" = 5.00 ] || bin=Nop.Plugin.Payments.OpenReceive/bin-docker/nop-$NOP_LINE/Release/$NOP_TFM
    out=$STATE/Payments.OpenReceive
    rm -rf "$out" && mkdir -p "$out"
    cp -R "$bin/." "$out/"
    rm -rf "$out"/*.pdb "$out/refs"
    # One plugin.json in the source; the build for another line declares that line.
    sed -i "s/\"SupportedVersions\": \[[^]]*\]/\"SupportedVersions\": [\"$NOP_LINE\"]/" "$out/plugin.json"
    chown -R "$HOST_UID:$HOST_GID" "$STATE"
  '
grep -q "\"SupportedVersions\": \[\"$NOP_LINE\"\]" "$out/plugin.json" || die "plugin.json does not declare SupportedVersions [\"$NOP_LINE\"]"
for required in plugin.json logo.png Nop.Plugin.Payments.OpenReceive.dll OpenReceive.dll OpenReceive.AspNetCore.dll NNostr.Client.dll \
  Views/Configure.cshtml Views/Pay.cshtml Content/openreceive-checkout.js Content/openreceive-checkout.css; do
  [ -f "$out/$required" ] || die "the plugin folder is missing $required"
done
if ls "$out" | grep -E '^Nop\.(Core|Data|Services|Web)' >/dev/null; then die "nopCommerce's own assemblies leaked into the plugin folder"; fi
log "plugin folder for nopCommerce $NOP_LINE ready: packages/dotnet/$state_rel/Payments.OpenReceive"
