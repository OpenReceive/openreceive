"""The production `ReceiveNwcClient`: the in-repo transport
(`openreceive.nwc.transport`) wrapped with the kernel's request building,
reply normalization and error normalization. Twin of Ruby's
`NwcRubyReceiveClient`, with the relay session in-repo instead of a gem.

The transport is imported lazily so the kernel, the fakes and the vector
tests never load websockets/coincurve.
"""

from __future__ import annotations

import contextlib
import threading
import time
from typing import Any

from openreceive.nwc import requests
from openreceive.nwc.client import NotificationHandler
from openreceive.nwc.errors import WalletError, normalize_error_code
from openreceive.nwc.uri import NwcConnection, parse_uri

# TransportError.kind → canonical error code (nwc/errors.py aliases the rest).
TRANSPORT_KIND_CODES = {
    "connect": "WALLET_UNAVAILABLE",
    "closed": "WALLET_UNAVAILABLE",
    "deadline": "TIMEOUT",
    "decrypt": "UNSUPPORTED_ENCRYPTION",
    "protocol": "OTHER",
}


class NwcReceiveClient:
    def __init__(
        self,
        connection_uri: str,
        *,
        transport: Any | None = None,
        deadline_seconds: float = 10.0,
    ) -> None:
        self.connection: NwcConnection = parse_uri(connection_uri)
        self.redacted_connection_uri = self.connection.redacted
        self._deadline_seconds = deadline_seconds
        self._transport = transport

    def __repr__(self) -> str:
        return f"NwcReceiveClient({self.redacted_connection_uri!r})"

    @property
    def transport(self) -> Any:
        if self._transport is None:
            from openreceive.nwc.transport import NwcTransport

            self._transport = NwcTransport(
                self.connection.wallet_pubkey,
                list(self.connection.relays),
                self.connection.client_secret,
                deadline_seconds=self._deadline_seconds,
            )
        return self._transport

    def reusing_connection(self) -> contextlib.AbstractContextManager[None]:
        """Read-only wallet calls in this block share one relay connection."""
        reuse = getattr(self.transport, "reusing_connection", None)
        return contextlib.nullcontext() if reuse is None else reuse()

    def preflight(self) -> dict[str, Any]:
        """What THIS connection may call, asked of the wallet itself.

        The kind 13194 info event describes the wallet service at large, and
        its encryption modes. A hub that serves many apps lists spend methods
        there even for a receive-only connection, so the method list (and with
        it "receive-only") comes from `get_info`, as in the Node, PHP, Ruby and
        .NET engines; the event supplies the encryption and the notification
        types. Reading the event alone, this engine refused every receive-only
        code from such a hub, and never sent a request under the code's secret:
        a mistyped secret passed the check and failed at the first checkout.

        The event stands in for the method list only when the wallet has no
        `get_info`, or answers it without one.

        Every check reads the event again, as the Node and Go engines do. The
        transport keeps it for the calls that follow a check, and a check that
        was refused for what the event said must be able to pass once the
        wallet is corrected, without a new process.
        """
        forget = getattr(self.transport, "forget_info", None)
        if callable(forget):
            forget()
        event = self._guard(lambda: self.transport.info())
        service = dict(event) if isinstance(event, dict) else {}
        try:
            answer = self._request("get_info", {})
        except WalletError as error:
            # The wallet's own spelling of the code counts ("NotImplemented"),
            # as wherever else a wallet's error code is read.
            if normalize_error_code(error.code) != "NOT_IMPLEMENTED":
                raise
            return service
        info = dict(answer) if isinstance(answer, dict) else {}
        if not isinstance(info.get("methods"), list):
            return service
        # Encryption is negotiated service-wide: the event's modes win.
        for key in ("encryption", "notifications"):
            if service.get(key):
                info[key] = service[key]
        return info

    def make_invoice(self, params: dict[str, Any]) -> dict[str, Any]:
        nip47 = requests.make_invoice_request(params)
        return requests.normalize_make_invoice_response(self._request("make_invoice", nip47))

    def list_transactions(self, params: dict[str, Any]) -> dict[str, Any]:
        nip47 = requests.list_transactions_request(params)
        deadline = params.get("_deadline")
        remaining = (
            None if deadline is None else min(self._deadline_seconds, deadline - time.monotonic())
        )
        if remaining is not None and remaining <= 0:
            raise WalletError("TIMEOUT", "Wallet history scan deadline exceeded.")
        result = self._request("list_transactions", nip47, deadline_seconds=remaining)
        # A reply that is no result is not an empty history. Read as "the wallet
        # has nothing", it would let a scan past expiry and grace close unpaid
        # attempts the wallet never said anything about. The Node client's
        # history request refuses it the same way.
        if result is None:
            raise WalletError("OTHER", "The wallet's list_transactions reply carried no result.")
        return requests.normalize_list_transactions_response(result)

    def subscribe_notifications(
        self, handler: NotificationHandler, *, stop: threading.Event
    ) -> None:
        self._guard(lambda: self.transport.subscribe_notifications(handler, stop=stop))

    def close(self) -> None:
        if self._transport is not None:
            self._transport.close()

    def _request(
        self, method: str, params: dict[str, Any], *, deadline_seconds: float | None = None
    ) -> object:
        options = {} if deadline_seconds is None else {"deadline_seconds": deadline_seconds}
        reply = self._guard(lambda: self.transport.request(method, params, **options))
        data = dict(reply) if isinstance(reply, dict) else {}
        error = data.get("error")
        if isinstance(error, dict):
            raise WalletError(
                str(error.get("code") or "OTHER"),
                str(error.get("message") or "NWC wallet service returned an error."),
            )
        if error:
            raise WalletError("OTHER", str(error))
        # Handed over as the wallet sent it: the normalizers decide what a shape
        # means. Flattening a bare list (which they read) or anything else to {}
        # here made it an empty scan, and an empty-looking scan at expiry+grace
        # closes unpaid attempts.
        return data.get("result")

    def _guard(self, call: Any) -> Any:
        try:
            return call()
        except WalletError:
            raise
        except Exception as error:
            kind = getattr(error, "kind", None)
            if isinstance(kind, str) and kind in TRANSPORT_KIND_CODES:
                raise WalletError(TRANSPORT_KIND_CODES[kind], str(error)) from error
            raise
