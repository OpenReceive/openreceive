"""Two settlement-safety rules of the reconcile pass.

A row the normalizer skipped may be the very payment under check: unless its
readable payment hash names another invoice, the scan must not close any
attempt by absence (it still settles what it read).

Only a delivered settlement is recorded in the scan window: a settlement whose
delivery failed, or that was read after the slice's deadline, is retried
instead of being remembered as done.
"""

from __future__ import annotations

from typing import Any

import pytest

from openreceive.nwc import requests
from openreceive.server import reconcile as reconcile_module
from openreceive.server import reconcile_scan
from openreceive.storage import PaymentInsert
from tests.storage.test_payment_safety import HistoryWallet, reconciler
from tests.storage.test_sql_repository import H1, H2, checkout

OTHER = "9" * 64


def _settled(payment_hash: str, **extra: Any) -> dict[str, Any]:
    return {
        "type": "incoming",
        "payment_hash": payment_hash,
        "amount": 1000,
        "created_at": 1000,
        "settled_at": 1200,
        "state": "settled",
        **extra,
    }


def _expired_attempt(repository, clock) -> None:
    clock["now"] = 1000
    repository.commit_attempt(PaymentInsert("skipped", H1, checkout("skipped", H1, 1000, 1600)))
    # Well past expiry plus the grace window: a scan proving H1 absent closes it.
    clock["now"] = 3000


@pytest.mark.parametrize(
    "skipped_row",
    [
        # The attempt's own hash on a row the normalizer cannot read.
        {"type": "incoming", "payment_hash": H1, "amount": "garbage", "state": "settled"},
        # No readable hash at all: it could be anything.
        {"type": "incoming", "payment_hash": "not-hex", "amount": 1000, "state": "settled"},
        "scalar row",
    ],
    ids=["matching_hash", "unreadable_hash", "non_object"],
)
def test_a_skipped_row_that_may_be_the_payment_closes_nothing(repository, clock, skipped_row):
    _expired_attempt(repository, clock)
    repository.commit_attempt(PaymentInsert("paid", H2, checkout("paid", H2, 1000, 1600)))
    wallet = HistoryWallet([_settled(H2), skipped_row])
    paid: list[Any] = []
    engine = reconciler(repository, clock, wallet, paid)
    for _ in range(3):
        engine.reconcile()
        clock["now"] += 30
    # What it read still settles; what it may have skipped is never closed.
    assert repository.find_by_payment_hash(H2).status == "settled"
    assert repository.find_by_payment_hash(H1).status == "pending"
    # The ungated walk (the check before a mint) proves nothing absent either.
    checks = engine.reconcile_attempts(repository.list_reconcilable_attempts())
    assert [check["payment_hash"] for check in checks] == []
    assert repository.find_by_payment_hash(H1).status == "pending"


def test_a_skipped_row_of_another_invoice_still_lets_the_scan_close(repository, clock):
    _expired_attempt(repository, clock)
    wallet = HistoryWallet(
        [_settled(OTHER), {"type": "incoming", "payment_hash": OTHER, "amount": "garbage"}]
    )
    engine = reconciler(repository, clock, wallet, [])
    engine.reconcile()
    assert repository.find_by_payment_hash(H1).status == "expired"


def test_skipped_hashes_survive_normalizing_the_page_again() -> None:
    once = requests.normalize_list_transactions_response(
        {
            "transactions": [
                {"payment_hash": H1.upper(), "amount": "garbage"},
                {"payment_hash": "not-hex"},
                _settled(OTHER),
            ]
        }
    )
    twice = requests.normalize_list_transactions_response(once)
    assert twice["skipped_rows"] == 2
    assert twice["skipped_payment_hashes"] == [H1]
    # One skipped row has no readable hash, so it may match anything.
    assert requests.skipped_row_may_match(twice, {OTHER})
    only_other = requests.normalize_list_transactions_response(
        {"transactions": [{"payment_hash": OTHER, "amount": "garbage"}, _settled(H2)]}
    )
    assert not requests.skipped_row_may_match(only_other, {H1})
    assert requests.skipped_row_may_match(only_other, {OTHER})


def test_a_failed_settlement_is_retried_by_the_next_slice(repository, clock, monkeypatch):
    # One page per pass, so the window outlives the failed delivery.
    monkeypatch.setattr(reconcile_module, "RECONCILE_SCAN_MAX_PAGES", 1)
    clock["now"] = 1000
    repository.commit_attempt(PaymentInsert("paid", H1, checkout("paid", H1, 1000, 4000)))
    repository.commit_attempt(PaymentInsert("unpaid", H2, checkout("unpaid", H2, 1000, 4000)))
    wallet = HistoryWallet([_settled(H1), _settled(OTHER)], page_size=1)
    paid: list[Any] = []
    failing = {"on": True}

    def on_paid(event: Any) -> None:
        if failing["on"]:
            raise RuntimeError("host rollback")
        paid.append(event)

    engine = reconciler(repository, clock, wallet, paid)
    engine._on_paid = on_paid
    engine.reconcile()
    assert repository.find_by_payment_hash(H1).status == "pending"
    failing["on"] = False
    clock["now"] += 30
    # The next slice re-reads the boundary page: the payment is delivered now,
    # not remembered as settled from the delivery that failed.
    engine.reconcile()
    assert repository.find_by_payment_hash(H1).status == "settled"
    assert len(paid) == 1


def test_a_settlement_read_after_the_deadline_is_delivered(repository, clock, monkeypatch):
    clock["now"] = 1000
    repository.commit_attempt(PaymentInsert("paid", H1, checkout("paid", H1, 1000, 4000)))
    repository.commit_attempt(PaymentInsert("unpaid", H2, checkout("unpaid", H2, 1000, 4000)))
    timer = {"now": 0.0}
    monkeypatch.setattr(reconcile_scan.time, "monotonic", lambda: timer["now"])
    wallet = HistoryWallet([_settled(H1)])
    paid: list[Any] = []
    engine = reconciler(repository, clock, wallet, paid)
    read = engine.service._payment_result

    def read_then_pass_deadline(payment_hash: str, row: dict[str, Any]) -> dict[str, Any]:
        timer["now"] = 100.0
        return read(payment_hash, row)

    monkeypatch.setattr(engine.service, "_payment_result", read_then_pass_deadline)
    engine.reconcile()
    assert repository.find_by_payment_hash(H1).status == "settled"
    assert len(paid) == 1
