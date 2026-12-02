"""Every live price feed call carries a total timeout, the fallback too."""

from __future__ import annotations

import time
from collections.abc import Iterator
from typing import Any

import pytest

from openreceive import rates
from openreceive.rates.simple_price import HttpSimplePriceProvider, default_http_get


def test_both_live_feeds_carry_a_timeout() -> None:
    providers = rates.create_live_price_feed_providers()
    assert providers["primary"].timeout_ms == rates.PRICE_FEED_PRIMARY_TIMEOUT_MS == 5_000
    # The JS engine's OPENRECEIVE_PRICE_FEED_FALLBACK_TIMEOUT_MS.
    assert providers["fallback"].timeout_ms == rates.PRICE_FEED_FALLBACK_TIMEOUT_MS == 10_000
    custom = rates.create_live_price_feed_providers(fallback_timeout_ms=2_500)
    assert custom["fallback"].timeout_ms == 2_500


def test_the_fallback_feed_passes_its_timeout_to_the_transport() -> None:
    seen: list[Any] = []

    def http(url: str, headers: Any, timeout_ms: int | None) -> dict[str, Any]:
        seen.append(timeout_ms)
        return {"status": 200, "body": '{"bitcoin":{"usd":50000}}'}

    providers = rates.create_live_price_feed_providers(http=http)
    providers["fallback"].btc_fiat_rates(["USD"])
    assert seen == [rates.PRICE_FEED_FALLBACK_TIMEOUT_MS]


def _mock_client(monkeypatch: pytest.MonkeyPatch, body: Iterator[bytes] | bytes) -> None:
    import httpx

    def answer(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": "application/json"}, content=body)

    real_client = httpx.Client
    monkeypatch.setattr(
        httpx,
        "Client",
        lambda **options: real_client(transport=httpx.MockTransport(answer), **options),
    )


def test_a_feed_that_drips_its_body_fails_within_the_total_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def drip() -> Iterator[bytes]:
        for _ in range(40):
            time.sleep(0.02)
            yield b" "
        yield b'{"bitcoin":{"usd":50000}}'

    _mock_client(monkeypatch, drip())
    provider = HttpSimplePriceProvider(
        url="https://feed.example/simple/price", source="fallback", timeout_ms=200
    )
    started = time.monotonic()
    with pytest.raises(rates.PriceFeedError, match="did not respond within 200ms"):
        provider.btc_fiat_rates(["USD"])
    # Each chunk alone answers well within httpx's per-read timeout.
    assert time.monotonic() - started < 0.6


def test_a_prompt_feed_reads_normally(monkeypatch: pytest.MonkeyPatch) -> None:
    _mock_client(monkeypatch, b'{"bitcoin":{"usd":50000}}')
    response = default_http_get("https://feed.example/simple/price", {}, 1_000)
    assert response == {"status": 200, "body": '{"bitcoin":{"usd":50000}}'}
