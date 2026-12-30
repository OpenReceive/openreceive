"""The storage-aware app over SQLite with the fakes: mint → poll → settle →
fulfill exactly once, notifications, closure after expiry+grace, the
built-in rate limiter, and the swap flow through the fake provider."""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import create_engine

from openreceive.payments import ATTEMPT_EXPIRY_GRACE_SECONDS
from openreceive.server import Host, HttpRequest, OpenReceiveApp, Service
from openreceive.server.notifications import run_notifications_worker
from openreceive.storage import PaymentSettlement
from openreceive.storage.sql import SqlPaymentRepository
from openreceive.testing import FakeSwapProvider, FakeWallet, StaticPriceProvider

REFERENCE = "order-42"


class Harness:
    def __init__(
        self, tmp_path: Path, *, rate_limiting: bool | dict[str, Any] = False, swaps: bool = True
    ) -> None:
        self.now = 1_700_000_000
        self.wallet = FakeWallet(clock=lambda: self.now)
        self.provider = FakeSwapProvider(clock=lambda: self.now)
        self.paid: list[PaymentSettlement] = []
        self.after: list[PaymentSettlement] = []
        engine = create_engine(f"sqlite:///{tmp_path / 'app.sqlite3'}")
        self.repository = SqlPaymentRepository(engine, clock=lambda: self.now)
        self.repository.create_tables()
        self.service = Service(
            self.wallet,
            price_provider=StaticPriceProvider(),
            swap_providers=[self.provider] if swaps else [],
            clock=lambda: self.now,
        )
        self.host = Host(
            amount_for=lambda reference: (
                {"currency": "USD", "value": "1.00", "description": "one button"}
                if reference == REFERENCE
                else None
            ),
            authorize=lambda context: (
                context.request is not None and context.request.get("user") == "alice"
            ),
            on_paid=self.paid.append,
            after_paid=self.after.append,
        )
        self.app = OpenReceiveApp(
            service=self.service,
            host=self.host,
            repository=self.repository,
            rate_limiting=rate_limiting,
            client_ip=lambda request: request.get("ip") if isinstance(request, dict) else None,
            clock=lambda: self.now,
        )

    def call(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        *,
        user: str = "alice",
        ip: str = "203.0.113.9",
    ) -> tuple[int, dict[str, Any], dict[str, str]]:
        raw = b"" if body is None else json.dumps(body).encode()
        route, _, query = path.partition("?")
        request = HttpRequest(
            method=method,
            path=f"/openreceive{route}",
            query_string=query,
            headers={"content-type": "application/json"},
            body=raw,
            content_length=len(raw),
            framework_request={"user": user, "ip": ip},
        )
        status, payload, headers = self.app.handle(request)
        return status, payload, headers


@pytest.fixture
def harness(tmp_path: Path) -> Harness:
    return Harness(tmp_path)


def test_mint_poll_settle_fulfills_exactly_once(harness: Harness) -> None:
    status, body, headers = harness.call("POST", "/checkouts/prepare", {"reference": REFERENCE})
    assert (
        status == 200 and body["amount_msats"] == 2_000_000 and body["description"] == "one button"
    )
    assert body["fiat_quote"]["btc_fiat_price"] == "50000.00"
    assert len(body["payment_methods"]) == 7 and all(
        option["available"] for option in body["payment_methods"]
    )

    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201, body
    checkout = body["checkout"]
    payment_hash = checkout["payment_hash"]
    assert checkout["bolt11"] == "lnbcopenreceive000001" and body["description"] == "one button"
    assert harness.repository.list_for_reference(REFERENCE)[0].status == "pending"
    # A repeated create re-serves the committed attempt instead of minting again.
    status, again, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201 and again["checkout"]["payment_hash"] == payment_hash
    assert len(harness.wallet.list_invoices()) == 1

    status, body, _ = harness.call(
        "POST", "/payments/check", {"reference": REFERENCE, "payment_hash": payment_hash}
    )
    assert status == 200 and body["status"] == "pending" and "details" not in body

    harness.wallet.settle_invoice(payment_hash, settled_at=harness.now + 5)
    harness.now += 3  # past the 3 s gate floor for a young invoice
    status, body, _ = harness.call(
        "POST", "/payments/check", {"reference": REFERENCE, "payment_hash": payment_hash}
    )
    assert status == 200 and body["status"] == "settled" and body["paid_at"] == harness.now + 2
    assert body["details"]["paid_at_source"] == "settled_at"
    assert (
        "preimage" not in body["details"]["transaction"]
        and "invoice" not in body["details"]["transaction"]
    )
    assert [item.reference for item in harness.paid] == [REFERENCE]
    assert harness.paid[0].connection is not None
    assert [item.reference for item in harness.after] == [REFERENCE]

    # Replays: another poll and another pass never fulfill twice.
    harness.now += 3
    status, body, _ = harness.call(
        "POST", "/payments/check", {"reference": REFERENCE, "payment_hash": payment_hash}
    )
    assert status == 200 and body["status"] == "settled"
    harness.app.reconcile()
    assert len(harness.paid) == 1
    # A new checkout under a settled reference is refused, never fulfilled again.
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 409 and body["message"] == "This reference is already paid."


def test_a_check_that_saw_the_invoice_unpaid_says_when_it_saw_it(harness: Harness) -> None:
    # OpenAPI PaymentDetails: `observed_at` is required and a whole number.
    # A pass that found the invoice in the wallet, unpaid, answered it as null.
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    payment_hash = body["checkout"]["payment_hash"]
    harness.now += 3  # past the 3 s gate floor for a young invoice
    status, body, _ = harness.call(
        "POST", "/payments/check", {"reference": REFERENCE, "payment_hash": payment_hash}
    )
    assert status == 200 and body["status"] == "pending"
    assert body["details"] == {
        "transaction": {"payment_hash": payment_hash, "transaction_state": "pending"},
        "observed_at": harness.now,
    }
    assert harness.paid == []


def test_authorization_and_unknown_reference(harness: Harness) -> None:
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE}, user="mallory")
    assert status == 403 and body["code"] == "FORBIDDEN"
    status, body, _ = harness.call("POST", "/checkouts", {"reference": "nope"})
    assert status == 404 and body["message"] == "Unknown reference."
    status, body, _ = harness.call(
        "POST", "/payments/check", {"reference": REFERENCE, "payment_hash": "a" * 64}
    )
    assert status == 404 and body["message"] == "Payment attempt not found for this reference."
    status, body, _ = harness.call("GET", "/rates?currencies=USD")
    assert status == 200 and body == {"bitcoin": {"usd": "50000.00"}}


def test_notification_settles_directly_without_a_wallet_scan(harness: Harness) -> None:
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    payment_hash = body["checkout"]["payment_hash"]
    stop = threading.Event()
    worker = threading.Thread(
        target=run_notifications_worker,
        args=(harness.app.reconciler,),
        kwargs={"interval_seconds": 3600, "stop": stop},
    )
    worker.start()
    try:
        for _ in range(200):
            if harness.wallet._handlers:  # the worker subscribed
                break
            threading.Event().wait(0.01)
        harness.wallet.settle_invoice(payment_hash, notify=True)
        for _ in range(200):
            if harness.paid:
                break
            threading.Event().wait(0.01)
    finally:
        stop.set()
        worker.join(timeout=10)
    assert [item.payment_hash for item in harness.paid] == [payment_hash]
    assert harness.paid[0].details["paid_at_source"] == "settled_at"
    # A notification without finality only wakes a scan; an unknown hash too.
    assert (
        harness.app.reconciler.handle_notification(
            {"notification_type": "payment_received", "notification": {"payment_hash": "b" * 64}}
        )
        == "scanned"
    )
    assert (
        harness.app.reconciler.handle_notification(
            {"notification_type": "other", "notification": {}}
        )
        == "ignored"
    )


def test_the_worker_runs_the_hosts_upkeep_before_each_piece_of_work(harness: Harness) -> None:
    # The worker lives for days, and a web framework only looks after its
    # database connections around a request. `before_work` is where the host
    # does that (Django: close_old_connections), on the thread that then works.
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    payment_hash = body["checkout"]["payment_hash"]
    # Each call: the thread it ran on, and how many payments were recorded by then.
    upkeep: list[tuple[str, int]] = []
    stop = threading.Event()
    worker = threading.Thread(
        target=run_notifications_worker,
        args=(harness.app.reconciler,),
        kwargs={
            "interval_seconds": 3600,
            "stop": stop,
            "before_work": lambda: upkeep.append(
                (threading.current_thread().name, len(harness.paid))
            ),
        },
    )
    worker.start()
    try:
        for _ in range(200):
            if harness.wallet._handlers and upkeep:
                break
            threading.Event().wait(0.01)
        # Before the periodic pass, on the thread that runs it.
        assert upkeep == [("openreceive-reconcile", 0)]
        harness.wallet.settle_invoice(payment_hash, notify=True)
        for _ in range(200):
            if harness.paid:
                break
            threading.Event().wait(0.01)
    finally:
        stop.set()
        worker.join(timeout=10)
    assert [item.payment_hash for item in harness.paid] == [payment_hash]
    # Before the notification was handled, on the thread that delivered it.
    assert upkeep[1:] == [(threading.current_thread().name, 0)]


def test_a_notification_with_sub_second_times_settles_directly(harness: Harness) -> None:
    # A wallet that keeps sub-second times: the whole second is the payment time.
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    payment_hash = body["checkout"]["payment_hash"]
    notification = {
        "notification_type": "payment_received",
        "notification": {
            "type": "incoming",
            "payment_hash": payment_hash,
            "amount": body["checkout"]["amount_msats"],
            "created_at": 1_700_000_000.25,
            "expires_at": 1_700_000_600.999,
            "settled_at": 1_700_000_017.5,
        },
    }
    assert harness.app.reconciler.handle_notification(notification) == "settled"
    assert [(item.payment_hash, item.paid_at) for item in harness.paid] == [
        (payment_hash, 1_700_000_017)
    ]
    assert harness.paid[0].details["paid_at_source"] == "settled_at"


def test_closure_waits_for_a_scan_past_expiry_plus_grace(harness: Harness) -> None:
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    payment_hash = body["checkout"]["payment_hash"]
    expires_at = body["checkout"]["expires_at"]
    # A wallet that still lists the invoice as pending at expiry+grace-1: keep waiting.
    harness.now = expires_at + ATTEMPT_EXPIRY_GRACE_SECONDS - 1
    harness.app.reconcile()
    assert harness.repository.find_by_payment_hash(payment_hash).status == "pending"  # type: ignore[union-attr]
    # At expiry+grace the wallet's own unpaid listing still says pending → attention.
    harness.now = expires_at + ATTEMPT_EXPIRY_GRACE_SECONDS
    harness.app.reconcile()
    assert (
        harness.repository.find_by_payment_hash(payment_hash).status == "pending"
    )  # shared gate remains busy
    harness.now += 12
    harness.app.reconcile()
    row = harness.repository.find_by_payment_hash(payment_hash)
    assert (
        row is not None
        and row.status == "attention"
        and row.status_reason == "unsettled_after_expiry"
    )
    # And a wallet-reported expiry closes another attempt immediately.
    other_reference = REFERENCE
    harness.host.amount_for = lambda reference: {"sats": 1000}
    status, body, _ = harness.call("POST", "/checkouts", {"reference": other_reference})
    assert status == 201
    second = body["checkout"]["payment_hash"]
    harness.wallet.expire_invoice(second)
    harness.now += 3
    harness.app.reconcile()
    row = harness.repository.find_by_payment_hash(second)
    assert (
        row is not None
        and row.status == "expired"
        and row.status_reason == "wallet_reported_expired"
    )
    # The row path serves attention as pending to the payer.
    status, body, _ = harness.call(
        "POST", "/payments/check", {"reference": REFERENCE, "payment_hash": payment_hash}
    )
    assert status == 200 and body["status"] == "pending"


def test_built_in_rate_limiting_meters_minting_only(tmp_path: Path) -> None:
    harness = Harness(tmp_path, rate_limiting={"limit_per_hour": 1})
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201
    # The same reference re-fetches its committed attempt: no mint, no throttle.
    status, _, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201
    harness.host.amount_for = lambda reference: {"sats": 1000}
    status, body, headers = harness.call("POST", "/checkouts", {"reference": "order-43"})
    assert status == 429 and body["retryable"] is True and headers["retry-after"] == "60"
    assert body["message"] == "Too many payment attempts. Please try again later."
    # Another payer (IP) is unaffected.
    status, _, _ = harness.call("POST", "/checkouts", {"reference": "order-44"}, ip="198.51.100.7")
    assert status == 201


def test_swap_flow_through_the_fake_provider(harness: Harness) -> None:
    status, body, _ = harness.call(
        "POST", "/swaps/quote", {"reference": REFERENCE, "pay_in_asset": "USDT_TRON"}
    )
    assert status == 200 and body["pay_amount"] == "1.05" and body["provider"] == "fixedfloat"
    status, body, _ = harness.call(
        "POST", "/swaps", {"reference": REFERENCE, "pay_in_asset": "USDT_TRON"}
    )
    assert status == 201, body
    swap = body["swap"]
    assert "swap_data" not in swap and "provider_token" not in json.dumps(body)
    assert swap["deposit_address"] == "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb"
    assert (
        swap["checkout"]["expires_at"] - swap["checkout"]["created_at"] == 1800
    )  # the provider's floor
    payment_hash = swap["payment_hash"]
    row = harness.repository.find_by_payment_hash(payment_hash)
    assert row is not None and row.swap_data is not None and row.expires_at == harness.now + 900
    # A Lightning attempt may live alongside the swap attempt (another rail).
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201 and body["checkout"]["payment_hash"] != payment_hash
    # Status, refund refused before refund_required, then accepted.
    status, body, _ = harness.call(
        "POST", "/swaps/status", {"reference": REFERENCE, "payment_hash": payment_hash}
    )
    assert status == 200 and body["provider_state"] == "awaiting_deposit"
    status, body, _ = harness.call(
        "POST",
        "/swaps/refunds",
        {
            "reference": REFERENCE,
            "payment_hash": payment_hash,
            "refund_address": "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf",
        },
    )
    assert status == 409
    harness.provider.force_refund_required({"provider_order_id": swap["provider_order_id"]})
    status, body, _ = harness.call(
        "POST",
        "/swaps/refunds",
        {
            "reference": REFERENCE,
            "payment_hash": payment_hash,
            "refund_address": "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBg",
        },
    )
    assert status == 400 and "not a valid USDT_TRON address" in body["message"]
    status, body, _ = harness.call(
        "POST",
        "/swaps/refunds",
        {
            "reference": REFERENCE,
            "payment_hash": payment_hash,
            "refund_address": "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf",
        },
    )
    assert status == 200 and body["provider_state"] == "refund_pending"


def test_placeholder_hooks_warn(tmp_path: Path) -> None:
    from openreceive.server import ALLOW_ALL_AUTHORIZE, LOGGING_ON_PAID

    host = Host(
        amount_for=lambda reference: {"sats": 1},
        authorize=ALLOW_ALL_AUTHORIZE,
        on_paid=LOGGING_ON_PAID,
    )
    assert len(host.placeholder_warnings()) == 2
    engine = create_engine(f"sqlite:///{tmp_path / 'p.sqlite3'}")
    repository = SqlPaymentRepository(engine)
    repository.create_tables()
    with pytest.warns(UserWarning, match="placeholder"):
        OpenReceiveApp(
            service=Service(FakeWallet(), price_provider=False, swap_providers=[]),
            host=host,
            repository=repository,
        )


def test_failed_fulfillment_http_reports_committed_state_and_retries(harness):
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    payment_hash = body["checkout"]["payment_hash"]
    harness.wallet.settle_invoice(payment_hash, settled_at=harness.now + 1)
    harness.now += 12
    harness.app.reconciler._on_paid = lambda _: (_ for _ in ()).throw(
        RuntimeError("rollback fixture")
    )
    status, body, _ = harness.call(
        "POST", "/payments/check", {"reference": REFERENCE, "payment_hash": payment_hash}
    )
    assert status == 200 and body["status"] == "pending"
    assert harness.repository.find_by_payment_hash(payment_hash).status == "pending"
    assert harness.after == []
    harness.now += 12
    harness.app.reconciler._on_paid = harness.paid.append
    status, body, _ = harness.call(
        "POST", "/payments/check", {"reference": REFERENCE, "payment_hash": payment_hash}
    )
    assert status == 200 and body["status"] == "settled"
    assert len(harness.paid) == len(harness.after) == 1


def test_after_paid_error_cannot_reverse_committed_http_settlement(harness):
    _, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    payment_hash = body["checkout"]["payment_hash"]
    harness.wallet.settle_invoice(payment_hash, settled_at=harness.now + 1)
    harness.now += 12
    harness.app.reconciler._after_paid = lambda _: (_ for _ in ()).throw(
        RuntimeError("after commit fixture")
    )
    status, body, _ = harness.call(
        "POST", "/payments/check", {"reference": REFERENCE, "payment_hash": payment_hash}
    )
    assert status == 200 and body["status"] == "settled"
    assert len(harness.paid) == 1


def test_invalid_host_amount_is_internal_and_never_mints(harness):
    harness.host.amount_for = lambda _: {"sats": -1}
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 500 and body["code"] == "INTERNAL"
    assert not harness.wallet.list_invoices()


def test_public_error_drops_arbitrary_details_and_redacts_canonical_messages(harness):
    from openreceive.server.errors import WalletFailureError

    error = WalletFailureError(
        {
            "code": "WALLET_UNAVAILABLE",
            "message": "via NOSTR+WALLETCONNECT:invalid-fixture?secret=invalid-secret",
            "retryable": True,
            "details": {"nested": [{"provider_token": "invalid-token"}]},
        }
    )
    response = harness.app.handler.error_response(error, "req-fixture")
    assert response.status == 503 and response.body["retryable"]
    assert "invalid-secret" not in json.dumps(response.body)
    assert "invalid-token" not in json.dumps(response.body)
    assert "invalid-secret" in str(error)  # original remains untouched


def test_unexpected_error_sink_receives_detached_safe_projection(harness):
    events = []
    error = RuntimeError("via NOSTR+WALLETCONNECT:invalid-fixture?secret=test-private")
    error.details = {"provider_token": "test-private"}
    harness.app.handler._report_unexpected_error = lambda projected, request_id: events.append(
        projected
    )
    response = harness.app.handler.error_response(error, "req-fixture")
    assert response.status == 500
    assert len(events) == 1 and events[0] is not error
    assert "test-private" not in str(events[0])
    assert events[0].__cause__ is None and events[0].__traceback__ is None
    assert not hasattr(events[0], "details")
    assert "test-private" in str(error)


@pytest.mark.parametrize("asset", [None, "UNKNOWN_NETWORK"])
def test_refund_missing_saved_asset_fails_before_provider_mutation(harness, asset):
    from openreceive.server.errors import InternalHostError

    calls = []
    harness.provider.request_refund = lambda *_: calls.append("refund")
    order = {
        "provider": harness.provider.name,
        "provider_order_id": "synthetic-order",
        "provider_token": "test-private",
        "pay_in_asset": asset,
    }
    with pytest.raises(InternalHostError, match="asset"):
        harness.service.refund_swap(
            reference=REFERENCE,
            payment_hash="1" * 64,
            swap_data={"version": 1, "provider_order": order},
            refund_address="fixture-any-nonempty-address",
        )
    assert not calls


# A host on the mounted routes writes no invoice code at all, so the display
# string it returns beside the price is the only copy it can put in front of a
# payer. Without the fallback every such host mints BOLT11s with an empty
# description and the payer's wallet shows a blank line next to the amount.
DESCRIBED = "2 kg Ataulfo mangoes"


def _record_mints(harness: Harness) -> list[dict[str, Any]]:
    """Capture what actually reaches the wallet's make_invoice."""
    minted: list[dict[str, Any]] = []
    mint = harness.wallet.make_invoice

    def record(params: dict[str, Any]) -> dict[str, Any]:
        minted.append(params)
        return mint(params)

    harness.wallet.make_invoice = record  # type: ignore[method-assign]
    return minted


def _describing_host(harness: Harness, description: str | None = DESCRIBED) -> None:
    harness.host.amount_for = lambda reference: {
        "currency": "USD",
        "value": "1.00",
        **({} if description is None else {"description": description}),
    }


def test_host_description_is_the_invoice_memo_when_the_body_writes_none(
    harness: Harness,
) -> None:
    minted = _record_mints(harness)
    _describing_host(harness)

    status, body, _ = harness.call("POST", "/checkouts", {"reference": "order-described"})
    assert status == 201, body
    assert minted[-1]["description"] == DESCRIBED
    # Still echoed on the response: the fallback adds a use, it does not move it.
    assert body["description"] == DESCRIBED

    # A blank memo is the same as none: whitespace must not silently blank the
    # description the checkout itself is showing.
    status, body, _ = harness.call(
        "POST", "/checkouts", {"reference": "order-blank", "memo": "   "}
    )
    assert status == 201, body
    assert minted[-1]["description"] == DESCRIBED


def test_an_explicit_body_memo_beats_the_host_description(harness: Harness) -> None:
    minted = _record_mints(harness)
    _describing_host(harness)

    status, body, _ = harness.call(
        "POST", "/checkouts", {"reference": "order-own", "memo": "Table 4"}
    )
    assert status == 201, body
    assert minted[-1]["description"] == "Table 4"


@pytest.mark.parametrize("memo", [123, True, ["x" * 600], {"text": "Table 4"}])
def test_a_body_memo_that_is_not_text_is_not_sent_to_the_wallet(
    harness: Harness, memo: object
) -> None:
    # The memo is payer input. One that is not text went to the wallet as the
    # invoice description as it was, whatever its size; it counts as none, as
    # in the JS handler.
    minted = _record_mints(harness)
    _describing_host(harness)

    status, body, _ = harness.call("POST", "/checkouts", {"reference": "order-odd", "memo": memo})
    assert status == 201, body
    assert minted[-1]["description"] == DESCRIBED


def test_a_host_without_a_description_mints_an_invoice_without_one(harness: Harness) -> None:
    minted = _record_mints(harness)
    _describing_host(harness, None)

    status, body, _ = harness.call("POST", "/checkouts", {"reference": "order-bare"})
    assert status == 201, body
    assert "description" not in minted[-1]


EARLIER_UNCONFIRMED = (
    "Could not confirm this order's earlier payment attempt. Please try again in a moment."
)


def _wallet_history_fails(harness: Harness) -> None:
    def fail(params: dict[str, Any] | None = None) -> dict[str, Any]:
        raise RuntimeError("relay down")

    harness.wallet.list_transactions = fail  # type: ignore[method-assign]


def test_re_serving_an_attempt_runs_no_check_before_mint(harness: Harness) -> None:
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201, body
    payment_hash = body["checkout"]["payment_hash"]
    # Only a mint checks the earlier attempts: with the wallet history down, a
    # re-serve still answers (the gated scan never fails a request).
    _wallet_history_fails(harness)
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201 and body["checkout"]["payment_hash"] == payment_hash


def test_a_create_that_cannot_check_an_earlier_attempt_refuses_as_retryable(
    harness: Harness, caplog: pytest.LogCaptureFixture
) -> None:
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201, body
    payment_hash = body["checkout"]["payment_hash"]
    # Too close to expiry to re-serve: the next create would mint a replacement.
    harness.now = body["checkout"]["expires_at"] - 30
    _wallet_history_fails(harness)
    with caplog.at_level("WARNING", logger="openreceive"):
        status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 503, body
    assert body["code"] == "INTERNAL" and body["retryable"] is True
    assert body["message"] == EARLIER_UNCONFIRMED
    assert "earlier attempts before a new one" in caplog.text
    # Nothing minted, nothing committed.
    assert len(harness.wallet.list_invoices()) == 1
    rows = harness.repository.list_for_reference(REFERENCE)
    assert [row.payment_hash for row in rows] == [payment_hash]


def test_a_create_whose_earlier_check_runs_out_of_time_refuses_as_retryable(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    from openreceive.server import app as app_module

    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201, body
    harness.now = body["checkout"]["expires_at"] - 30
    # Other payments only, and no time left: the walk ends before it reaches
    # the earlier attempt, which is not proof that it is unpaid.
    others = {
        "transactions": [
            {
                "type": "incoming",
                "payment_hash": f"{index:02x}" * 32,
                "amount_msats": 1000,
                "created_at": harness.now - 60,
                "transaction_state": "settled",
                "settled_at": harness.now - 50,
            }
            for index in range(0x10, 0x24)
        ]
    }
    harness.wallet.list_transactions = lambda params=None: others  # type: ignore[method-assign]
    monkeypatch.setattr(app_module, "RECONCILE_SCAN_TIMEOUT_SECONDS", 0)
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 503 and body["message"] == EARLIER_UNCONFIRMED, body
    assert len(harness.wallet.list_invoices()) == 1


def test_a_swap_poll_on_an_order_paid_by_lightning_answers_the_paid_attempt(
    harness: Harness,
) -> None:
    status, body, _ = harness.call(
        "POST", "/swaps", {"reference": REFERENCE, "pay_in_asset": "USDT_TRON"}
    )
    assert status == 201, body
    swap_hash = body["swap"]["payment_hash"]
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201, body
    lightning = body["checkout"]
    harness.wallet.settle_invoice(lightning["payment_hash"], settled_at=harness.now + 1)
    harness.now += 12
    status, body, _ = harness.call(
        "POST", "/payments/check", {"reference": REFERENCE, "payment_hash": swap_hash}
    )
    assert status == 200 and body["status"] == "pending", body
    assert body["paid"] == {
        "payment_hash": lightning["payment_hash"],
        "rail": "lightning",
        "bolt11": lightning["bolt11"],
        "paid_at": harness.now - 11,
    }
    # prepare on the paid order answers the receipt, with no pending hash.
    status, body, _ = harness.call("POST", "/checkouts/prepare", {"reference": REFERENCE})
    assert status == 200 and body["paid"]["payment_hash"] == lightning["payment_hash"]
    assert "pending_payment_hash" not in body


def test_prepare_names_the_newest_pending_attempt(harness: Harness) -> None:
    status, body, _ = harness.call("POST", "/checkouts/prepare", {"reference": REFERENCE})
    assert status == 200 and "pending_payment_hash" not in body
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201, body
    first = body["checkout"]["payment_hash"]
    harness.now += 5
    status, body, _ = harness.call(
        "POST", "/swaps", {"reference": REFERENCE, "pay_in_asset": "USDT_TRON"}
    )
    assert status == 201, body
    newest = body["swap"]["payment_hash"]
    assert newest != first
    status, body, _ = harness.call("POST", "/checkouts/prepare", {"reference": REFERENCE})
    assert status == 200 and body["pending_payment_hash"] == newest


@pytest.mark.parametrize(
    ("headers", "raw", "status"),
    [
        ({"content-type": "application/json", "sec-fetch-site": "cross-site"}, b"{}", 403),
        ({"content-type": "text/plain"}, b'{"reference":"order-42"}', 415),
        ({"content-type": "application/json"}, b"{not json", 400),
        ({"content-type": "application/json"}, b"[]", 400),
        ({"content-type": "application/json"}, b'{"reference":"order-42","amount":1}', 400),
        ({"content-type": "application/json"}, b'{"reference":"order-42","x":1}', 400),
        ({"content-type": "application/json"}, b'{"memo":"no reference"}', 400),
        ({"content-type": "application/json"}, b"x" * (64 * 1024 + 1), 413),
    ],
    ids=[
        "cross_site",
        "content_type",
        "bad_json",
        "not_an_object",
        "payer_amount",
        "undeclared_field",
        "no_reference",
        "oversized",
    ],
)
@pytest.mark.parametrize(
    "route", ["/checkouts", "/payments/check", "/swaps/quote", "/swaps/status"]
)
def test_a_garbage_post_is_refused_before_any_database_read_or_scan(
    harness: Harness,
    monkeypatch: pytest.MonkeyPatch,
    route: str,
    headers: dict[str, str],
    raw: bytes,
    status: int,
) -> None:
    """The JS handler's order: the cheap request checks run before the
    opportunistic reconcile, so an anonymous garbage POST costs no database
    read, no gate claim and no wallet scan."""
    touched: list[str] = []

    def recording(name: str) -> Any:
        def touch(*_: Any, **__: Any) -> Any:
            touched.append(name)
            raise AssertionError("a refused request touched the ledger")

        return touch

    # The pass swallows its own failures, so the calls are counted.
    for name in ("list_reconcilable_attempts", "claim_reconcile_gate", "list_for_reference"):
        monkeypatch.setattr(harness.repository, name, recording(name))
    answer, body, _ = harness.app.handle(
        HttpRequest(
            method="POST",
            path=f"/openreceive{route}",
            headers=headers,
            body=raw,
            content_length=len(raw),
            framework_request={"user": "alice", "ip": "203.0.113.9"},
        )
    )
    assert answer == status, body
    assert body["request_id"].startswith("req_")
    assert touched == []


def test_a_paid_invoice_is_found_when_the_wallets_clock_runs_ahead(harness: Harness) -> None:
    # The Go engine's TestAPaidInvoiceIsFoundWhenTheWalletsClockRunsAhead. The
    # wallet's clock is three minutes ahead of this host's, so it lists the
    # invoice after the host's "now". The walk before a new invoice ended at the
    # host's time plus a minute, missed the payment, and a swap deposit address
    # was handed out for an order already paid.
    harness.wallet._clock = lambda: harness.now + 180
    status, body, _ = harness.call("POST", "/checkouts", {"reference": REFERENCE})
    assert status == 201, body
    first = body["checkout"]
    assert first["created_at"] == harness.now + 180
    harness.now += 20
    # A scheduled pass sees the invoice unpaid and closes the gate for 3 s.
    status, body, _ = harness.call(
        "POST", "/payments/check", {"reference": REFERENCE, "payment_hash": first["payment_hash"]}
    )
    assert status == 200 and body["status"] == "pending", body
    harness.wallet.settle_invoice(first["payment_hash"])
    harness.now += 1
    # The payer comes back before any scan and picks another way to pay.
    status, body, _ = harness.call(
        "POST", "/swaps", {"reference": REFERENCE, "pay_in_asset": "USDT_TRON"}
    )
    assert status == 409 and body["message"] == "This reference is already paid.", body
    assert [item.payment_hash for item in harness.paid] == [first["payment_hash"]]
    assert len(harness.wallet.list_invoices()) == 1
    assert harness.provider._create_calls == 0


def test_the_walk_before_a_new_invoice_ends_by_the_wallets_clock() -> None:
    # The Go engine's TestWalkEndsByTheWalletsClock: the walk ends where a
    # scheduled window does (the wallet's own expiry plus the grace), and has no
    # end when an attempt carries no wallet time. `from` is as it was.
    payment_hash = "aa" * 32
    created_at = 10_000  # by the wallet's clock, three minutes ahead of the host's
    paid_at = created_at + 20
    host_now = created_at - 180 + 30
    asked: list[dict[str, Any]] = []
    wallet = FakeWallet(clock=lambda: created_at)

    def lists_by_payment_time(request: dict[str, Any]) -> dict[str, Any]:
        # The wallet lists a payment at the time it was paid, as Alby Hub does.
        asked.append(dict(request))
        inside = (
            request.get("offset", 0) == 0
            and request["from"] <= paid_at
            and (request.get("until") is None or paid_at <= request["until"])
        )
        row = {
            "type": "incoming",
            "payment_hash": payment_hash,
            "amount_msats": 1000,
            "created_at": created_at,
            "settled_at": paid_at,
        }
        return {"transactions": [row] if inside else []}

    wallet.list_transactions = lists_by_payment_time  # type: ignore[method-assign,assignment]
    service = Service(wallet, price_provider=False, swap_providers=[], clock=lambda: host_now)
    timed = {
        "payment_hash": payment_hash,
        "created_at": created_at,
        "expires_at": created_at + 600,
        "created_at_source": "wallet",
    }
    checks = service.reconcile_payments({"attempts": [timed]})
    assert [check["status"] for check in checks] == ["settled"], checks
    assert (asked[0]["from"], asked[0]["until"]) == (
        created_at - 60,
        created_at + 600 + ATTEMPT_EXPIRY_GRACE_SECONDS,
    )
    # The latest expiry of several decides.
    asked.clear()
    later = {**timed, "payment_hash": "bb" * 32, "expires_at": created_at + 1800}
    service.reconcile_payments({"attempts": [timed, later]})
    assert asked[0]["until"] == created_at + 1800 + ATTEMPT_EXPIRY_GRACE_SECONDS
    # An invoice the host timed has no end the wallet gave: the walk has none.
    # Neither has one without an expiry, nor a walk with one such attempt in it.
    hosted = {**timed, "created_at": host_now - 30, "created_at_source": "host"}
    bare = {"payment_hash": payment_hash, "created_at": host_now - 30}
    for attempts in ([hosted], [bare], [timed, {**hosted, "payment_hash": "bb" * 32}]):
        asked.clear()
        checks = service.reconcile_payments({"attempts": attempts})
        assert checks[0]["status"] == "settled", checks
        assert all("until" not in request for request in asked), asked
        assert asked[0]["from"] == min(a["created_at"] for a in attempts) - 60
