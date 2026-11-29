# Which nopCommerce line the nopCommerce scripts build and test: NOPCOMMERCE_VERSION is
# 5.00 (the default, .NET 10) or 4.90 (.NET 9). Sourced after lib.sh.
#
#   NOP_LINE        5.00 or 4.90
#   NOP_TFM         the target framework the plugin and its engine build for
#   NOP_SOURCE      the nopCommerce source tree (fetch-nopcommerce.sh, or NOPCOMMERCE_ROOT)
#   NOP_BUILD_ARGS  dotnet build arguments: separate obj/bin trees per line, and the 4.90 switch
#   NOP_STATE       where build-nopcommerce-plugin.sh lays out the plugin folder
#   NOP_TEST_IMAGE  the SDK image that runs the unit suite (4.90 needs the .NET 9 runtime too)
NOP_LINE="${NOPCOMMERCE_VERSION:-5.00}"
case "$NOP_LINE" in
  5.00)
    NOP_TFM=net10.0
    NOP_FOLDER=nopCommerce
    NOP_BUILD_ARGS="-p:BaseIntermediateOutputPath=obj-docker/ -p:BaseOutputPath=bin-docker/"
    NOP_STATE="$HERE/.state/nopcommerce"
    NOP_TEST_IMAGE="$SDK_IMAGE"
    ;;
  4.90)
    NOP_TFM=net9.0
    NOP_FOLDER=nopCommerce-4.90
    NOP_BUILD_ARGS="-p:NopCommerceVersion=4.90 -p:BaseIntermediateOutputPath=obj-docker/nop-4.90/ -p:BaseOutputPath=bin-docker/nop-4.90/"
    NOP_STATE="$HERE/.state/nopcommerce-4.90"
    NOP_TEST_IMAGE="${NOP_TEST_IMAGE:-openreceive-dotnet-sdk10-net9:local}"
    ;;
  *) die "NOPCOMMERCE_VERSION must be 5.00 or 4.90" ;;
esac
NOP_SOURCE="${NOPCOMMERCE_ROOT:-$DOTNET_DIR/external/$NOP_FOLDER}"
export NOPCOMMERCE_VERSION="$NOP_LINE"

# The .NET 10 SDK with the .NET 9 runtimes beside it, so a net9.0 test host can run.
ensure_nop_test_image() {
  [ "$NOP_TEST_IMAGE" = "$SDK_IMAGE" ] && return 0
  docker image inspect "$NOP_TEST_IMAGE" >/dev/null 2>&1 && return 0
  log "building $NOP_TEST_IMAGE ($SDK_IMAGE plus the ASP.NET Core 9.0 runtime)"
  printf 'FROM %s\nCOPY --from=mcr.microsoft.com/dotnet/aspnet:9.0 /usr/share/dotnet/shared /usr/share/dotnet/shared\n' "$SDK_IMAGE" \
    | docker build -q -t "$NOP_TEST_IMAGE" - >/dev/null
}
