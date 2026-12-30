"""The thin views: the mount, the host's CSRF middleware answered with the
shared error contract, the Django request reaching `authorize`, and one whole
mint → settle → fulfill round trip through the ORM repository."""

from __future__ import annotations

import json
from typing import Any

import pytest
from django.db import connection
from django.http import HttpRequest
from django.middleware.csrf import get_token
from django.test import Client, RequestFactory

from openreceive.server import OpenReceiveApp
from tests.django import host as test_host

pytestmark = pytest.mark.django_db(transaction=True)

PREFIX = "/openreceive"


def csrf_client() -> tuple[Client, str]:
    """A client that enforces CSRF, holding a token the way a rendered page
    would: `<meta name="csrf-token" content="{{ csrf_token }}">` plus the
    `csrftoken` cookie the middleware set."""
    client = Client(enforce_csrf_checks=True)
    token = get_token(RequestFactory().get("/"))
    client.cookies["csrftoken"] = token
    return client, token


def post(
    client: Client,
    route: str,
    body: dict[str, Any] | None,
    *,
    token: str | None = None,
    **headers: str,
) -> tuple[int, dict[str, Any]]:
    extra: dict[str, str] = {}
    if token is not None:
        extra["HTTP_X_CSRFTOKEN"] = token
    for name, value in headers.items():
        extra["HTTP_" + name.upper().replace("-", "_")] = value
    response = client.post(
        f"{PREFIX}{route}",
        data=json.dumps(body or {}),
        content_type="application/json",
        **extra,
    )
    return response.status_code, json.loads(response.content)


def test_rates_mount_and_wrong_method(app: OpenReceiveApp) -> None:
    client = Client()
    response = client.get(f"{PREFIX}/rates?currencies=USD")
    assert response.status_code == 200
    assert response["Content-Type"] == "application/json; charset=utf-8"
    assert json.loads(response.content) == {"bitcoin": {"usd": "50000.00"}}
    assert response["x-request-id"].startswith("req_")
    # A known path with the wrong method is the engine's 405, not Django's.
    response = client.get(f"{PREFIX}/checkouts")
    assert response.status_code == 405
    assert json.loads(response.content)["code"] == "INVALID_REQUEST"


def test_csrf_is_the_hosts_middleware_answered_in_the_error_contract(app: OpenReceiveApp) -> None:
    client, token = csrf_client()
    status, body = post(client, "/checkouts/prepare", {"reference": test_host.REFERENCE})
    assert status == 403
    assert body["code"] == "FORBIDDEN" and body["message"] == "Invalid or missing CSRF token."
    status, body = post(
        client,
        "/checkouts/prepare",
        {"reference": test_host.REFERENCE},
        token=token,
        x_test_user="alice",
    )
    assert status == 200, body
    assert body["amount_msats"] == 2_000_000 and body["description"] == "one button"
    # The engine's own gates run unchanged behind the CSRF check.
    status, body = post(
        client,
        "/checkouts/prepare",
        {"reference": test_host.REFERENCE},
        token=token,
        x_test_user="alice",
        sec_fetch_site="cross-site",
    )
    assert status == 403 and body["code"] == "FORBIDDEN"


def test_authorize_receives_the_django_request(app: OpenReceiveApp, state: test_host.State) -> None:
    client = Client()
    session = client.session
    session["user"] = "alice"
    session.save()
    status, body = post(client, "/checkouts", {"reference": test_host.REFERENCE})
    assert status == 201, body
    assert state.authorize_requests and isinstance(state.authorize_requests[-1], HttpRequest)
    assert state.authorize_requests[-1].session.get("user") == "alice"
    # Another visitor: the session says nobody, the header says nobody → 403.
    status, body = post(Client(), "/checkouts", {"reference": test_host.REFERENCE})
    assert status == 403 and body["code"] == "FORBIDDEN"
    status, body = post(client, "/checkouts", {"reference": "nope"})
    assert status == 404 and body["message"] == "Unknown reference."


def test_mint_settle_fulfill_once_through_the_orm(
    app: OpenReceiveApp, state: test_host.State
) -> None:
    client = Client()
    status, body = post(
        client, "/checkouts", {"reference": test_host.REFERENCE}, x_test_user="alice"
    )
    assert status == 201, body
    payment_hash = body["checkout"]["payment_hash"]
    assert body["checkout"]["bolt11"] == "lnbcopenreceive000001"
    # A repeated create re-serves the committed attempt.
    status, again = post(
        client, "/checkouts", {"reference": test_host.REFERENCE}, x_test_user="alice"
    )
    assert status == 201 and again["checkout"]["payment_hash"] == payment_hash
    assert len(state.wallet.list_invoices()) == 1

    status, body = post(
        client,
        "/payments/check",
        {"reference": test_host.REFERENCE, "payment_hash": payment_hash},
        x_test_user="alice",
    )
    assert status == 200 and body["status"] == "pending"

    state.wallet.settle_invoice(payment_hash, settled_at=state.now + 5)
    state.now += 3  # past the 3 s gate floor
    status, body = post(
        client,
        "/payments/check",
        {"reference": test_host.REFERENCE, "payment_hash": payment_hash},
        x_test_user="alice",
    )
    assert status == 200 and body["status"] == "settled", body
    assert [item.reference for item in state.paid] == [test_host.REFERENCE]
    assert state.paid[0].connection is None and state.in_atomic_block == [True]
    assert [item.reference for item in state.after] == [test_host.REFERENCE]
    # Replays never fulfill twice; a new checkout under a paid reference is refused.
    state.now += 3
    app.reconcile()
    assert len(state.paid) == 1
    status, body = post(
        client, "/checkouts", {"reference": test_host.REFERENCE}, x_test_user="alice"
    )
    assert status == 409 and body["message"] == "This reference is already paid."


def test_atomic_requests_does_not_wrap_the_openreceive_views(app, state, monkeypatch):
    # A request-wide transaction would keep the attempt uncommitted while the
    # response is built and hold the gate's row lock across the wallet scan; on
    # MySQL/MariaDB every create minted an invoice and then failed. The views
    # opt out, on every database.
    monkeypatch.setitem(connection.settings_dict, "ATOMIC_REQUESTS", True)
    observations = []
    app.reconciler._after_paid = lambda payment: observations.append(
        (payment.reference, connection.in_atomic_block)
    )
    in_request_transaction = []
    authorize = app.handler._authorize

    def recording_authorize(context):
        in_request_transaction.append(connection.in_atomic_block)
        return authorize(context)

    app.handler._authorize = recording_authorize
    client = Client()
    status, body = post(
        client, "/checkouts", {"reference": test_host.REFERENCE}, x_test_user="alice"
    )
    assert status == 201, body
    assert in_request_transaction == [False]
    assert len(state.wallet.list_invoices()) == 1
    payment_hash = body["checkout"]["payment_hash"]
    state.wallet.settle_invoice(payment_hash, settled_at=state.now + 1)
    state.now += 3
    for _ in range(2):
        status, body = post(
            client,
            "/payments/check",
            {
                "reference": test_host.REFERENCE,
                "payment_hash": payment_hash,
            },
            x_test_user="alice",
        )
        assert status == 200 and body["status"] == "settled", body
    # on_paid still runs inside the settlement's own transaction, after_paid after it.
    assert state.in_atomic_block == [True]
    assert observations == [(test_host.REFERENCE, False)]
    assert in_request_transaction == [False, False, False]


def test_a_create_inside_a_transaction_on_mysql_is_refused_before_the_wallet_is_asked(
    app, state, monkeypatch, caplog
):
    # A view of the host's own that calls the engine inside transaction.atomic()
    # (or under ATOMIC_REQUESTS): on MySQL/MariaDB the attempt could not be
    # committed, so the wallet is not asked for an invoice first. The check
    # reads the connection only, so the other databases stand in for MySQL here.
    from django.db import transaction

    client = Client()
    with monkeypatch.context() as patch:
        if connection.vendor != "mysql":
            patch.setattr(connection, "vendor", "mysql", raising=False)
        with transaction.atomic():
            status, body = post(
                client, "/checkouts", {"reference": test_host.REFERENCE}, x_test_user="alice"
            )
    assert status == 500 and body["code"] == "INTERNAL", body
    assert state.wallet.list_invoices() == []
    assert "requires an outermost transaction" in caplog.text
    assert "@transaction.non_atomic_requests" in caplog.text
    # Outside the block the same call mints and commits.
    status, body = post(
        client, "/checkouts", {"reference": test_host.REFERENCE}, x_test_user="alice"
    )
    assert status == 201, body
    assert len(state.wallet.list_invoices()) == 1


def test_swap_data_never_reaches_the_wire(app: OpenReceiveApp, state: test_host.State) -> None:
    client = Client()
    status, body = post(
        client,
        "/swaps",
        {"reference": test_host.REFERENCE, "pay_in_asset": "USDT_TRON"},
        x_test_user="alice",
    )
    assert status == 201, body
    text = json.dumps(body)
    assert "provider_token" not in text and "swap_data" not in text
    assert body["swap"]["deposit_address"] == "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb"
    row = app.repository.find_by_payment_hash(body["swap"]["payment_hash"])  # type: ignore[attr-defined]
    assert row is not None and row.swap_data is not None and "swap_data" not in repr(row)


def test_oversized_body_is_refused_before_any_read(app: OpenReceiveApp) -> None:
    client = Client()
    response = client.post(
        f"{PREFIX}/checkouts",
        data=b"{}",
        content_type="application/json",
        HTTP_X_TEST_USER="alice",
        CONTENT_LENGTH=str(70_000),
    )
    assert response.status_code == 413


def test_a_refused_swap_is_the_payer_sentence_not_a_500(
    app: OpenReceiveApp, state: test_host.State
) -> None:
    from openreceive.swap.fixedfloat import FixedFloatApiError

    state.provider.force_create_error(
        FixedFloatApiError(path="create", kind="api", message="Order could not be created")
    )
    status, body = post(
        Client(),
        "/swaps",
        {"reference": test_host.REFERENCE, "pay_in_asset": "USDT_TRON"},
        x_test_user="alice",
    )
    assert status == 502, body
    assert body["code"] == "INTERNAL"
    assert body["message"] == "The swap provider refused this request."


def test_a_failed_wallet_call_answers_the_fixed_sentence_and_logs_the_wallets_words(
    app: OpenReceiveApp,
    state: test_host.State,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    from openreceive.nwc.errors import WalletError

    words = "connect: could not connect to wss://relay.internal.example:7447: [Errno 111] refused"

    def relay_refused(params: dict[str, Any]) -> dict[str, Any]:
        raise WalletError("WALLET_UNAVAILABLE", words)

    monkeypatch.setattr(state.wallet, "make_invoice", relay_refused)
    response = Client().post(
        f"{PREFIX}/checkouts",
        data=json.dumps({"reference": test_host.REFERENCE}),
        content_type="application/json",
        HTTP_X_TEST_USER="alice",
    )
    body = json.loads(response.content)
    assert response.status_code == 503
    assert body == {
        "code": "WALLET_UNAVAILABLE",
        "message": "NWC wallet service is unavailable.",
        "retryable": True,
        "request_id": response["x-request-id"],
    }
    assert b"relay.internal.example" not in response.content
    assert f"wallet call failed (WALLET_UNAVAILABLE): {words}" in caplog.text


def test_a_relay_down_at_first_use_answers_the_json_503_then_recovers(
    state: test_host.State, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from openreceive.django import conf

    conf.reset()  # the first request of a fresh process builds the stack

    def relay_refused() -> dict[str, Any]:
        raise ConnectionRefusedError("[Errno 111] Connection refused")

    monkeypatch.setattr(state.wallet, "preflight", relay_refused)
    client = Client()
    response = client.post(
        f"{PREFIX}/checkouts",
        data=json.dumps({"reference": test_host.REFERENCE}),
        content_type="application/json",
        HTTP_X_TEST_USER="alice",
    )
    assert response.status_code == 503
    assert response["Content-Type"] == "application/json; charset=utf-8"
    body = json.loads(response.content)
    assert body == {
        "code": "WALLET_UNAVAILABLE",
        "message": "The payment service is not available. Please try again shortly.",
        "retryable": True,
        "request_id": response["x-request-id"],
    }
    assert (
        "OpenReceive could not reach the wallet's relay at start-up "
        "(ConnectionRefusedError: [Errno 111] Connection refused). "
        "The first checkout after 1 s tries again."
    ) in caplog.text
    assert "Use a receive-only NWC connection" not in caplog.text
    # The relay answers again. The stack started, so the next request waits out
    # the 1 s before it checks the wallet again, then is served.
    monkeypatch.undo()
    status, body = post(
        client, "/checkouts", {"reference": test_host.REFERENCE}, x_test_user="alice"
    )
    assert status == 503 and body["code"] == "WALLET_UNAVAILABLE", body
    state.monotonic += 1
    status, body = post(
        client, "/checkouts", {"reference": test_host.REFERENCE}, x_test_user="alice"
    )
    assert status == 201, body


def test_a_missing_nwc_uri_at_first_use_answers_the_json_503(
    state: test_host.State, monkeypatch: pytest.MonkeyPatch
) -> None:
    from django.test import override_settings

    from openreceive.django import conf

    conf.reset()
    monkeypatch.delenv("NWC_URI", raising=False)
    with override_settings(OPENRECEIVE={"HOST": "tests.django.host.Host"}):
        response = Client().get(f"{PREFIX}/rates")
    assert response.status_code == 503
    assert json.loads(response.content)["code"] == "WALLET_UNAVAILABLE"
    conf.reset()
