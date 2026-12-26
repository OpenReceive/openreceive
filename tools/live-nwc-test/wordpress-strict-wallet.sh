#!/usr/bin/env bash
#
# A new WordPress shop against the strict test wallet (strict-wallet.sh, which
# says why a strict wallet runs beside the real one): the plugin ZIP from this
# checkout on a brand-new WordPress saves the code, passes the doctor and makes
# an invoice (wordpress-fresh-site.sh). On the 0.6.10 plugin, step 1 of the shop
# fails here after 8 seconds with "NWC request could not complete within its
# total relay budget".
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

OPENRECEIVE_LIVE_REQUIRED=1 bash tools/live-nwc-test/strict-wallet.sh \
  bash tools/live-nwc-test/wordpress-fresh-site.sh
echo "Strict test wallet: the new shop's requests were accepted by a wallet that refuses a malformed one."
