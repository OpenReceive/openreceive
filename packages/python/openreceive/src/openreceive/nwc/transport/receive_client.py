"""NIP-47 over a relay: info lookup, one request/response, notification stream."""

from __future__ import annotations

import contextlib
import json
import secrets
import threading
import time
from collections.abc import Callable, Iterator
from typing import Any

from openreceive._generated.tables import NWC_ENCRYPTION_MODES

from . import nip04, nip44
from .errors import TransportError
from .nip01 import KeyPair, sign_event, tag_value, verify_event
from .relay import RelaySession

KIND_INFO = 13194
KIND_REQUEST = 23194
KIND_RESPONSE = 23195
KIND_NOTIFICATION_NIP04 = 23196
KIND_NOTIFICATION_NIP44 = 23197

NIP44 = "nip44_v2"
NIP04 = "nip04"
_NOTIFICATION_KIND = {NIP44: KIND_NOTIFICATION_NIP44, NIP04: KIND_NOTIFICATION_NIP04}
_STOP_POLL_SECONDS = 0.25
# Only calls that change nothing at the wallet may share a connection. A failure
# on a socket that was already open does not say whether the request got through,
# so make_invoice always gets a connection of its own.
_REUSABLE_METHODS = frozenset({"list_transactions"})

NotificationHandler = Callable[[dict[str, Any]], None]


class NwcTransport:
    """Receive-only NWC transport for one connection (wallet pubkey, relays, secret).

    Every RPC is one short websocket session: connect, REQ for the reply,
    publish the request, wait for the reply e-tagged to our event id, close.
    Relays are tried in order, the one that answered last first. A relay that
    refuses the connection is skipped, and so is one that does not answer in
    its share of the call's time or drops the connection (see
    ``_with_relay``); any other failure is raised as ``TransportError``. The history pages of one reconcile pass share
    a session: see ``reusing_connection``.
    """

    def __init__(
        self,
        wallet_pubkey: str,
        relays: list[str],
        secret: str,
        *,
        deadline_seconds: float = 10.0,
        encryption: str | None = None,
    ) -> None:
        if not relays:
            raise ValueError("at least one relay is required")
        # Events carry a pubkey in lower case. A code written in capitals names
        # the same key and passes the URI check, so the filter, the `p` tag and
        # the author check all use the lower-case form (the Go client's rule).
        self.wallet_pubkey = wallet_pubkey.lower()
        self.relays = list(relays)
        self.deadline_seconds = deadline_seconds
        self._keys = KeyPair(secret)
        self._shared_x = self._keys.shared_x(self.wallet_pubkey)
        self._conversation_key = nip44.conversation_key(self._shared_x)
        self._encryption = encryption
        # A mode the caller fixed is never negotiated again.
        self._negotiates_encryption = encryption is None
        self._info: dict[str, Any] | None = None
        self._subscription: RelaySession | None = None
        # The relay that answered the last call; asked first on the next one.
        self._answering_relay: str | None = None
        self._lock = threading.Lock()
        self._reuse = threading.local()

    @property
    def pubkey(self) -> str:
        """The connection's own x-only pubkey (the ``p`` tag wallets reply to)."""
        return self._keys.pubkey

    # -- info ---------------------------------------------------------------

    def info(self, *, deadline_at: float | None = None) -> dict[str, Any]:
        """The wallet's kind 13194 info event, summarized; cached per instance."""
        if self._info is None:
            deadline_at = (
                deadline_at if deadline_at is not None else time.monotonic() + self.deadline_seconds
            )
            self._info = self._with_relay(deadline_at, self._fetch_info)
        return self._info

    def forget_info(self) -> None:
        """Drop the cached info event and the encryption negotiated from it.

        The next call reads the event again. The wallet check starts with this:
        a check that failed on what the event said (no encryption this client
        speaks, a spend method, a missing receive method) would otherwise fail
        the same way until the process restarts, whatever the wallet was
        changed to since.
        """
        self._info = None
        if self._negotiates_encryption:
            self._encryption = None

    def _fetch_info(self, session: RelaySession, deadline_at: float) -> dict[str, Any]:
        sub_id = _sub_id("info")
        session.subscribe(
            sub_id, {"kinds": [KIND_INFO], "authors": [self.wallet_pubkey], "limit": 1}
        )
        while True:
            frame = session.read_until(deadline_at)
            if frame[0] == "EVENT" and _part(frame, 1) == sub_id:
                event = _part(frame, 2)
                if self._authentic(event) and event.get("kind") == KIND_INFO:
                    return _summarize_info(event)
            elif frame[0] in ("EOSE", "CLOSED") and _part(frame, 1) == sub_id:
                raise TransportError(
                    "protocol", f"{session.url} holds no info event for the wallet pubkey"
                )

    def encryption(self, *, deadline_at: float | None = None) -> str:
        """The negotiated mode: the first kernel-preferred mode the wallet advertises."""
        if self._encryption is None:
            advertised = self.info(deadline_at=deadline_at)["encryption"] or [NIP04]
            chosen = next((mode for mode in NWC_ENCRYPTION_MODES if mode in advertised), None)
            if chosen is None:
                raise TransportError(
                    "protocol", f"wallet advertises no supported encryption: {advertised}"
                )
            self._encryption = chosen
        return self._encryption

    # -- request/response -----------------------------------------------------

    def request(
        self, method: str, params: dict[str, Any], *, deadline_seconds: float | None = None
    ) -> dict[str, Any]:
        """One NIP-47 request; returns the decrypted reply dict verbatim."""
        budget = self.deadline_seconds if deadline_seconds is None else deadline_seconds
        deadline_at = time.monotonic() + budget
        mode = self.encryption(deadline_at=deadline_at)
        tags = [["p", self.wallet_pubkey]]
        if mode == NIP44:
            tags.append(["encryption", NIP44])
        content = self._encrypt(json.dumps({"method": method, "params": params}), mode)
        event = sign_event(self._keys, KIND_REQUEST, tags, content)
        reusing = method in _REUSABLE_METHODS and getattr(self._reuse, "active", False)

        def exchange(session: RelaySession, deadline_at: float) -> dict[str, Any]:
            sub_id = _sub_id("rsp")
            session.subscribe(
                sub_id,
                {
                    "kinds": [KIND_RESPONSE],
                    "authors": [self.wallet_pubkey],
                    "#e": [event["id"]],
                    "#p": [self.pubkey],
                },
            )
            session.publish(event)
            while True:
                frame = session.read_until(deadline_at)
                if frame[0] == "EVENT" and _part(frame, 1) == sub_id:
                    reply = _part(frame, 2)
                    if (
                        self._authentic(reply)
                        and reply.get("kind") == KIND_RESPONSE
                        and tag_value(reply, "e") == event["id"]
                    ):
                        answer = self._decrypt_json(reply, tag_value(reply, "encryption") or mode)
                        if reusing:
                            # Relays cap subscriptions per socket; this one stays open.
                            with contextlib.suppress(TransportError):
                                session.send(["CLOSE", sub_id])
                        return answer
                elif (
                    frame[0] == "OK" and _part(frame, 1) == event["id"] and _part(frame, 2) is False
                ):
                    raise TransportError("protocol", f"relay rejected the request: {frame[3:]}")
                elif frame[0] == "CLOSED" and _part(frame, 1) == sub_id:
                    raise TransportError("protocol", f"relay closed the subscription: {frame[2:]}")

        reply: dict[str, Any] = (
            self._with_kept_relay(deadline_at, exchange)
            if reusing
            else self._with_relay(deadline_at, exchange)
        )
        return reply

    @contextlib.contextmanager
    def reusing_connection(self) -> Iterator[None]:
        """Read-only requests in this block share one connection, closed when it ends.

        It belongs to the calling thread, because the transport is shared by
        worker threads and one websocket cannot serve two at once.
        """
        reuse = self._reuse
        if getattr(reuse, "active", False):
            yield
            return
        reuse.active, reuse.session = True, None
        try:
            yield
        finally:
            session, reuse.active, reuse.session = reuse.session, False, None
            if session is not None:
                session.close()

    # -- notifications ----------------------------------------------------------

    def subscribe_notifications(
        self, handler: NotificationHandler, *, stop: threading.Event
    ) -> None:
        """Stream decrypted notifications to ``handler`` until ``stop`` is set.

        Only the notification kind matching the negotiated encryption is
        requested (wallets that support NIP-44 publish both kinds for one
        notification). Every event must be signed by the wallet pubkey; the
        rest is ignored. Raises ``TransportError("closed")`` when the socket
        ends, or when the relay CLOSEs the subscription (the socket stays up
        but nothing more would arrive), so the caller can back off and
        resubscribe.
        """
        mode = self.encryption()
        kind = _NOTIFICATION_KIND[mode]
        deadline_at = time.monotonic() + self.deadline_seconds
        session = self._with_relay(deadline_at, lambda s, _: s, answered=False)
        with self._lock:
            self._subscription = session
        try:
            sub_id = _sub_id("ntf")
            session.subscribe(
                sub_id,
                {"kinds": [kind], "authors": [self.wallet_pubkey], "#p": [self.pubkey]},
            )
            while not stop.is_set():
                frame = session.read(_STOP_POLL_SECONDS)
                if frame is None:
                    continue
                if frame[0] == "CLOSED" and _part(frame, 1) == sub_id:
                    raise TransportError(
                        "closed", f"relay closed the notification subscription: {frame[2:]}"
                    )
                if frame[0] != "EVENT":
                    continue
                event = _part(frame, 2)
                if not self._authentic(event) or event.get("kind") != kind:
                    continue
                try:
                    payload = self._decrypt_json(event, mode)
                except TransportError:
                    continue
                try:
                    handler(
                        {
                            "notification_type": payload.get("notification_type"),
                            "notification": payload.get("notification") or {},
                        }
                    )
                except Exception:  # a failing handler never ends the stream
                    pass
        finally:
            with self._lock:
                self._subscription = None
            session.close()

    def close(self) -> None:
        """End a live notification subscription, if any (per-call sessions self-close)."""
        with self._lock:
            session = self._subscription
        if session is not None:
            session.close()

    # -- internals ----------------------------------------------------------------

    def _with_relay(
        self,
        deadline_at: float,
        action: Callable[[RelaySession, float], Any],
        *,
        answered: bool = True,
    ) -> Any:
        """``action`` on the first relay that connects and answers in time.

        With several relays, each one gets an equal share of the time that is
        left, and the last one all of it. A relay that takes the connection and
        then says nothing would otherwise use up the whole call, and the next
        relay in the code would never be asked. A relay that takes the
        connection and drops it is passed over the same way. A request left
        unanswered on one relay goes to the next as the same signed event, so a
        wallet that did see it has one request, not two. A single relay keeps
        the whole budget.

        The relay ``action`` got its answer from is asked first on later calls
        (``answered=False`` for an action that only opens the connection).
        """
        last: TransportError | None = None
        answering = self._answering_relay
        relays = sorted(self.relays, key=lambda url: url != answering)
        for position, url in enumerate(relays):
            relays_left = len(relays) - position
            now = time.monotonic()
            share_ends_at = (
                deadline_at if relays_left == 1 else now + (deadline_at - now) / relays_left
            )
            try:
                session = RelaySession.open(url, share_ends_at)
            except TransportError as exc:
                if exc.kind == "connect" or (exc.kind == "deadline" and relays_left > 1):
                    last = exc
                    continue
                raise
            keep_open = False
            try:
                result = action(session, share_ends_at)
                keep_open = result is session
                if answered:
                    self._answering_relay = url
                return result
            except TransportError as exc:
                if exc.kind not in ("deadline", "closed") or relays_left == 1:
                    raise
                last = exc
            finally:
                if not keep_open:
                    session.close()
        assert last is not None
        raise last

    def _with_kept_relay(
        self,
        deadline_at: float,
        action: Callable[[RelaySession, float], dict[str, Any]],
    ) -> dict[str, Any]:
        """``action`` on the connection this block already holds, else on a new one it keeps."""
        reuse = self._reuse
        kept: RelaySession | None = reuse.session
        if kept is not None:
            try:
                return action(kept, deadline_at)
            except TransportError as exc:
                reuse.session = None
                kept.close()
                # The relay dropped it since the last page. The call is read-only,
                # so asking again on a new connection cannot do anything twice.
                if exc.kind != "closed":
                    raise
        answers: list[dict[str, Any]] = []

        def exchange_and_keep(session: RelaySession, deadline_at: float) -> RelaySession:
            answers.append(action(session, deadline_at))
            reuse.session = session
            return session  # `_with_relay` leaves open the session its action returns

        self._with_relay(deadline_at, exchange_and_keep)
        return answers[0]

    def _authentic(self, event: Any) -> bool:
        return (
            isinstance(event, dict)
            and event.get("pubkey") == self.wallet_pubkey
            and verify_event(event)
        )

    def _encrypt(self, plaintext: str, mode: str) -> str:
        if mode == NIP44:
            return nip44.encrypt(plaintext, self._conversation_key)
        return nip04.encrypt(plaintext, self._shared_x)

    def _decrypt_json(self, event: dict[str, Any], mode: str) -> dict[str, Any]:
        try:
            if mode == NIP44:
                plaintext = nip44.decrypt(event["content"], self._conversation_key)
            else:
                plaintext = nip04.decrypt(event["content"], self._shared_x)
            payload = json.loads(plaintext)
        except (ValueError, KeyError, TypeError) as exc:
            raise TransportError("decrypt", f"could not decrypt event {event.get('id')}") from exc
        if not isinstance(payload, dict):
            raise TransportError("protocol", "wallet payload is not a JSON object")
        return payload


def _summarize_info(event: dict[str, Any]) -> dict[str, Any]:
    content = str(event.get("content", ""))
    return {
        "methods": content.split(),
        "notifications": (tag_value(event, "notifications") or "").split(),
        "encryption": (tag_value(event, "encryption") or "").split(),
        "raw_content": content,
    }


def _part(frame: list[Any], index: int) -> Any:
    """A relay frame's element, or None where the frame ends before it. The
    relay is not trusted to send whole frames: one cut short says nothing and
    is passed over, where indexing it failed the call with an IndexError."""
    return frame[index] if len(frame) > index else None


def _sub_id(prefix: str) -> str:
    return f"{prefix}-{secrets.token_hex(4)}"
