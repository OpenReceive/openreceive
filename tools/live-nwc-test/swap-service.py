#!/usr/bin/env python3
"""The read-only swap service check, Python engine: the twin of swap-service.mjs.
Asks the provider in LSC_URI_PRIMARY (and LSC_URI_BACKUP) for its signed coin
list and one price, through the production FixedFloatProvider. It never creates
an order. Skips clearly when no LSC code is set; OPENRECEIVE_LIVE_REQUIRED=1
turns the skip into a failure (the release gate). The codes are never printed.
Run through `npm run test:live:python:swap`."""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "packages" / "python" / "openreceive" / "src"))

from openreceive.swap import lsc_uri, providers_from_connections  # noqa: E402

LSC_NAMES = ("LSC_URI_PRIMARY", "LSC_URI_BACKUP")
# 100,000 sats: above every listed coin's minimum when this was written.
PRICE_FOR_MSATS = 100_000_000
# A price the provider declined for the amount or the pair is still an answer.
ANSWERED_WITHOUT_A_PRICE = ("amount_too_small", "amount_too_large", "pair_temporarily_unavailable")


def read_lsc_environment() -> dict[str, str]:
    """The same .env reading as python-smoke.py: `export NAME=value` and quoted values."""
    env = {name: os.environ[name] for name in LSC_NAMES if name in os.environ}
    path = ROOT / ".env"
    if not path.is_file():
        return env
    for line in path.read_text(encoding="utf-8").splitlines():
        entry = line.strip()
        if entry.startswith("export "):
            entry = entry[len("export ") :].strip()
        name, separator, value = entry.partition("=")
        if not separator or name not in LSC_NAMES or name in env:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        env[name] = value
    return env


def redact(text: str, connections: list[dict[str, Any]]) -> str:
    for connection in connections:
        text = text.replace(connection["secret"], "[REDACTED]").replace(
            connection["key"], "[REDACTED]"
        )
    return re.sub(r"lightning\+swapconnect://[^\s\"'`<>]+", "[REDACTED]", text)


def main() -> int:
    required = os.environ.get("OPENRECEIVE_LIVE_REQUIRED") == "1"
    connections: list[dict[str, Any]] = []
    try:
        connections = lsc_uri.read_environment(read_lsc_environment())
        if not connections:
            if required:
                print(
                    "LSC_URI_PRIMARY is not set, and OPENRECEIVE_LIVE_REQUIRED=1: "
                    "the Python swap service check did not run.",
                    file=sys.stderr,
                )
                return 1
            print("LSC_URI_PRIMARY is not set; skipping the Python swap service check.")
            return 0

        providers = providers_from_connections(connections)
        print(
            "Python swap service check (read-only: the coin list and one price; no order is made)."
        )
        for number, provider in enumerate(providers, start=1):
            assets = sorted(provider.supported_pay_in_assets())
            if not assets:
                raise RuntimeError(f"Swap provider {number} listed no coins.")
            asset = "USDT_TRON" if "USDT_TRON" in assets else assets[0]
            quote = provider.quote(pay_in_asset=asset, invoice_amount_msats=PRICE_FOR_MSATS)
            reason = str(quote.get("unavailable_reason") or "")
            if quote.get("available") is not True and reason not in ANSWERED_WITHOUT_A_PRICE:
                raise RuntimeError(f"Swap provider {number} gave no price for {asset}: {reason}.")
            price = "available" if quote.get("available") is True else f"not available ({reason})"
            print(
                f"Swap provider {number} of {len(providers)}: {len(assets)} coins listed; "
                f"price read for {asset}: {price}."
            )
        print(
            f"Swap service answered the Python engine: {len(providers)} provider(s), no order made."
        )
        return 0
    except Exception as error:  # noqa: BLE001 - one redacted line, whatever failed
        print(redact(str(error), connections), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
