"""The production receive client over the in-repo transport, against the fake
relay from tests/nwc: request building, reply normalization, wallet errors
and TransportError mapping — the seam the live smoke exercises for real."""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any

import pytest

from openreceive.nwc.errors import WalletError
from openreceive.nwc.receive_client import NwcReceiveClient
from openreceive.nwc.transport import NwcTransport
from openreceive.server.service import Service
from tests.nwc.fake_relay import CLIENT_SECRET, WALLET_SECRET, FakeRelay, FakeWallet
from tests.server.test_app import REFERENCE, Harness

HASH = "ab" * 32


def wallet_handler(method: str, params: dict[str, Any]) -> dict[str, Any]:
    if method == "make_invoice":
        return {
            "result_type": method,
            "result": {
                "invoice": "lnbcfake",
                "payment_hash": HASH,
                "amount": params["amount"],
                "created_at": 1000,
                "expires_at": 1000 + params.get("expiry", 600),
            },
        }
    if method == "list_transactions":
        return {
            "result_type": method,
            "result": {
                "transactions": [
                    {
                        "type": "incoming",
                        "payment_hash": HASH,
                        "amount": 1000,
                        "state": "settled",
                        "settled_at": 1200,
                    }
                ]
            },
        }
    return {"result_type": method, "error": {"code": "NOT_IMPLEMENTED", "message": "nope"}}


def client_for(relay: FakeRelay, wallet: FakeWallet) -> NwcReceiveClient:
    # The URI form never appears in tests (scan:secrets); build the transport
    # from the parts and hand it to the client, as a host with a custom relay
    # session would.
    transport = NwcTransport(wallet.keys.pubkey, [relay.url], CLIENT_SECRET, deadline_seconds=5)
    client = NwcReceiveClient.__new__(NwcReceiveClient)
    client._transport = transport
    client._deadline_seconds = 5
    client.redacted_connection_uri = "[test]"
    return client


@pytest.mark.parametrize("preflight", [False, True])
def test_history_deadline_cancels_socket_and_does_not_start_an_expired_request(preflight) -> None:
    wallet = FakeWallet(WALLET_SECRET, handler=wallet_handler)
    with FakeRelay(wallet) as relay:
        client = client_for(relay, wallet)
        if preflight:
            client.preflight()
            # The wallet check asks the wallet itself; start the count after it.
            assert wallet.requests == [("get_info", {})]
            wallet.requests.clear()
        relay.silent = True
        started = time.monotonic()
        with pytest.raises(WalletError) as raised:
            client.list_transactions({"limit": 20, "_deadline": started + 0.05})
        assert raised.value.code == "TIMEOUT"
        assert time.monotonic() - started < 0.5
        with pytest.raises(WalletError):
            client.list_transactions({"limit": 20, "_deadline": started})
        assert wallet.requests == []
        relay.silent = False
        rows = client.list_transactions({"limit": 20, "_deadline": time.monotonic() + 1})
        assert rows["transactions"][0]["payment_hash"] == HASH
        assert "_deadline" not in wallet.requests[-1][1]
        client.close()


def test_receive_client_normalizes_requests_replies_and_errors() -> None:
    wallet = FakeWallet(WALLET_SECRET, handler=wallet_handler)
    with FakeRelay(wallet) as relay:
        client = client_for(relay, wallet)
        info = client.preflight()
        assert "make_invoice" in info["methods"]
        minted = client.make_invoice({"amount_msats": 1000, "expiry": 600, "description": "x"})
        assert minted == {
            "invoice": "lnbcfake",
            "payment_hash": HASH,
            "amount_msats": 1000,
            "created_at": 1000,
            "expires_at": 1600,
        }
        assert wallet.requests[-1] == (
            "make_invoice",
            {"amount": 1000, "expiry": 600, "description": "x"},
        )
        rows = client.list_transactions({"type": "incoming", "limit": 20, "offset": 0})[
            "transactions"
        ]
        assert rows[0]["transaction_state"] == "settled" and rows[0]["settled_at"] == 1200
        with pytest.raises(WalletError) as raised:
            client._request("pay_invoice", {})
        assert raised.value.code == "NOT_IMPLEMENTED"
        # The service's preflight accepts the receive-only info and mints through it.
        service = Service(client, price_provider=False, swap_providers=[], clock=lambda: 1000)
        checkout = service.create_checkout({"reference": "ord-1", "amount": {"sats": 1}})
        assert checkout["payment_hash"] == HASH and checkout["bolt11"] == "lnbcfake"
        assert (
            service.reconcile_payments({"attempts": [{"payment_hash": HASH, "created_at": 1000}]})[
                0
            ]["status"]
            == "settled"
        )
        client.close()


def test_a_wallet_check_refused_for_its_info_event_passes_once_the_wallet_is_corrected() -> None:
    # The transport keeps the info event for the calls after a check. A check
    # must not be answered from that copy: a refusal for what the event said
    # would last until the process restarts.
    from openreceive.server.errors import WalletFailureError

    now = {"monotonic": 100.0}
    # No get_info at this wallet (wallet_handler refuses it), so the event is the method list.
    wallet = FakeWallet(WALLET_SECRET, encryption=("nip99",), handler=wallet_handler)
    with FakeRelay(wallet, silent=True) as relay:
        transport = NwcTransport(
            wallet.keys.pubkey, [relay.url], CLIENT_SECRET, deadline_seconds=0.4
        )
        client = NwcReceiveClient.__new__(NwcReceiveClient)
        client._transport = transport
        client._deadline_seconds = 0.4
        client.redacted_connection_uri = "[test]"
        # The relay does not answer at start-up: the service starts and checks later.
        service = Service(
            client,
            price_provider=False,
            swap_providers=[],
            clock=lambda: 1000,
            monotonic=lambda: now["monotonic"],
            env={},
        )
        assert service.wallet_pending is not None
        relay.silent = False

        def check_again() -> str | None:
            now["monotonic"] += 120
            try:
                service.ensure_wallet()
            except WalletFailureError:
                pass
            return service.wallet_pending

        # 1. An encryption list this client does not speak.
        assert "no supported encryption" in str(check_again())
        wallet.encryption = ["nip44_v2", "nip04"]
        # 2. Corrected, but now the event lists a spend method.
        wallet.methods = ["make_invoice", "list_transactions", "pay_invoice"]
        assert "NOT receive-only" in str(check_again())
        # 3. Corrected, but a receive method is missing.
        wallet.methods = ["make_invoice"]
        assert "does not advertise make_invoice and list_transactions" in str(check_again())
        # 4. A wallet that can receive and cannot spend: the same client passes.
        wallet.methods = ["make_invoice", "list_transactions"]
        assert check_again() is None
        assert (
            service.create_checkout({"reference": "ord-1", "amount": {"sats": 1}})["payment_hash"]
            == HASH
        )
        # A check that passed is not repeated: the calls after it use the kept event.
        asked = relay.connections_opened
        client.make_invoice({"amount_msats": 1000})
        assert relay.connections_opened == asked + 1
        client.close()


def info_handler(result: dict[str, Any] | None, error: str | None = None) -> Any:
    """A wallet that answers get_info with `result`, or refuses it with `error`."""

    def handler(method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method != "get_info":
            return wallet_handler(method, params)
        if error is not None:
            return {"result_type": method, "error": {"code": error, "message": "refused"}}
        return {"result_type": method, "result": result}

    return handler


HUB_EVENT_METHODS = ("get_info", "make_invoice", "list_transactions", "pay_invoice", "pay_keysend")
RECEIVE_ONLY = ["get_info", "make_invoice", "lookup_invoice", "list_transactions"]


def test_receive_only_is_read_from_the_connections_own_get_info_not_the_hubs_event() -> None:
    # A hub that serves many apps publishes one info event for all of them, and
    # it lists pay_invoice. This connection may only receive, and get_info says
    # so. Reading the event alone, the engine refused this code on every Python
    # host; the Node, PHP, Ruby and .NET engines took it.
    wallet = FakeWallet(
        WALLET_SECRET,
        methods=HUB_EVENT_METHODS,
        handler=info_handler({"alias": "hub", "methods": RECEIVE_ONLY}),
    )
    with FakeRelay(wallet) as relay:
        client = client_for(relay, wallet)
        info = client.preflight()
        assert info["methods"] == RECEIVE_ONLY
        # The event still chooses the encryption and names the notifications.
        assert info["encryption"] == ["nip44_v2", "nip04"]
        assert info["notifications"] == ["payment_received"]
        assert wallet.requests == [("get_info", {})], "the request was made under the code's secret"
        Service(client, price_provider=False, swap_providers=[], clock=lambda: 1000)
        client.close()


def test_a_connection_whose_own_get_info_lists_a_spend_method_is_refused() -> None:
    wallet = FakeWallet(
        WALLET_SECRET,
        handler=info_handler({"methods": [*RECEIVE_ONLY, "pay_invoice"]}),
    )
    with FakeRelay(wallet) as relay:
        client = client_for(relay, wallet)
        assert "pay_invoice" in client.preflight()["methods"]
        with pytest.raises(Exception, match="pay_invoice"):
            Service(client, price_provider=False, swap_providers=[], clock=lambda: 1000)
        client.close()


@pytest.mark.parametrize(
    "answer", [None, "NotImplemented", {"alias": "no list"}, {"methods": "make_invoice"}]
)
def test_the_event_stands_in_only_when_the_wallet_has_no_get_info_or_no_list(answer) -> None:
    # A wallet's own spelling of the code ("NotImplemented") reads as the code,
    # as it does everywhere else an error code is read, and in the Go engine.
    if answer is None or isinstance(answer, str):
        handler = info_handler(None, error=answer or "NOT_IMPLEMENTED")
    else:
        handler = info_handler(answer)
    wallet = FakeWallet(WALLET_SECRET, methods=HUB_EVENT_METHODS, handler=handler)
    with FakeRelay(wallet) as relay:
        client = client_for(relay, wallet)
        assert client.preflight()["methods"] == list(HUB_EVENT_METHODS)
        client.close()


def test_a_wallet_that_refuses_this_connections_get_info_fails_the_check() -> None:
    # A code whose secret the wallet does not know: the event is public and
    # reads fine, and only a request under the secret shows the code is bad.
    wallet = FakeWallet(WALLET_SECRET, handler=info_handler(None, error="UNAUTHORIZED"))
    with FakeRelay(wallet) as relay:
        client = client_for(relay, wallet)
        with pytest.raises(WalletError) as raised:
            client.preflight()
        assert raised.value.code == "UNAUTHORIZED"
        client.close()


def test_a_reply_shape_reaches_the_normalizer_as_the_wallet_sent_it() -> None:
    # A bare list is a shape the normalizer reads; anything it does not know must
    # fail the scan. Neither may be flattened into an empty-looking scan, because
    # an empty scan at expiry + grace closes unpaid attempts.
    row = {"type": "incoming", "payment_hash": HASH, "amount": 1000, "settled_at": 1200}
    replies: dict[str, Any] = {"result": [row]}

    def handler(method: str, params: dict[str, Any]) -> dict[str, Any]:
        return {"result_type": method, **replies}

    wallet = FakeWallet(WALLET_SECRET, handler=handler)
    with FakeRelay(wallet) as relay:
        client = client_for(relay, wallet)
        rows = client.list_transactions({"type": "incoming"})["transactions"]
        assert [r["payment_hash"] for r in rows] == [HASH]
        replies.clear()
        replies["result"] = "unexpected"
        with pytest.raises(ValueError):
            client.list_transactions({"type": "incoming"})
        replies.clear()
        replies["error"] = "wallet on fire"
        with pytest.raises(WalletError):
            client.list_transactions({"type": "incoming"})
        client.close()


def test_transport_errors_become_canonical_wallet_errors() -> None:
    wallet = FakeWallet(WALLET_SECRET, handler=wallet_handler)
    with FakeRelay(wallet, silent=True) as relay:
        client = client_for(relay, wallet)
        client._transport = NwcTransport(
            wallet.keys.pubkey, [relay.url], CLIENT_SECRET, deadline_seconds=0.5, encryption="nip04"
        )
        with pytest.raises(WalletError) as raised:
            client.list_transactions({"type": "incoming"})
        assert raised.value.code == "TIMEOUT"


def test_notifications_reach_the_handler_until_stopped() -> None:
    wallet = FakeWallet(WALLET_SECRET, handler=wallet_handler)
    with FakeRelay(wallet) as relay:
        client = client_for(relay, wallet)
        received: list[dict[str, Any]] = []
        stop = threading.Event()
        thread = threading.Thread(
            target=client.subscribe_notifications, args=(received.append,), kwargs={"stop": stop}
        )
        thread.start()
        try:
            for _ in range(200):
                if relay.subscription_count(kind=23197):
                    break
                threading.Event().wait(0.01)
            relay.push_notification(
                "payment_received",
                {"payment_hash": HASH, "state": "settled", "settled_at": 5},
                client.transport.pubkey,
            )
            for _ in range(200):
                if received:
                    break
                threading.Event().wait(0.01)
        finally:
            stop.set()
            thread.join(timeout=5)
        assert received and received[0]["notification_type"] == "payment_received"
        assert received[0]["notification"]["payment_hash"] == HASH
        client.close()


def test_a_reconcile_pass_walks_on_one_connection_and_a_mint_opens_its_own() -> None:
    wallet = FakeWallet(WALLET_SECRET, handler=wallet_handler)
    with FakeRelay(wallet) as relay:
        client = client_for(relay, wallet)
        client.transport.info()
        service = Service(client, price_provider=False, swap_providers=[], clock=lambda: 1000)
        before = relay.connections_opened
        # The wallet does not list this hash, so the pass walks settled, then unpaid.
        service.reconcile_payments({"attempts": [{"payment_hash": "cd" * 32, "created_at": 1000}]})
        walks = [method for method, _ in wallet.requests if method == "list_transactions"]
        assert len(walks) >= 2
        assert relay.connections_opened == before + 1
        client.make_invoice({"amount_msats": 1000})
        assert relay.connections_opened == before + 2


def test_the_pass_a_route_runs_uses_one_connection(tmp_path: Path) -> None:
    harness = Harness(tmp_path, swaps=False)

    def handler(method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method == "make_invoice":
            return {
                "result_type": method,
                "result": {
                    "invoice": "lnbcfake",
                    "payment_hash": HASH,
                    "amount": params["amount"],
                    "created_at": harness.now,
                    "expires_at": harness.now + 600,
                },
            }
        # Never lists the invoice, so the pass walks the default view, then the unpaid one.
        return {"result_type": method, "result": {"transactions": []}}

    wallet = FakeWallet(WALLET_SECRET, handler=handler)
    with FakeRelay(wallet) as relay:
        client = client_for(relay, wallet)
        client.transport.info()
        harness.service._nwc = client
        assert harness.call("POST", "/checkouts", {"reference": REFERENCE})[0] == 201
        harness.now += 30
        before = relay.connections_opened
        wallet.requests.clear()
        assert harness.app.maybe_reconcile()["reason"] != "gate_busy"
        walks = [method for method, _ in wallet.requests if method == "list_transactions"]
        assert len(walks) >= 2
        assert relay.connections_opened == before + 1


@pytest.mark.parametrize(
    "reply", [{}, {"result": None, "error": None}], ids=["no result", "a null result"]
)
def test_a_history_reply_with_neither_a_result_nor_an_error_fails_the_scan(
    reply: dict[str, Any],
) -> None:
    # A reply that is no result is not an empty history: read as "the wallet has
    # nothing", it would let a scan past expiry and grace close unpaid attempts
    # the wallet never said anything about. The Node client's history request
    # refuses it too. An empty object IS a result, and still reads as no rows.
    from openreceive.server.errors import WalletFailureError

    replies = dict(reply)

    def handler(method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method == "list_transactions":
            return {"result_type": method, **replies}
        return wallet_handler(method, params)

    wallet = FakeWallet(WALLET_SECRET, handler=handler)
    with FakeRelay(wallet) as relay:
        client = client_for(relay, wallet)
        with pytest.raises(WalletError, match="no result") as raised:
            client.list_transactions({"type": "incoming", "limit": 20})
        assert raised.value.code == "OTHER"
        # The walk before a new invoice fails with it, and reports nothing absent.
        service = Service(client, price_provider=False, swap_providers=[], clock=lambda: 1000)
        with pytest.raises(WalletFailureError):
            service.reconcile_payments({"attempts": [{"payment_hash": HASH, "created_at": 1000}]})
        replies.clear()
        replies["result"] = {}
        assert client.list_transactions({"type": "incoming", "limit": 20}) == {"transactions": []}
        replies["result"] = {"transactions": []}
        assert client.list_transactions({"type": "incoming", "limit": 20}) == {"transactions": []}
        client.close()
