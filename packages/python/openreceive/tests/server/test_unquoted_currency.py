"""A currency the live feeds never quote is a 400 that names it; a quoted one stays an outage."""

from __future__ import annotations

import pytest

from openreceive.server import Service
from openreceive.server.errors import ServiceError
from openreceive.testing import FakeWallet, StaticPriceProvider

MESSAGE = (
    "The price feeds do not quote KES, so OpenReceive cannot price an amount in it."
    " Supported currencies: https://openreceive.org/guides/currencies"
)


def _service() -> Service:
    return Service(
        FakeWallet(clock=lambda: 1000),
        price_provider=StaticPriceProvider(),
        swap_providers=[],
        price_currencies=["USD", "EUR", "KES"],
        clock=lambda: 1000,
    )


def test_an_amount_in_a_currency_the_feeds_never_quote_is_a_400_that_names_it() -> None:
    service = _service()
    with pytest.raises(ServiceError) as raised:
        service.create_checkout(
            {"reference": "order-kes", "amount": {"currency": "KES", "value": "500"}}
        )
    assert raised.value.status == 400
    assert raised.value.code == "INVALID_REQUEST"
    assert str(raised.value) == MESSAGE
    with pytest.raises(ServiceError) as listed:
        service.list_rates({"currencies": ["KES"]})
    assert listed.value.status == 400


def test_a_currency_the_feeds_quote_still_reads_as_an_outage() -> None:
    with pytest.raises(ServiceError) as raised:
        _service().create_checkout(
            {"reference": "order-eur", "amount": {"currency": "EUR", "value": "50"}}
        )
    assert raised.value.status == 503
    assert raised.value.retryable
