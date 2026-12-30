"""NwcTransport against the in-process fake relay and wallet."""

from __future__ import annotations

import contextlib
import socket
import threading
import time
from collections.abc import Iterator
from typing import Any

import pytest
from fake_relay import CLIENT_SECRET, STRANGER_SECRET, WALLET_SECRET, FakeRelay, FakeWallet
from websockets.sync.server import serve

from openreceive.nwc.transport import NwcTransport, TransportError
from openreceive.nwc.transport.nip01 import KeyPair, sign_event, tag_value, verify_event


def _transport(relay: FakeRelay, **kwargs: Any) -> NwcTransport:
    assert relay.wallet is not None
    return NwcTransport(
        relay.wallet.keys.pubkey, [relay.url], CLIENT_SECRET, deadline_seconds=5.0, **kwargs
    )


def _closed_port_url() -> str:
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    return f"ws://127.0.0.1:{port}"


def _wait(predicate: Any, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "condition not met in time"
        time.sleep(0.01)


# -- info + encryption negotiation ----------------------------------------------


def test_info_summarizes_the_wallet_event_and_caches(relay: FakeRelay) -> None:
    transport = _transport(relay)
    info = transport.info()
    assert info["methods"] == ["get_info", "make_invoice", "list_transactions"]
    assert info["notifications"] == ["payment_received"]
    assert info["encryption"] == ["nip44_v2", "nip04"]
    assert info["raw_content"] == "get_info make_invoice list_transactions"
    assert transport.encryption() == "nip44_v2"
    assert transport.info() is info


def test_missing_encryption_tag_means_nip04() -> None:
    with FakeRelay(FakeWallet(WALLET_SECRET, encryption=None, notifications=())) as relay:
        transport = _transport(relay)
        assert transport.info()["encryption"] == []
        assert transport.info()["notifications"] == []
        assert transport.encryption() == "nip04"


def test_unknown_encryption_only_is_a_protocol_error() -> None:
    with FakeRelay(FakeWallet(WALLET_SECRET, encryption=("nip99",))) as relay:
        with pytest.raises(TransportError) as excinfo:
            _transport(relay).encryption()
        assert excinfo.value.kind == "protocol"


def test_info_missing_is_a_protocol_error() -> None:
    with FakeRelay(FakeWallet(WALLET_SECRET)) as relay:
        transport = NwcTransport(KeyPair(STRANGER_SECRET).pubkey, [relay.url], CLIENT_SECRET)
        with pytest.raises(TransportError) as excinfo:
            transport.info()
        assert excinfo.value.kind == "protocol"


# -- request/response -----------------------------------------------------------


def test_request_round_trip_nip44(relay: FakeRelay, wallet: FakeWallet) -> None:
    reply = _transport(relay).request("make_invoice", {"amount": 21000, "description": "x"})
    assert reply == {
        "result_type": "make_invoice",
        "result": {"echo": {"amount": 21000, "description": "x"}},
    }
    assert wallet.requests == [("make_invoice", {"amount": 21000, "description": "x"})]


def test_request_round_trip_nip04() -> None:
    wallet = FakeWallet(WALLET_SECRET, encryption=("nip04",))
    with FakeRelay(wallet) as relay:
        transport = _transport(relay)
        assert transport.encryption() == "nip04"
        reply = transport.request("list_transactions", {"limit": 20})
        assert reply == {"result_type": "list_transactions", "result": {"echo": {"limit": 20}}}


def test_encryption_override_skips_info(relay: FakeRelay, wallet: FakeWallet) -> None:
    transport = _transport(relay, encryption="nip04")
    assert transport.request("get_info", {}) == {"result_type": "get_info", "result": {"echo": {}}}
    assert transport._info is None


def test_error_reply_passes_through_verbatim() -> None:
    def refuse(method: str, params: dict[str, Any]) -> dict[str, Any]:
        return {"result_type": method, "error": {"code": "RESTRICTED", "message": "no"}}

    with FakeRelay(FakeWallet(WALLET_SECRET, handler=refuse)) as relay:
        reply = _transport(relay).request("make_invoice", {"amount": 1})
        assert reply == {
            "result_type": "make_invoice",
            "error": {"code": "RESTRICTED", "message": "no"},
        }


def test_the_scripted_wallet_refuses_params_that_are_not_an_object(
    relay: FakeRelay, wallet: FakeWallet
) -> None:
    # The PHP engine sent "params":[] from 0.6.8 through 0.6.10 and no test wallet refused
    # it. This one does, and the refusal (labelled "error", not the method) comes back at once.
    transport = _transport(relay, encryption="nip44_v2")
    for bad in ([], [1], "x", 5):
        started = time.monotonic()
        reply = transport.request("get_info", bad, deadline_seconds=5.0)  # type: ignore[arg-type]
        assert reply == {
            "result_type": "error",
            "error": {"code": "INVALID_REQUEST", "message": "Invalid request format"},
            "result": None,
        }
        assert time.monotonic() - started < 2.0
    assert wallet.requests == []
    assert transport.request("get_info", {})["result_type"] == "get_info"
    assert wallet.requests == [("get_info", {})]


def test_silent_relay_raises_deadline_in_time() -> None:
    with FakeRelay(FakeWallet(WALLET_SECRET), silent=True) as relay:
        transport = _transport(relay, encryption="nip44_v2")
        started = time.monotonic()
        with pytest.raises(TransportError) as excinfo:
            transport.request("get_info", {}, deadline_seconds=0.8)
        elapsed = time.monotonic() - started
        assert excinfo.value.kind == "deadline"
        assert 0.7 <= elapsed < 0.8 + 0.6


def test_relays_are_tried_in_order(relay: FakeRelay, wallet: FakeWallet) -> None:
    transport = NwcTransport(
        wallet.keys.pubkey, [_closed_port_url(), relay.url], CLIENT_SECRET, deadline_seconds=5.0
    )
    assert transport.request("get_info", {})["result_type"] == "get_info"


def test_all_relays_down_raises_connect(wallet: FakeWallet) -> None:
    transport = NwcTransport(
        wallet.keys.pubkey,
        [_closed_port_url(), _closed_port_url()],
        CLIENT_SECRET,
        deadline_seconds=2.0,
        encryption="nip44_v2",
    )
    with pytest.raises(TransportError) as excinfo:
        transport.request("get_info", {})
    assert excinfo.value.kind == "connect"


def _listening_but_mute_url() -> tuple[socket.socket, str]:
    """A port that takes the TCP connection and never speaks: the kernel completes
    the handshake for a listening socket nobody accepts from."""
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    return listener, f"ws://127.0.0.1:{listener.getsockname()[1]}"


def test_a_relay_that_never_answers_leaves_time_for_the_next(
    relay: FakeRelay, wallet: FakeWallet
) -> None:
    # The first relay opens the websocket and then says nothing. It used to take
    # the whole call, and the second relay in the code was never asked.
    with FakeRelay(FakeWallet(WALLET_SECRET), silent=True) as deaf:
        transport = NwcTransport(
            wallet.keys.pubkey, [deaf.url, relay.url], CLIENT_SECRET, deadline_seconds=3.0
        )
        started = time.monotonic()
        assert transport.request("get_info", {})["result_type"] == "get_info"
        assert time.monotonic() - started < 3.0
        assert wallet.requests == [("get_info", {})]
        # The relay that answered is asked first from then on.
        asked_deaf = deaf.connections_opened
        started = time.monotonic()
        assert transport.request("make_invoice", {"amount": 1000})["result_type"] == "make_invoice"
        assert time.monotonic() - started < 1.0
        assert deaf.connections_opened == asked_deaf


def test_a_relay_that_never_finishes_connecting_leaves_time_for_the_next(
    relay: FakeRelay, wallet: FakeWallet
) -> None:
    listener, mute_url = _listening_but_mute_url()
    try:
        transport = NwcTransport(
            wallet.keys.pubkey,
            [mute_url, relay.url],
            CLIENT_SECRET,
            deadline_seconds=3.0,
            encryption="nip44_v2",
        )
        started = time.monotonic()
        assert transport.request("get_info", {})["result_type"] == "get_info"
        assert 1.4 <= time.monotonic() - started < 3.0  # half the budget, then the answer
    finally:
        listener.close()


def test_every_relay_silent_still_raises_deadline_within_the_budget() -> None:
    with (
        FakeRelay(FakeWallet(WALLET_SECRET), silent=True) as first,
        FakeRelay(FakeWallet(WALLET_SECRET), silent=True) as second,
    ):
        transport = NwcTransport(
            KeyPair(WALLET_SECRET).pubkey,
            [first.url, second.url],
            CLIENT_SECRET,
            encryption="nip44_v2",
        )
        started = time.monotonic()
        with pytest.raises(TransportError) as excinfo:
            transport.request("get_info", {}, deadline_seconds=1.0)
        elapsed = time.monotonic() - started
        assert excinfo.value.kind == "deadline"
        assert 0.9 <= elapsed < 1.0 + 0.6
        assert (first.connections_opened, second.connections_opened) == (1, 1)


@contextlib.contextmanager
def _relay_that_hangs_up() -> Iterator[str]:
    """A relay that takes the websocket and closes it at once."""
    server = serve(lambda connection: connection.close(), "127.0.0.1", 0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"ws://127.0.0.1:{server.socket.getsockname()[1]}"
    finally:
        server.shutdown()
        thread.join(timeout=5)


def test_a_relay_that_hangs_up_leaves_the_call_to_the_next(
    relay: FakeRelay, wallet: FakeWallet
) -> None:
    # The first relay takes the websocket and drops it. That ended the call,
    # and the second relay in the code was never asked.
    with _relay_that_hangs_up() as gone:
        transport = NwcTransport(
            wallet.keys.pubkey, [gone, relay.url], CLIENT_SECRET, deadline_seconds=3.0
        )
        assert transport.info()["methods"] == ["get_info", "make_invoice", "list_transactions"]
        assert transport.request("make_invoice", {"amount": 1000})["result_type"] == "make_invoice"
        assert wallet.requests == [("make_invoice", {"amount": 1000})]


def test_the_only_relay_hanging_up_still_raises_closed(wallet: FakeWallet) -> None:
    with _relay_that_hangs_up() as gone:
        transport = NwcTransport(
            wallet.keys.pubkey, [gone], CLIENT_SECRET, deadline_seconds=3.0, encryption="nip44_v2"
        )
        with pytest.raises(TransportError) as excinfo:
            transport.request("get_info", {})
        assert excinfo.value.kind == "closed"


def test_a_wallet_pubkey_written_in_capitals_is_the_same_wallet(
    relay: FakeRelay, wallet: FakeWallet
) -> None:
    # A code whose pubkey is in capitals passes the URI check: hex reads the
    # same in either case. Events carry it in lower case, so the filter, the
    # `p` tag and the author check must use that form, or no reply ever counts.
    capitals = wallet.keys.pubkey.upper()
    assert capitals != wallet.keys.pubkey
    transport = NwcTransport(capitals, [relay.url], CLIENT_SECRET, deadline_seconds=2.0)
    assert transport.wallet_pubkey == wallet.keys.pubkey
    assert transport.info()["methods"] == ["get_info", "make_invoice", "list_transactions"]
    assert transport.request("get_info", {})["result_type"] == "get_info"


# -- frames a relay cut short ---------------------------------------------------
#
# The relay is not trusted to send well-formed frames either. A frame that ends
# before the part the client reads says nothing, and is passed over like any
# other frame that is not the answer.


def _cut_short(frame: list[Any]) -> list[list[Any]]:
    """Frames that stop early, naming the subscription or event the client just sent."""
    if frame[0] == "REQ":
        return [["EVENT"], ["EVENT", frame[1]], ["EOSE"], ["CLOSED"], ["OK"], ["NOTICE"]]
    if frame[0] == "EVENT":
        return [["OK"], ["OK", frame[1]["id"]]]
    return []


def test_a_frame_the_relay_cut_short_is_passed_over(relay: FakeRelay, wallet: FakeWallet) -> None:
    relay.noise = _cut_short
    transport = _transport(relay)
    assert transport.info()["methods"] == ["get_info", "make_invoice", "list_transactions"]
    reply = transport.request("make_invoice", {"amount": 1000})
    assert reply == {"result_type": "make_invoice", "result": {"echo": {"amount": 1000}}}


def test_a_notification_frame_cut_short_does_not_end_the_stream(relay: FakeRelay) -> None:
    relay.noise = _cut_short
    transport = _transport(relay)
    subscriber = _Subscriber(transport).start(relay, 23197)
    try:
        relay.push_notification("payment_received", {"payment_hash": "ab" * 32}, transport.pubkey)
        _wait(lambda: len(subscriber.received) == 1)
    finally:
        subscriber.stop.set()
        subscriber.thread.join(timeout=5)
    assert subscriber.error is None


# -- forged replies -------------------------------------------------------------
#
# The relay is not trusted (AGENTS.md, "Trust model"): a reply counts only when
# its id matches its content, the wallet's key signed that id, and its signed `e`
# tag names this request. Each forgery below carries content the client could
# decrypt, so a missing check would hand its payload to the caller.

FORGED_RESULT = {"result_type": "make_invoice", "result": {"invoice": "lnbc-forged"}}


def _reply_event(wallet: FakeWallet, request: dict[str, Any], payload: dict[str, Any]) -> dict:
    """A kind 23195 reply to ``request``, properly signed by the wallet."""
    client_pubkey = str(request["pubkey"])
    tags = [["p", client_pubkey], ["e", str(request["id"])], ["encryption", "nip44_v2"]]
    return sign_event(wallet.keys, 23195, tags, wallet.encrypt(payload, client_pubkey, "nip44_v2"))


def _signed_by_another_key(wallet: FakeWallet, request: dict[str, Any]) -> dict[str, Any]:
    """The wallet's pubkey as author and a correct id, signed by a stranger."""
    event = _reply_event(wallet, request, FORGED_RESULT)
    event["sig"] = KeyPair(STRANGER_SECRET).sign(bytes.fromhex(event["id"])).hex()
    return event


def _id_not_matching_content(wallet: FakeWallet, request: dict[str, Any]) -> dict[str, Any]:
    """A reply the wallet did sign, with the content swapped afterwards."""
    event = _reply_event(wallet, request, {"result_type": "make_invoice", "result": {}})
    event["content"] = wallet.encrypt(FORGED_RESULT, str(request["pubkey"]), "nip44_v2")
    return event


def _replayed_from_another_request(wallet: FakeWallet, request: dict[str, Any]) -> dict[str, Any]:
    """A genuine wallet reply, id and signature intact, to an earlier request."""
    client = KeyPair(CLIENT_SECRET)
    earlier = sign_event(
        client,
        23194,
        [["p", wallet.keys.pubkey], ["encryption", "nip44_v2"]],
        wallet.encrypt({"method": "make_invoice", "params": {}}, client.pubkey, "nip44_v2"),
        created_at=1_700_000_000,
    )
    event = _reply_event(wallet, earlier, FORGED_RESULT)
    assert verify_event(event) and event["pubkey"] == wallet.keys.pubkey
    assert tag_value(event, "e") != request["id"]
    return event


FORGERIES = [_signed_by_another_key, _id_not_matching_content, _replayed_from_another_request]


@pytest.mark.parametrize("forgery", FORGERIES, ids=lambda forgery: forgery.__name__.strip("_"))
def test_a_forged_reply_is_passed_over_for_the_wallets_own(
    relay: FakeRelay, wallet: FakeWallet, forgery: Any
) -> None:
    sent: list[dict[str, Any]] = []

    def forge(request: dict[str, Any]) -> list[dict[str, Any]]:
        sent.append(forgery(wallet, request))
        return sent[-1:]

    relay.forge = forge
    reply = _transport(relay, encryption="nip44_v2").request("make_invoice", {"amount": 1000})
    assert len(sent) == 1, "the relay delivered the forgery ahead of the wallet's reply"
    assert reply == {"result_type": "make_invoice", "result": {"echo": {"amount": 1000}}}


@pytest.mark.parametrize("forgery", FORGERIES, ids=lambda forgery: forgery.__name__.strip("_"))
def test_a_forged_reply_alone_never_answers_the_call(wallet: FakeWallet, forgery: Any) -> None:
    # No wallet behind this relay: the forgery is the only reply there will be.
    sent: list[dict[str, Any]] = []

    def forge(request: dict[str, Any]) -> list[dict[str, Any]]:
        sent.append(forgery(wallet, request))
        return sent[-1:]

    with FakeRelay(None) as hostile:
        hostile.forge = forge
        transport = NwcTransport(
            wallet.keys.pubkey, [hostile.url], CLIENT_SECRET, encryption="nip44_v2"
        )
        with pytest.raises(TransportError) as excinfo:
            transport.request("make_invoice", {"amount": 1000}, deadline_seconds=0.6)
        assert excinfo.value.kind == "deadline"
    assert len(sent) == 1


def test_the_forgeries_would_decrypt_if_they_were_believed(wallet: FakeWallet) -> None:
    # What makes the tests above mean something: each forgery fails for the one
    # reason it is named after, and its content is readable by the client.
    transport = NwcTransport(
        wallet.keys.pubkey, ["ws://127.0.0.1:1"], CLIENT_SECRET, encryption="nip44_v2"
    )
    request = sign_event(KeyPair(CLIENT_SECRET), 23194, [["p", wallet.keys.pubkey]], "x")
    for forgery in FORGERIES:
        event = forgery(wallet, request)
        assert event["pubkey"] == wallet.keys.pubkey and event["kind"] == 23195
        assert transport._decrypt_json(event, "nip44_v2") == FORGED_RESULT
    assert not verify_event(_signed_by_another_key(wallet, request))
    assert not verify_event(_id_not_matching_content(wallet, request))
    assert tag_value(_signed_by_another_key(wallet, request), "e") == request["id"]
    assert tag_value(_id_not_matching_content(wallet, request), "e") == request["id"]


# -- notifications ------------------------------------------------------------------


class _Subscriber:
    def __init__(self, transport: NwcTransport) -> None:
        self.transport = transport
        self.stop = threading.Event()
        self.received: list[dict[str, Any]] = []
        self.error: TransportError | None = None
        self.thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        try:
            self.transport.subscribe_notifications(self._handle, stop=self.stop)
        except TransportError as exc:
            self.error = exc

    def _handle(self, notification: dict[str, Any]) -> None:
        self.received.append(notification)
        if notification["notification"].get("explode"):
            raise RuntimeError("handler bug")

    def start(self, relay: FakeRelay, kind: int) -> _Subscriber:
        self.thread.start()
        _wait(lambda: relay.subscription_count(kind) == 1)
        return self


def test_notifications_decrypt_and_reject_other_authors(relay: FakeRelay) -> None:
    transport = _transport(relay)
    subscriber = _Subscriber(transport).start(relay, 23197)
    try:
        relay.push_notification(
            "payment_received",
            {"payment_hash": "ab" * 32},
            transport.pubkey,
            signer=KeyPair(STRANGER_SECRET),
        )
        relay.push_notification(
            "payment_received", {"payment_hash": "cd" * 32, "explode": True}, transport.pubkey
        )
        relay.push_notification("payment_received", {"payment_hash": "ef" * 32}, transport.pubkey)
        _wait(lambda: len(subscriber.received) == 2)
        assert [n["notification"]["payment_hash"] for n in subscriber.received] == [
            "cd" * 32,
            "ef" * 32,
        ]
        assert all(n["notification_type"] == "payment_received" for n in subscriber.received)
    finally:
        subscriber.stop.set()
        subscriber.thread.join(timeout=5)
    assert not subscriber.thread.is_alive()
    assert subscriber.error is None


def test_nip04_wallet_gets_kind_23196() -> None:
    wallet = FakeWallet(WALLET_SECRET, encryption=("nip04",))
    with FakeRelay(wallet) as relay:
        transport = _transport(relay)
        subscriber = _Subscriber(transport).start(relay, 23196)
        try:
            relay.push_notification(
                "payment_received", {"payment_hash": "01" * 32}, transport.pubkey, mode="nip04"
            )
            _wait(lambda: len(subscriber.received) == 1)
        finally:
            subscriber.stop.set()
            subscriber.thread.join(timeout=5)


def test_stop_event_ends_subscription(relay: FakeRelay) -> None:
    subscriber = _Subscriber(_transport(relay)).start(relay, 23197)
    started = time.monotonic()
    subscriber.stop.set()
    subscriber.thread.join(timeout=5)
    assert not subscriber.thread.is_alive()
    assert time.monotonic() - started < 2.0
    assert subscriber.error is None
    _wait(lambda: relay.subscription_count() == 0)


def test_socket_close_raises_closed(relay: FakeRelay) -> None:
    subscriber = _Subscriber(_transport(relay)).start(relay, 23197)
    relay.close_connections()
    subscriber.thread.join(timeout=5)
    assert not subscriber.thread.is_alive()
    assert subscriber.error is not None and subscriber.error.kind == "closed"


def test_a_relay_closing_the_subscription_raises_closed(relay: FakeRelay) -> None:
    # The socket stays up, but the relay will send nothing more for this
    # subscription: the worker must back off and resubscribe, not sit deaf.
    subscriber = _Subscriber(_transport(relay)).start(relay, 23197)
    relay.close_subscriptions("error: too many subscriptions")
    subscriber.thread.join(timeout=5)
    assert not subscriber.thread.is_alive()
    assert subscriber.error is not None and subscriber.error.kind == "closed"
    assert "too many subscriptions" in str(subscriber.error)
    # The abandoned socket is closed, not left open beside the next one.
    _wait(lambda: relay.open_connection_count() == 0)


def test_transport_close_ends_subscription(relay: FakeRelay) -> None:
    transport = _transport(relay)
    subscriber = _Subscriber(transport).start(relay, 23197)
    transport.close()
    subscriber.thread.join(timeout=5)
    assert not subscriber.thread.is_alive()
    assert subscriber.error is not None and subscriber.error.kind == "closed"


def test_tls13_session_tickets_never_stall_a_request(
    monkeypatch: pytest.MonkeyPatch, wallet: FakeWallet
) -> None:
    # Regression: websockets' threading client read a TLS 1.3 server's
    # NewSessionTicket records on its background thread while the caller wrote
    # the upgrade request on the same connection, which lost the request:
    # "timed out while waiting for handshake response" on some of these opens
    # (one in five against relay-nwc.rizful.com). The client stays at TLS 1.2.
    with FakeRelay(wallet, tls=True) as relay:
        monkeypatch.setenv("SSL_CERT_FILE", relay.ca_file)
        transport = _transport(relay, encryption="nip44_v2")
        for _ in range(40):
            reply = transport.request("get_info", {}, deadline_seconds=3.0)
            assert reply["result_type"] == "get_info"


# -- one connection for a reconcile pass's history pages ------------------------


def test_history_pages_in_a_block_share_one_connection(relay: FakeRelay) -> None:
    transport = _transport(relay)
    transport.info()
    before = relay.connections_opened
    with transport.reusing_connection():
        transport.request("list_transactions", {"offset": 0})
        transport.request("list_transactions", {"offset": 10})
        transport.request("list_transactions", {"offset": 20})
        assert relay.connections_opened == before + 1
        _wait(lambda: relay.subscription_count() == 0)  # each page closes its subscription
    _wait(lambda: relay.open_connection_count() == 0)


def test_a_mint_never_rides_the_kept_connection(relay: FakeRelay) -> None:
    transport = _transport(relay)
    transport.info()
    before = relay.connections_opened
    with transport.reusing_connection():
        transport.request("list_transactions", {"offset": 0})
        transport.request("make_invoice", {"amount": 1000})
        assert relay.connections_opened == before + 2
        transport.request("list_transactions", {"offset": 10})
        assert relay.connections_opened == before + 2, "the mint left the kept connection alone"


def test_outside_a_block_every_request_gets_its_own_connection(relay: FakeRelay) -> None:
    transport = _transport(relay)
    transport.info()
    before = relay.connections_opened
    transport.request("list_transactions", {"offset": 0})
    transport.request("list_transactions", {"offset": 10})
    assert relay.connections_opened == before + 2


def test_a_dropped_connection_is_replaced_for_the_next_page(relay: FakeRelay) -> None:
    transport = _transport(relay)
    transport.info()
    before = relay.connections_opened
    with transport.reusing_connection():
        transport.request("list_transactions", {"offset": 0})
        relay.close_connections()
        _wait(lambda: relay.open_connection_count() == 0)
        answer = transport.request("list_transactions", {"offset": 10})
        assert answer["result"] == {"echo": {"offset": 10}}
    assert relay.connections_opened == before + 2


def test_threads_do_not_share_a_kept_connection(relay: FakeRelay) -> None:
    transport = _transport(relay)
    transport.info()
    before = relay.connections_opened
    barrier = threading.Barrier(2, timeout=5)
    errors: list[BaseException] = []

    def walk() -> None:
        try:
            with transport.reusing_connection():
                transport.request("list_transactions", {"offset": 0})
                barrier.wait()
                transport.request("list_transactions", {"offset": 10})
        except BaseException as exc:  # reported on the main thread
            errors.append(exc)

    threads = [threading.Thread(target=walk) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)
    assert errors == []
    assert relay.connections_opened == before + 2
