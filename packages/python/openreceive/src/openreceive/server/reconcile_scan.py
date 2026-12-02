"""Bounded wallet slices. Checkpoints contain identities and states, never wallet payloads."""

from __future__ import annotations

import hashlib
import json
import time
from collections.abc import Callable
from typing import Any

from openreceive import settlement
from openreceive.nwc.requests import normalize_list_transactions_response, skipped_row_may_match
from openreceive.server.errors import WalletFailureError


def new_window(attempts: list[dict[str, Any]], now: int, overlap: int) -> dict[str, Any]:
    trusted = all(a.get("created_at_source") == "wallet" for a in attempts)
    return {
        "attempts": attempts,
        "from": max(0, min(a["created_at"] for a in attempts) - overlap) if trusted else 0,
        "until": max(a["created_at"] for a in attempts) + overlap if trusted else None,
        "view": "default",
        "offset": 0,
        "anchor_offset": None,
        "fingerprint": None,
        "started_at": now,
        "absence_safe": True,
        "observations": {},
    }


def scan_slice(
    service: Any,
    window: dict[str, Any],
    *,
    max_pages: int,
    deadline: float,
    on_finality: Callable[[dict[str, Any]], bool] | None = None,
) -> tuple[list[dict[str, Any]], bool, bool]:
    """Returns checks, complete, stalled. A resumed offset proves positive evidence only.

    `on_finality` delivers a settlement the moment the slice reads it and
    returns whether it was delivered. Only a delivered settlement is recorded
    in the window: an undelivered one is read and retried by a later pass."""
    results: dict[str, dict[str, Any]] = {}
    expected = {a["payment_hash"] for a in window["attempts"]}
    used = 0
    resumed = window["offset"] > 0 or window["view"] != "default"
    if resumed:
        # A stable last page does not prove earlier membership was unchanged.
        window["absence_safe"] = False
    anchor = window.get("anchor_offset") if resumed else None
    previous = window.get("fingerprint")
    replaying_anchor = anchor is not None
    # The last answered page was the overlap re-read. A slice that ends here
    # spends the overlap, so the next slice reads the unseen page first: a
    # wallet answering one page per slice still advances. The fingerprint
    # stays, to catch a wallet that ignores offset.
    overlap_only = False

    def continued() -> tuple[list[dict[str, Any]], bool, bool]:
        if overlap_only:
            window["anchor_offset"] = None
        return list(results.values()), False, False

    def complete() -> tuple[list[dict[str, Any]], bool, bool]:
        # A fresh sweep certifies, from its start, every expected hash it saw
        # pending or did not see at all: the proof that closes one after expiry.
        if window["absence_safe"]:
            for payment_hash in expected:
                if payment_hash in results or window["observations"].get(payment_hash, {}).get(
                    "status"
                ) in ("settled", "expired", "failed"):
                    continue
                observation = window["observations"].get(payment_hash)
                result = {
                    "payment_hash": payment_hash,
                    "status": "not_found" if observation is None else observation["status"],
                    "_coverage_started_at": window["started_at"],
                }
                if observation is not None:
                    result["details"] = {
                        "transaction": {"transaction_state": observation["transaction_state"]}
                    }
                results[payment_hash] = result
        return list(results.values()), True, False

    while used < max_pages and time.monotonic() < deadline:
        offset = int(anchor) if replaying_anchor and anchor is not None else int(window["offset"])
        request = {"type": "incoming", "limit": 20, "offset": offset, "from": window["from"]}
        if window["until"] is not None:
            request["until"] = window["until"]
        if window["view"] == "inclusive":
            request["unpaid"] = True
        # Internal monotonic deadline, consumed by the client before NIP-47 encoding.
        request["_deadline"] = deadline
        try:
            reply = service._call_nwc("list_transactions", request)
        except WalletFailureError:
            # The client cuts the in-flight page at this deadline. After at least
            # one answered page, that ends the slice like a page answered late:
            # the completed pages keep their progress. Failing the pass would
            # drop the resume offset, and a wallet too slow to finish the walk
            # in one slice would then re-walk the same first pages on every
            # pass. A cut first page made no progress, so it still fails the
            # pass and a wallet that never answers stays visible in the logs.
            if time.monotonic() < deadline or used == 0:
                raise
            return continued()
        page = normalize_list_transactions_response(reply)
        used += 1
        if time.monotonic() >= deadline:
            return continued()
        overlap_only = False
        rows = page["transactions"]
        physical = len(rows) + page.get("skipped_rows", 0)
        # A row the normalizer skipped may be a payment under check unless its
        # readable hash says otherwise: this window then proves nothing absent.
        if skipped_row_may_match(page, expected):
            window["absence_safe"] = False
        fingerprint = hashlib.sha256(
            json.dumps([r.get("payment_hash") for r in rows], separators=(",", ":")).encode()
        ).hexdigest()
        for row in rows:
            payment_hash = row.get("payment_hash")
            if payment_hash not in expected or row.get("type") not in (None, "incoming"):
                continue
            status = settlement.status(row)
            old = window["observations"].get(payment_hash, {})
            if old.get("status") == "settled":
                continue
            if status in ("settled", "expired", "failed"):
                results[payment_hash] = service._payment_result(payment_hash, row)
                # Only a payment commits as found: a wallet-reported failure or
                # expiry closes nothing until this scan completes.
                if status == "settled" and on_finality is not None:
                    delivered = time.monotonic() < deadline and on_finality(results[payment_hash])
                    if not delivered:
                        # Undelivered (deadline, lease or a failed write): no
                        # observation, so a later pass reads and retries it.
                        window["observations"].pop(payment_hash, None)
                        continue
            window["observations"][payment_hash] = {
                "status": status,
                "transaction_state": row.get("transaction_state"),
            }
        if replaying_anchor:
            replaying_anchor = False
            # Re-read overlapping boundary, then progress by this actual page length.
            window["offset"] = int(offset) + physical
            previous = fingerprint
            if physical:
                window["anchor_offset"] = offset
                window["fingerprint"] = fingerprint
                overlap_only = True
                continue
        if physical == 0:
            if window["view"] == "default":
                window.update(view="inclusive", offset=0, anchor_offset=None, fingerprint=None)
                previous = None
                continue
            return complete()
        if fingerprint == previous:
            return list(results.values()), False, True
        window["anchor_offset"] = offset
        window["fingerprint"] = fingerprint
        window["offset"] = int(offset) + physical
        previous = fingerprint
        # Every expected hash has been seen, pending ones too: a wallet lists
        # each invoice once, so later pages cannot change what this walk found.
        if all(h in window["observations"] for h in expected):
            return complete()
    return continued()
