from __future__ import annotations

import json
import logging
import time

import pytest

from openreceive.nwc.errors import WalletError, redact_secrets
from openreceive.payments.reconciliation import ATTEMPT_EXPIRY_GRACE_SECONDS
from openreceive.server import Service
from openreceive.server.reconcile import ABSENCE_REPAIR_RETRY_SECONDS, Reconciler
from openreceive.server.reconcile_scan import new_window
from openreceive.storage import PaymentInsert
from openreceive.storage.repository import ABSENCE_REQUEUE_LOOKBACK_SECONDS
from openreceive.testing import FakeWallet
from tests.conftest import load_vector
from tests.storage.test_sql_repository import (
    H1,
    H2,
    checkout,
    close_as_not_found,
    set_checkout_data,
)


class HistoryWallet(FakeWallet):
    def __init__(self, rows, page_size=20):
        super().__init__()
        self.rows = rows
        self.page_size = page_size
        self.calls = []

    def list_transactions(self, request):
        self.calls.append(dict(request))
        offset = request.get("offset", 0)
        return {"transactions": self.rows[offset : offset + self.page_size]}


def reconciler(repository, clock, wallet, paid):
    return Reconciler(
        service=Service(
            wallet, price_provider=False, swap_providers=[], clock=lambda: clock["now"]
        ),
        repository=repository,
        on_paid=paid.append,
        clock=lambda: clock["now"],
    )


PROGRESS = load_vector("reconcile-progress.json")
# The deadline-cut vectors run once per clock source, in their own test below.
DEADLINE_CASES = [
    (case, source)
    for case in PROGRESS["vectors"]
    if "pages_before_deadline" in case
    for source in case.get("created_at_sources", ["wallet"])
]
# The wallet that lists a paid invoice by its payment time (issue #210) has its
# own test below.
LISTED_BY_PAYMENT_TIME = next(case for case in PROGRESS["vectors"] if "listed_by" in case)


@pytest.mark.parametrize(
    "case",
    [
        case
        for case in PROGRESS["vectors"]
        if "pages_before_deadline" not in case and "listed_by" not in case
    ],
    ids=lambda row: row["name"],
)
def test_durable_progress_vectors(case, repository, clock):
    now = clock["now"]
    if "host_created_at" in case:
        host_clock_attempt_gets_its_own_window(case, repository, clock)
        return
    if "mixed_clock_sources" in case:
        mixed_batches_cannot_skip_a_host_timed_attempt(case, repository, clock)
        return
    if "seen_pending" in case:
        a_seen_pending_invoice_ends_the_walk(case, repository, clock)
        return
    if "lease_seconds" in case:
        old = repository.claim_reconcile_gate(
            now=now, interval_seconds=2, lease_seconds=case["lease_seconds"]
        )
        newer = repository.claim_reconcile_gate(now=now + case["new_claim_at"], interval_seconds=2)
        assert newer is not None
        assert (
            repository.checkpoint_reconcile_gate(
                old, old["scheduler"], now=now + case["new_claim_at"]
            )
            is case["expected_old_checkpoint"]
        )
        return
    if "coverage_started_at" in case:
        clock["now"] = case["coverage_started_at"]
        repository.commit_attempt(
            PaymentInsert(
                "coverage", H1, checkout("coverage", H1, case["created_at"], case["expires_at"])
            )
        )
        wallet = HistoryWallet([])

        def crossing_deadline(request):
            clock["now"] = max(clock["now"], case["completed_at"])
            return {"transactions": []}

        wallet.list_transactions = crossing_deadline
        engine = reconciler(repository, clock, wallet, [])
        engine.reconcile()
        assert repository.find_by_payment_hash(H1).status == "pending"
        clock["now"] = case["next_scan_at"]
        engine.reconcile()
        assert repository.find_by_payment_hash(H1).status == "expired"
        return
    count = case.get("pending_count", 1)
    paid_hash = f"{count:064x}"
    for i in range(count):
        h = f"{i + 1:064x}"
        created = now + i * case.get("creation_stride", 0)
        saved = checkout(f"progress-{i}", h, created, created + 600)
        saved["created_at_source"] = "wallet"
        repository.commit_attempt(PaymentInsert(f"progress-{i}", h, saved))
    total = case.get("history_rows", 1)
    rows = [
        {"payment_hash": f"{10000 + i:064x}", "created_at": now, "settled_at": now + 1}
        for i in range(total)
    ]
    if "expected_closed" not in case:
        rows[case.get("paid_index", 0) if "history_rows" in case else 0]["payment_hash"] = paid_hash
    wallet = HistoryWallet(rows, case.get("page_size", 20))
    if "failed_cohorts" in case:
        normal_list = wallet.list_transactions

        def list_with_failed_history(request):
            if request["from"] < now + case["paid_index"] * case["creation_stride"] - 60:
                wallet.calls.append(dict(request))
                raise RuntimeError("historical cohort unavailable")
            return normal_list(request)

        wallet.list_transactions = list_with_failed_history
    paid = []
    failed_fulfillments = case.get("failed_fulfillments", 0)

    def fulfill(event):
        nonlocal failed_fulfillments
        if failed_fulfillments:
            failed_fulfillments -= 1
            raise RuntimeError("host rollback")
        paid.append(event)

    clock["now"] = now + 1600
    for pass_index in range(case.get("max_passes", 3)):
        for arrival in range(case.get("arrivals_per_pass", 0)):
            ref = f"arrival-{pass_index}-{arrival}"
            h = f"{50000 + pass_index * case['arrivals_per_pass'] + arrival:064x}"
            saved = checkout(ref, h, clock["now"], clock["now"] + 600)
            saved["created_at_source"] = "wallet"
            repository.commit_attempt(PaymentInsert(ref, h, saved))
        # Recreate the reconciler on every slice; only DB state carries progress.
        before = len(wallet.calls)
        engine = reconciler(repository, clock, wallet, paid)
        engine._on_paid = fulfill
        engine.reconcile()
        assert len(wallet.calls) - before <= 50
        clock["now"] += 12
    record = repository.find_by_payment_hash(paid_hash)
    if "expected_closed" in case:
        assert record.status == "pending"
    else:
        assert record.status == "settled" and len(paid) == 1
    # Every persisted checkpoint is bounded; no raw wallet transaction/preimage.
    claim = repository.claim_reconcile_gate(now=clock["now"], interval_seconds=2)
    assert claim is not None
    assert (
        len(json.dumps(claim).encode())
        <= load_vector("reconcile-progress.json")["max_checkpoint_bytes"]
    )
    assert "settled_at" not in json.dumps(claim)


@pytest.mark.parametrize(
    ("case", "source"),
    DEADLINE_CASES,
    ids=[f"{case['name']} ({source}-timed)" for case, source in DEADLINE_CASES],
)
def test_deadline_cut_vectors(case, source, repository, clock, monkeypatch):
    from openreceive.server import reconcile

    # A short real slice: the cut page waits out the deadline like the client.
    monkeypatch.setattr(reconcile, "RECONCILE_SCAN_TIMEOUT_SECONDS", 0.3)
    now = clock["now"]
    saved = checkout("deadline-cut", H1, now, now + 600)
    saved["created_at_source"] = source
    repository.commit_attempt(PaymentInsert("deadline-cut", H1, saved))
    rows = [
        {"payment_hash": f"{10000 + i:064x}", "created_at": now, "settled_at": now + 1}
        for i in range(case["history_rows"])
    ]
    rows[case["paid_index"]]["payment_hash"] = H1
    wallet = HistoryWallet(rows, case["page_size"])
    answer_page = wallet.list_transactions
    answered = []

    def page_until_deadline(request):
        if len(answered) < case["pages_before_deadline"]:
            answered.append(request["offset"])
            return answer_page(request)
        # The next page is still in flight when the slice deadline passes.
        wallet.calls.append(dict(request))
        while time.monotonic() < request["_deadline"]:
            time.sleep(max(request["_deadline"] - time.monotonic(), 0.001))
        raise WalletError("TIMEOUT", "Wallet history scan deadline exceeded.")

    wallet.list_transactions = page_until_deadline
    paid = []
    for _ in range(case["max_passes"]):
        answered.clear()
        before = len(wallet.calls)
        reconciler(repository, clock, wallet, paid).reconcile()
        assert len(wallet.calls) - before <= case["pages_before_deadline"] + 1
        clock["now"] += 12
    assert repository.find_by_payment_hash(H1).status == "settled"
    assert len(paid) == 1


def test_first_page_cut_by_the_deadline_still_fails_the_pass(repository, clock, monkeypatch):
    from openreceive.server import reconcile

    monkeypatch.setattr(reconcile, "RECONCILE_SCAN_TIMEOUT_SECONDS", 0.3)
    now = clock["now"]
    saved = checkout("silent", H1, now, now + 600)
    saved["created_at_source"] = "wallet"
    repository.commit_attempt(PaymentInsert("silent", H1, saved))
    wallet = HistoryWallet([{"payment_hash": H1, "created_at": now, "settled_at": now + 1}])

    def never_answers(request):
        wallet.calls.append(dict(request))
        while time.monotonic() < request["_deadline"]:
            time.sleep(max(request["_deadline"] - time.monotonic(), 0.001))
        raise WalletError("TIMEOUT", "Wallet history scan deadline exceeded.")

    wallet.list_transactions = never_answers
    paid = []
    assert reconciler(repository, clock, wallet, paid).gated_reconcile()["reason"] == "scan_failed"
    assert len(wallet.calls) == 1
    assert repository.find_by_payment_hash(H1).status == "pending" and not paid


def host_clock_attempt_gets_its_own_window(case, repository, clock):
    host, timed = H1, H2
    host_at, timed_at, overlap = case["host_created_at"], case["wallet_created_at"], case["overlap"]
    # Legacy host-clock row: the saved checkout carries no created_at_source.
    repository.commit_attempt(
        PaymentInsert("host-clock", host, checkout("host-clock", host, host_at, host_at + 600))
    )
    saved = checkout("wallet-timed", timed, timed_at, case["wallet_expires_at"])
    saved["created_at_source"] = "wallet"
    repository.commit_attempt(PaymentInsert("wallet-timed", timed, saved))
    wallet = HistoryWallet(
        [{"payment_hash": timed, "created_at": timed_at, "settled_at": timed_at + 1}]
    )
    paid = []
    clock["now"] = timed_at + overlap
    for pass_index in range(case["max_passes"]):
        before = len(wallet.calls)
        reconciler(repository, clock, wallet, paid).reconcile()
        if pass_index == 0:
            first = wallet.calls[before]
            assert (first["from"], first.get("until")) == (
                timed_at - overlap,
                case["wallet_expires_at"] + case["grace"],
            )
            assert repository.find_by_payment_hash(timed).status == "settled"
        clock["now"] += 12
    assert len(paid) == 1
    assert any(call["from"] == 0 and "until" not in call for call in wallet.calls)


@pytest.mark.parametrize(
    "paid_at",
    [*LISTED_BY_PAYMENT_TIME["paid_at"], None],
    ids=lambda value: "unpaid" if value is None else f"paid at {value}",
)
def test_wallet_that_lists_a_paid_invoice_by_its_payment_time_still_settles(
    paid_at, repository, clock
):
    """Issue #210: Alby Hub applies from/until to the time a row last changed,
    so it lists a paid invoice at the time it was paid."""
    case = LISTED_BY_PAYMENT_TIME
    clock["now"] = case["scan_at"]
    saved = checkout("order-210", H1, case["created_at"], case["expires_at"])
    saved["created_at_source"] = "wallet"
    repository.commit_attempt(PaymentInsert("order-210", H1, saved))
    rows = (
        []
        if paid_at is None
        else [{"payment_hash": H1, "created_at": case["created_at"], "settled_at": paid_at}]
    )
    wallet = HistoryWallet(rows)

    def lists_by_payment_time(request):
        wallet.calls.append(dict(request))
        listed = [
            row
            for row in rows
            if request["from"] <= row["settled_at"]
            and (request.get("until") is None or row["settled_at"] <= request["until"])
        ]
        offset = request.get("offset", 0)
        return {"transactions": listed[offset : offset + 20]}

    wallet.list_transactions = lists_by_payment_time
    paid = []
    reconciler(repository, clock, wallet, paid).reconcile(overlap_seconds=case["overlap"])
    first = wallet.calls[0]
    assert (first["from"], first.get("until")) == (
        case["created_at"] - case["overlap"],
        case["expires_at"] + case["grace"],
    )
    stored = repository.find_by_payment_hash(H1)
    if paid_at is None:
        assert (stored.status, stored.status_reason) == ("expired", "not_found_after_expiry")
        assert paid == []
    else:
        assert (stored.status, stored.paid_at) == ("settled", paid_at)
        assert len(paid) == 1


def test_a_saved_window_is_scanned_to_the_end_its_attempts_give(repository, clock):
    """Issue #210: a window 0.6.9 queued but had not started carries the end 60
    seconds after creation and may still prove absence. Its saved end is never
    trusted."""
    created_at, expires_at = 5000, 5600
    clock["now"] = expires_at + ATTEMPT_EXPIRY_GRACE_SECONDS + 100
    saved = checkout("saved-window", H1, created_at, expires_at)
    saved["created_at_source"] = "wallet"
    repository.commit_attempt(PaymentInsert("saved-window", H1, saved))
    # The checkpoint an earlier pass left: one fresh window, not started yet.
    queued_at = clock["now"] - 60
    window = new_window([repository.find_pending_attempt(H1).as_dict()], queued_at, 60)
    window["until"] = created_at + 60
    assert (window["offset"], window["view"], window["absence_safe"]) == (0, "default", True)
    claim = repository.claim_reconcile_gate(now=queued_at, interval_seconds=3)
    assert repository.checkpoint_reconcile_gate(
        claim, {"cursor": None, "windows": [window]}, now=queued_at, release=True
    )
    # The wallet lists the paid invoice by the time it was paid.
    row = {"payment_hash": H1, "created_at": created_at, "settled_at": created_at + 75}
    wallet = HistoryWallet([])

    def lists_by_payment_time(request):
        wallet.calls.append(dict(request))
        inside = request["from"] <= row["settled_at"] and (
            request.get("until") is None or row["settled_at"] <= request["until"]
        )
        offset = request.get("offset", 0)
        return {"transactions": ([row] if inside else [])[offset : offset + 20]}

    wallet.list_transactions = lists_by_payment_time
    paid = []
    assert reconciler(repository, clock, wallet, paid).gated_reconcile()["reason"] == "ran"
    assert wallet.calls[0]["until"] == expires_at + ATTEMPT_EXPIRY_GRACE_SECONDS
    stored = repository.find_by_payment_hash(H1)
    assert (stored.status, stored.paid_at) == ("settled", created_at + 75)
    assert len(paid) == 1


def test_attempts_closed_as_not_found_are_rescanned_once(repository, clock, caplog):
    """Issue #210: an attempt closed as not found while its payment sat in the
    wallet is asked about again, once per database, when the engine upgrades."""
    now = clock["now"]
    recent = now - 86_400
    paid_late = close_as_not_found(repository, "paid-late", recent)
    never_paid = close_as_not_found(repository, "never-paid", recent + 5)
    host_timed = close_as_not_found(repository, "host-timed", recent + 10, source="host")
    wallet_said_expired = close_as_not_found(
        repository, "wallet-said-expired", recent + 15, reason="wallet_reported_expired"
    )
    too_old = close_as_not_found(repository, "too-old", now - ABSENCE_REQUEUE_LOOKBACK_SECONDS - 1)
    assert repository.absence_closures_requeued() is False

    # The payment landed 75 seconds after the invoice was made; the wallet lists it by that time.
    row = {"payment_hash": paid_late, "created_at": recent, "settled_at": recent + 75}
    wallet = HistoryWallet([])

    def lists_by_payment_time(request):
        wallet.calls.append(dict(request))
        inside = (
            not request.get("unpaid")
            and request["from"] <= row["settled_at"]
            and (request.get("until") is None or row["settled_at"] <= request["until"])
        )
        offset = request.get("offset", 0)
        return {"transactions": ([row] if inside else [])[offset : offset + 20]}

    wallet.list_transactions = lists_by_payment_time
    paid = []
    with caplog.at_level(logging.INFO, logger="openreceive"):
        reconciler(repository, clock, wallet, paid).reconcile()

    assert repository.absence_closures_requeued() is True
    # The late payment is fulfilled once.
    assert [event.payment_hash for event in paid] == [paid_late]
    stored = repository.find_by_payment_hash(paid_late)
    assert (stored.status, stored.paid_at) == ("settled", recent + 75)
    # An unpaid attempt closes again.
    stored = repository.find_by_payment_hash(never_paid)
    assert (stored.status, stored.status_reason) == ("expired", "not_found_after_expiry")
    for payment_hash, reason in (
        (host_timed, "not_found_after_expiry"),
        (wallet_said_expired, "wallet_reported_expired"),
        (too_old, "not_found_after_expiry"),
    ):
        # Left as it was.
        stored = repository.find_by_payment_hash(payment_hash)
        assert (stored.status, stored.status_reason) == ("expired", reason)
    requeue_lines = [
        record.getMessage()
        for record in caplog.records
        if "payment.reconcile.requeued" in record.getMessage()
    ]
    assert requeue_lines == [
        "[openreceive] payment.reconcile.requeued: 2 attempts closed as not found "
        "are checked against the wallet again"
    ]

    # Once per database: nothing is pending, so later passes ask the wallet nothing.
    before = len(wallet.calls)
    clock["now"] += 60
    assert reconciler(repository, clock, wallet, paid).gated_reconcile() == {"reason": "no_pending"}
    assert repository.requeue_absence_closures(now=clock["now"]) == 0
    assert len(wallet.calls) == before
    assert repository.find_by_payment_hash(never_paid).status == "expired"
    assert len(paid) == 1


def test_first_pass_marks_an_empty_ledger_repaired_and_leaves_the_gate_alone(repository, clock):
    wallet = HistoryWallet([])
    assert reconciler(repository, clock, wallet, []).gated_reconcile() == {"reason": "no_pending"}
    # A ledger with nothing to repair is marked done by its first pass.
    assert repository.absence_closures_requeued() is True
    assert wallet.calls == []
    # The repair leaves the scan gate alone.
    assert repository.claim_reconcile_gate(now=clock["now"], interval_seconds=60) is not None


def _one_paid_wallet_timed_attempt(repository, clock):
    now = clock["now"]
    saved = checkout("order", H1, now, now + 600)
    saved["created_at_source"] = "wallet"
    repository.commit_attempt(PaymentInsert("order", H1, saved))
    return HistoryWallet([{"payment_hash": H1, "created_at": now, "settled_at": now + 1}])


def test_a_failed_rescan_repair_is_tried_again_after_the_retry_wait(
    repository, clock, caplog, monkeypatch
):
    wallet = _one_paid_wallet_timed_attempt(repository, clock)
    repair = repository.requeue_absence_closures
    tried_at = []

    def fails_once(*, now):
        tried_at.append(now)
        if len(tried_at) == 1:
            raise RuntimeError("meta table unavailable")
        return repair(now=now)

    monkeypatch.setattr(repository, "requeue_absence_closures", fails_once)
    paid = []
    # One reconciler, as one process has: the retry time is its own.
    engine = reconciler(repository, clock, wallet, paid)
    started = clock["now"]
    with caplog.at_level(logging.WARNING, logger="openreceive"):
        # The pass still runs.
        assert engine.gated_reconcile()["reason"] == "ran"
    warnings = [
        record.getMessage()
        for record in caplog.records
        if "requeueing attempts closed as not found failed" in record.getMessage()
    ]
    assert len(warnings) == 1 and "meta table unavailable" in warnings[0]
    assert repository.find_by_payment_hash(H1).status == "settled" and len(paid) == 1
    assert repository.absence_closures_requeued() is False

    # A pass inside the wait does not try the repair; the first pass after it does.
    clock["now"] = started + ABSENCE_REPAIR_RETRY_SECONDS - 1
    assert engine.gated_reconcile() == {"reason": "no_pending"}
    assert tried_at == [started]
    clock["now"] = started + ABSENCE_REPAIR_RETRY_SECONDS
    assert engine.gated_reconcile() == {"reason": "no_pending"}
    assert tried_at == [started, started + ABSENCE_REPAIR_RETRY_SECONDS]
    assert repository.absence_closures_requeued() is True

    # After one success it is never called again.
    clock["now"] += 10 * ABSENCE_REPAIR_RETRY_SECONDS
    assert engine.gated_reconcile() == {"reason": "no_pending"}
    assert len(tried_at) == 2


def test_a_repository_without_the_rescan_repair_is_skipped(repository, clock):
    class CustomRepository:
        """The required operations only, as a custom repository may have."""

        def __getattr__(self, name):
            if name in ("absence_closures_requeued", "requeue_absence_closures"):
                raise AttributeError(name)
            return getattr(repository, name)

    wallet = _one_paid_wallet_timed_attempt(repository, clock)
    paid = []
    assert reconciler(CustomRepository(), clock, wallet, paid).gated_reconcile()["reason"] == "ran"
    assert repository.find_by_payment_hash(H1).status == "settled" and len(paid) == 1
    assert repository.absence_closures_requeued() is False


def mixed_batches_cannot_skip_a_host_timed_attempt(case, repository, clock):
    start, count = case["created_at_start"], case["pending_count"]
    rows = []
    for i in range(count):
        h = f"{i + 1:064x}"
        saved = checkout(f"mixed-{i}", h, start + i, start + i + 100_000)
        saved["created_at_source"] = "wallet" if i % 2 == 0 else "host"
        repository.commit_attempt(PaymentInsert(f"mixed-{i}", h, saved))
        row = {"payment_hash": h, "created_at": start + i}
        if i == case["paid_index"]:
            row["settled_at"] = case["settled_at"]
        rows.append(row)
    wallet = HistoryWallet(rows, case["page_size"])

    def honors_window(request):
        wallet.calls.append(dict(request))
        visible = [
            row
            for row in rows
            if (request.get("unpaid") or "settled_at" in row)
            and row["created_at"] >= request["from"]
            and (request.get("until") is None or row["created_at"] <= request["until"])
        ]
        offset = request.get("offset", 0)
        return {"transactions": visible[offset : offset + case["page_size"]]}

    wallet.list_transactions = honors_window
    paid = []
    clock["now"] = start + count + 1000
    for _ in range(case["max_passes"]):
        # Recreate the reconciler on every slice; only DB state carries progress.
        before = len(wallet.calls)
        reconciler(repository, clock, wallet, paid).reconcile()
        assert len(wallet.calls) - before <= PROGRESS["max_pages"]
        clock["now"] += case["pass_seconds"]
    paid_hash = f"{case['paid_index'] + 1:064x}"
    assert repository.find_by_payment_hash(paid_hash).status == "settled"
    assert [event.payment_hash for event in paid] == [paid_hash]
    statuses = [repository.find_by_payment_hash(f"{i + 1:064x}").status for i in range(count)]
    assert statuses.count("pending") == count - 1
    claim = repository.claim_reconcile_gate(now=clock["now"], interval_seconds=2)
    assert claim is not None
    assert len(claim["scheduler"]["windows"]) <= PROGRESS["max_windows"]
    assert len(json.dumps(claim).encode()) <= PROGRESS["max_checkpoint_bytes"]


def a_seen_pending_invoice_ends_the_walk(case, repository, clock):
    saved = checkout("seen-pending", H1, case["created_at"], case["expires_at"])
    saved["created_at_source"] = "wallet"
    repository.commit_attempt(PaymentInsert("seen-pending", H1, saved))
    row = {
        "type": "incoming",
        "payment_hash": H1,
        "created_at": case["created_at"],
        "transaction_state": "pending",
    }
    wallet = HistoryWallet([])

    def honors_unpaid(request):
        wallet.calls.append(dict(request))
        visible = [row] if request.get("unpaid") else []
        offset = request.get("offset", 0)
        return {"transactions": visible[offset : offset + 20]}

    wallet.list_transactions = honors_unpaid
    paid = []
    for at, status in (
        (case["first_scan_at"], "pending"),
        (case["last_scan_at"], case["status_after_grace"]),
    ):
        clock["now"] = at
        wallet.calls.clear()
        reconciler(repository, clock, wallet, paid).reconcile()
        # The settled view, then the unpaid page, and no page after it.
        assert len(wallet.calls) == case["calls_per_pass"]
        assert [call.get("unpaid") is True for call in wallet.calls] == [False, True]
        assert repository.find_by_payment_hash(H1).status == status
    assert paid == []


@pytest.mark.parametrize(
    "case", load_vector("secret-redaction.json")["vectors"], ids=lambda row: row["name"]
)
def test_secret_redaction_vectors(case):
    assert redact_secrets(case["input"]) == case["expected"]


def test_disabled_http_opportunism_does_not_disable_worker_and_failed_delivery_is_omitted(
    repository, clock
):
    now = clock["now"]
    repository.commit_attempt(PaymentInsert("retry", H1, checkout("retry", H1, now, now + 600)))
    wallet = HistoryWallet([{"payment_hash": H1, "settled_at": now + 2}])
    paid = []
    worker = reconciler(repository, clock, wallet, paid)
    worker.opportunistic_reconcile = False
    assert worker.maybe_reconcile()["reason"] == "disabled"
    assert not wallet.calls
    worker._on_paid = lambda _: (_ for _ in ()).throw(RuntimeError("host rollback"))
    assert worker.reconcile() == []
    assert repository.find_by_payment_hash(H1).status == "pending"
    clock["now"] += 12
    worker._on_paid = paid.append
    assert worker.reconcile()[0]["status"] == "settled"
    assert len(paid) == 1
    assert (
        worker.handle_notification(
            {
                "notification_type": "payment_received",
                "notification": {"payment_hash": H1, "settled_at": now + 2},
            }
        )
        == "scanned"
    )
    assert len(paid) == 1


@pytest.mark.parametrize(
    "case",
    load_vector("attempt-reconciliation.json")["snapshot_cases"],
    ids=lambda row: row["name"],
)
def test_persisted_snapshot_deadline_vectors(case, repository, clock):
    from openreceive.payments.reconciliation import transition
    from tests.storage.test_sql_repository import swap_data

    repository.commit_attempt(
        PaymentInsert(
            "snapshot",
            H1,
            checkout("snapshot", H1, case["created_at"], case["wallet_expires_at"]),
            swap_data=swap_data("USDT_TRON", case["instruction_expires_at"]),
        )
    )
    attempt = repository.find_pending_attempt(H1)
    assert attempt.expires_at == case["wallet_expires_at"]
    assert (
        transition(
            expires_at=attempt.expires_at, status="not_found", observed_at=case["observed_at"]
        )
        == case["expected"]
    )


def test_positive_finality_survives_a_later_invalid_page(repository, clock):
    now = clock["now"]
    second = "2" * 64
    for reference, hash_value in (("paid-first", H1), ("unresolved", second)):
        repository.commit_attempt(
            PaymentInsert(reference, hash_value, checkout(reference, hash_value, now, now + 600))
        )
    rows = [{"payment_hash": H1, "settled_at": now + 500}]
    rows.extend({"payment_hash": f"{100 + index:064x}"} for index in range(19))
    wallet = HistoryWallet(rows)
    wallet.list_transactions = lambda request: {
        "transactions": rows if request["offset"] == 0 else [None, "invalid"]
    }
    clock["now"] += 1600
    paid = []
    worker = reconciler(repository, clock, wallet, paid)
    assert worker.gated_reconcile()["reason"] == "scan_failed"
    assert repository.find_by_payment_hash(H1).status == "settled"
    assert repository.find_by_payment_hash(second).status == "pending"
    assert len(paid) == 1


@pytest.mark.parametrize("via_notification", [False, True])
@pytest.mark.parametrize("observed_at", [2600, 2900])
def test_late_swap_settlement_uses_saved_wallet_deadline(
    repository, clock, via_notification, observed_at
):
    from tests.storage.test_sql_repository import swap_data

    # Persisted pre-upgrade snapshots omit provenance; the wider scan must still
    # find a payout at 2600, before the actual wallet expiry at 2800.
    repository.commit_attempt(
        PaymentInsert(
            "late-swap",
            H1,
            checkout("late-swap", H1, 1000, 2800),
            swap_data=swap_data("USDT_TRON", 1600),
        )
    )
    clock["now"] = 2500
    wallet = HistoryWallet([])
    paid = []
    worker = reconciler(repository, clock, wallet, paid)
    worker.reconcile()
    assert repository.find_by_payment_hash(H1).status == "pending"
    clock["now"] = observed_at
    row = {"payment_hash": H1, "created_at": 1000, "expires_at": 2800, "settled_at": 2600}
    wallet.rows.append(row)
    event = {"notification_type": "payment_received", "notification": row}
    if via_notification:
        assert worker.handle_notification(event) == "settled"
    else:
        worker.reconcile()
    assert repository.find_by_payment_hash(H1).status == "settled"
    worker.handle_notification(event)
    clock["now"] += 12
    worker.reconcile()
    assert len(paid) == 1
    assert repository.find_by_payment_hash(H1).swap_data is not None


def test_late_page_cannot_apply_absence_after_request_deadline(monkeypatch):
    from openreceive.server import reconcile_scan

    timer = {"now": 0.0}
    monkeypatch.setattr(reconcile_scan.time, "monotonic", lambda: timer["now"])
    wallet = HistoryWallet([])

    def slow_page(_request):
        timer["now"] = 11.0
        return {"transactions": []}

    wallet.list_transactions = slow_page
    service = Service(wallet, price_provider=False, swap_providers=[])
    window = reconcile_scan.new_window(
        [{"payment_hash": H1, "created_at": 1000, "expires_at": 1600}], 3000, 60
    )
    assert reconcile_scan.scan_slice(service, window, max_pages=50, deadline=9.0) == (
        [],
        False,
        False,
    )
    assert window["view"] == "default" and window["offset"] == 0


def test_one_unreadable_pending_row_does_not_stop_the_pass(repository, clock, caplog):
    """A row whose saved invoice cannot be read failed every pass at its first
    step, so no payment of any order was found until the row was repaired by
    hand. The pass now skips it, says so, and checks the others."""
    now = clock["now"]
    for name, payment_hash in (("unreadable", H1), ("paid", H2)):
        saved = checkout(name, payment_hash, now, now + 600)
        saved["created_at_source"] = "wallet"
        repository.commit_attempt(PaymentInsert(name, payment_hash, saved))
    set_checkout_data(repository, H1, "[]")
    wallet = HistoryWallet([{"payment_hash": H2, "created_at": now, "settled_at": now + 1}])
    paid = []
    clock["now"] = now + 5
    with caplog.at_level(logging.ERROR, logger="openreceive"):
        outcome = reconciler(repository, clock, wallet, paid).gated_reconcile()
    assert outcome["reason"] == "ran", outcome
    assert [check["payment_hash"] for check in outcome["checks"]] == [H2]
    assert repository.find_by_payment_hash(H2).status == "settled"
    assert [payment.payment_hash for payment in paid] == [H2]
    assert "payment.reconcile.unreadable_row" in caplog.text and H1 in caplog.text
    # Passed over, not closed: once repaired it is checked like any other.
    set_checkout_data(repository, H1, json.dumps(checkout("unreadable", H1, now, now + 600)))
    assert repository.find_by_payment_hash(H1).status == "pending"


def test_the_gate_lease_outlasts_a_pass_that_used_its_whole_time(repository, clock):
    """A pass is bounded to 9 seconds of real time, but the gate counts whole
    seconds: claimed at 100.9 it reads 100, and ending at 110.3 it reads 110.
    A lease of ten seconds was over by then, so the pass lost its last
    checkpoint: its absence results and its place in a long wallet history.
    The JS gate's rule: the pass's bound in whole seconds, plus two."""
    now = clock["now"]
    saved = checkout("slow", H1, now - 10, now + 590)
    saved["created_at_source"] = "wallet"
    repository.commit_attempt(PaymentInsert("slow", H1, saved))
    wallet = HistoryWallet([])

    def slow(request):
        wallet.calls.append(dict(request))
        clock["now"] = now + 10
        return {"transactions": []}

    wallet.list_transactions = slow
    paid = []
    outcome = reconciler(repository, clock, wallet, paid).gated_reconcile()
    assert outcome["reason"] == "ran", outcome
    assert [check["payment_hash"] for check in outcome["checks"]] == [H1]
    assert paid == []


def test_a_pass_that_died_holds_the_gate_for_its_lease_and_no_longer(repository, clock):
    now = clock["now"]
    saved = checkout("died", H1, now - 10, now + 590)
    saved["created_at_source"] = "wallet"
    repository.commit_attempt(PaymentInsert("died", H1, saved))
    wallet = HistoryWallet([])

    def relay_closed(request):
        raise WalletError("WALLET_UNAVAILABLE", "relay closed")

    wallet.list_transactions = relay_closed
    assert reconciler(repository, clock, wallet, []).gated_reconcile()["reason"] == "scan_failed"
    assert repository.claim_reconcile_gate(now=now + 10, interval_seconds=3) is None
    assert repository.claim_reconcile_gate(now=now + 11, interval_seconds=3) is not None
