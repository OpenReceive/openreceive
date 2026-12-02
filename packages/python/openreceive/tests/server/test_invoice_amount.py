"""The order is bound to the invoice's payment hash, so the invoice must be for the order's amount."""

from __future__ import annotations

import logging
from typing import Any

import pytest

from openreceive.server import Service
from openreceive.server.errors import WalletContractError
from openreceive.testing import FakeWallet


class MintingWallet(FakeWallet):
    """A wallet whose invoices are for ``minted_msats`` whatever was asked."""

    def __init__(self, minted_msats: int | None) -> None:
        super().__init__(clock=lambda: 1_000)
        self.minted_msats = minted_msats

    def make_invoice(self, params: dict[str, Any]) -> dict[str, Any]:
        invoice = super().make_invoice(params)
        if self.minted_msats is not None:
            invoice = {**invoice, "amount_msats": self.minted_msats}
        return invoice


def checkout(wallet: FakeWallet) -> dict[str, Any]:
    service = Service(wallet, clock=lambda: 1_000, logger=logging.getLogger("openreceive-test"))
    return service.create_checkout({"reference": "order-1", "amount": {"sats": 10_000}})


def test_an_invoice_for_the_requested_amount_is_used() -> None:
    assert checkout(MintingWallet(None))["amount_msats"] == 10_000_000


@pytest.mark.parametrize("minted", [1_000, 9_999_000, 10_001_000])
def test_an_invoice_for_any_other_amount_is_refused(
    minted: int, caplog: pytest.LogCaptureFixture
) -> None:
    with pytest.raises(WalletContractError) as raised:
        checkout(MintingWallet(minted))
    assert raised.value.status == 502
    assert (
        str(raised.value)
        == "Error with the backing NWC wallet: it returned an invoice for a different amount."
    )
    assert "checkout.invoice_amount.rejected" in caplog.text
