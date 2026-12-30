"""Reconciliation over the engine-owned ledger: one bounded pass, the durably
gated opportunistic pass every payment route runs first, direct settlement
from an authenticated NWC-02 notification, and the worker's retry delay.
Twin of the Rails `reconcile.rb`; the JS reconcile-gate.ts / reconcile-loop.ts
are the secondary reference.
"""

from __future__ import annotations

import copy
import logging
import math
import time
from collections.abc import Callable, Mapping
from typing import Any

from openreceive import settlement as settlement_rule
from openreceive.nwc.requests import normalize_transaction
from openreceive.payments import reconciliation
from openreceive.server.reconcile_scan import new_window, scan_slice
from openreceive.server.service import Service, sanitize_failure_message
from openreceive.storage.repository import (
    RECONCILE_BATCH_SIZE,
    AbsenceClosureRepair,
    PaymentRepository,
    PaymentSettlement,
    ReconcilableAttempt,
    ReconciliationTransition,
    SettlementRecord,
)

log = logging.getLogger("openreceive")

# Floor for the durable reconcile-gate interval (seconds); stretched by invoice
# age (3s while any pending invoice is under 2 minutes old, 6s under 5 minutes,
# else 12s). The gate IS the NWC scan budget.
MIN_RECONCILE_INTERVAL_SECONDS = 3
# Wall-clock bound on an awaited request-path pass, enforced as a deadline the
# wallet scan passes into each RPC; host transactions are never interrupted.
RECONCILE_SCAN_TIMEOUT_SECONDS = 9
# Wallet-history pages a request-path pass may walk.
RECONCILE_SCAN_MAX_PAGES = 50
# How long one process waits before it tries a failed one-time repair again.
ABSENCE_REPAIR_RETRY_SECONDS = 60
# Cap on the notifications worker's resubscribe backoff, and the subscription
# lifetime past which the ramp resets to 1s.
NOTIFICATIONS_MAX_BACKOFF_SECONDS = 60

SettlementHook = Callable[[dict[str, Any]], None]


class Reconciler:
    """Binds a Service and a PaymentRepository to the settlement hook: every
    settlement OpenReceive discovers — a wallet scan or a notification — goes
    through `repository.record_settlement` (write-once) and runs the host's
    `on_paid` for the reference's first settled attempt only."""

    def __init__(
        self,
        *,
        service: Service,
        repository: PaymentRepository,
        on_paid: Callable[[PaymentSettlement], None],
        after_paid: Callable[[PaymentSettlement], None] | None = None,
        opportunistic_reconcile: bool | Mapping[str, Any] = True,
        clock: Callable[[], int] | None = None,
    ) -> None:
        if (
            after_paid is not None
            and getattr(repository, "supports_after_commit", False) is not True
        ):
            raise ValueError(
                "after_paid requires a repository implementing the actual after_commit contract (supports_after_commit=True)."
            )
        self.service = service
        self.repository = repository
        self._on_paid = on_paid
        self._after_paid = after_paid
        self.opportunistic_reconcile = opportunistic_reconcile
        self._clock: Callable[[], int] = clock or (lambda: int(time.time()))
        # Set once this process has seen the repository's one-time repair done.
        self._absence_repair_done = False
        # After a failed repair, the time before which this process does not try it again.
        self._absence_repair_retry_at = 0

    # ---------------------------------------------------------- settlement

    def settle(self, event: Mapping[str, Any]) -> bool:
        """The settlement hook shared by payments/check, the reconcile pass and
        notifications: {payment_hash, paid_at, details} → write-once + on_paid
        (inside the transaction) + after_paid (after COMMIT). Returns whether
        this call won the reference's first settlement."""
        record = SettlementRecord(
            payment_hash=str(event["payment_hash"]).lower(),
            paid_at=int(event["paid_at"]),
            details=event.get("details"),
        )

        def after_commit(payment: PaymentSettlement) -> None:
            if self._after_paid is None:
                return
            try:
                self._after_paid(payment)
            except Exception as error:
                log.warning(
                    "[openreceive] after_paid failed after commit: %s",
                    sanitize_failure_message(error),
                )

        return self.repository.record_settlement(
            record,
            self._on_paid,
            after_commit=after_commit if self._after_paid is not None else None,
        )

    # ---------------------------------------------------------------- pass

    def maybe_reconcile(self, *, now: int | None = None) -> dict[str, Any]:
        """Opportunistic settlement discovery, piggybacked on any OpenReceive
        call: skip without a wallet call when nothing is pending, try the
        durable gate ("gate_busy" means another worker just scanned), otherwise
        AWAIT one bounded pass. Never raises: a failed scan warns and returns
        "scan_failed" — the caller's own request must not fail because a
        settlement sweep did, and claimed_at stays so a broken wallet cannot
        stampede. Returns {"reason": "ran", "checks": [...]} or {"reason":
        "disabled" | "no_pending" | "gate_busy" | "scan_failed"}."""
        if self.opportunistic_reconcile is False:
            return {"reason": "disabled"}
        return self.gated_reconcile(now=now)

    def reconcile(
        self, *, overlap_seconds: int = 60, now: int | None = None
    ) -> list[dict[str, Any]]:
        checks: list[dict[str, Any]] = self.gated_reconcile(
            now=now, overlap_seconds=overlap_seconds
        ).get("checks", [])
        return checks

    def gated_reconcile(
        self, *, now: int | None = None, overlap_seconds: int = 60
    ) -> dict[str, Any]:
        if not all(
            callable(getattr(self.repository, name, None))
            for name in ("claim_reconcile_gate", "checkpoint_reconcile_gate")
        ):
            raise ValueError(
                "Reconciliation workers require durable claim_reconcile_gate and checkpoint_reconcile_gate repository operations."
            )
        claim = None
        try:
            observed_at = int(now if now is not None else self._clock())
            self._requeue_absence_closures_once(observed_at)
            attempts = self.repository.list_reconcilable_attempts()
            if not attempts:
                return {"reason": "no_pending"}
            interval = reconcile_gate_interval_seconds(
                attempts, observed_at, self.opportunistic_reconcile
            )
            claim = self.repository.claim_reconcile_gate(
                now=observed_at,
                interval_seconds=interval,
                # The pass may run for the scan timeout, and the gate counts
                # whole seconds: claimed late in a second, a pass that ends
                # inside its bound reads one second more. The lease covers
                # both, with a second for the storage calls on either side, or
                # the last checkpoint of a pass that used its whole time would
                # find the lease over (the JS gate's rule).
                lease_seconds=math.ceil(RECONCILE_SCAN_TIMEOUT_SECONDS) + 2,
            )
            if claim is None:
                return {"reason": "gate_busy"}
            scheduler = copy.deepcopy(claim["scheduler"])
            windows = scheduler["windows"]
            if len(windows) < 2:
                candidates = self.repository.list_reconcilable_attempts(after=scheduler["cursor"])
                if not candidates:
                    scheduler["cursor"] = None
                    candidates = self.repository.list_reconcilable_attempts()
                if candidates:
                    queued = {a["payment_hash"] for w in windows for a in w["attempts"]}
                    # A host-clock attempt's window spans the whole wallet
                    # history. It gets its own window, so it never drags
                    # wallet-timed attempts into that walk. Candidates are taken
                    # in keyset order, and the cursor moves only past those
                    # already queued or admitted: one whose clock source has no
                    # free slot stops the selection and is read again next
                    # time, never skipped.
                    cohorts: dict[bool, list[dict[str, Any]]] = {}
                    taken = 0
                    for candidate in candidates:
                        if candidate.payment_hash not in queued:
                            entry = candidate.as_dict()
                            wallet = entry.get("created_at_source") == "wallet"
                            if wallet not in cohorts and len(windows) + len(cohorts) >= 2:
                                break
                            cohorts.setdefault(wallet, []).append(entry)
                        taken += 1
                    last = candidates[taken - 1]
                    # A short batch taken whole already reached the ledger's tail: wrap now.
                    scheduler["cursor"] = (
                        None
                        if taken == len(candidates) and len(candidates) < RECONCILE_BATCH_SIZE
                        else {
                            "created_at": last.created_at,
                            "payment_hash": last.payment_hash,
                        }
                    )
                    for wallet in (True, False):
                        if wallet in cohorts:
                            windows.append(
                                new_window(cohorts[wallet], observed_at, overlap_seconds)
                            )
            # Remove durably before I/O: failures/crashes cannot occupy every slot.
            # Pending rows return on keyset wrap; successful slices save progress.
            window = windows.pop(0) if windows else None
            # Claim winner alone advances fair selection, before any wallet I/O.
            if not self.repository.checkpoint_reconcile_gate(
                claim, scheduler, now=self._clock() if now is None else observed_at
            ):
                return {"reason": "gate_busy"}
            if window is None:
                self.repository.checkpoint_reconcile_gate(
                    claim, scheduler, now=observed_at, release=True
                )
                return {"reason": "no_pending"}
            assert window is not None
            by_hash = {a["payment_hash"]: ReconcilableAttempt(**a) for a in window["attempts"]}
            delivered: dict[str, bool] = {}
            before_scan = copy.deepcopy(scheduler)

            def deliver_finality(checked: dict[str, Any]) -> bool:
                hash_value = str(checked["payment_hash"])
                current_time = self._clock() if now is None else observed_at
                if not self.repository.checkpoint_reconcile_gate(
                    claim, before_scan, now=current_time
                ):
                    delivered[hash_value] = False
                    return False
                if checked.get("status") == "settled" and checked.get("paid_at"):
                    delivered[hash_value] = self._settle_attempt(checked)
                else:
                    self._record_transition(by_hash[hash_value], checked, observed_at)
                    delivered[hash_value] = True
                return delivered[hash_value]

            with self.service.reusing_wallet_connection():
                checks, complete, stalled = scan_slice(
                    self.service,
                    window,
                    max_pages=RECONCILE_SCAN_MAX_PAGES,
                    deadline=time.monotonic() + RECONCILE_SCAN_TIMEOUT_SECONDS,
                    on_finality=deliver_finality,
                )
            lease_owned = self.repository.checkpoint_reconcile_gate(
                claim, before_scan, now=self._clock() if now is None else observed_at
            )
            committed = []
            for checked in checks:
                attempt = by_hash[checked["payment_hash"]]
                if checked["payment_hash"] in delivered:
                    if not delivered[checked["payment_hash"]]:
                        continue
                elif checked.get("status") == "settled" and checked.get("paid_at"):
                    # Read after the slice's deadline: deliver it now while the
                    # lease holds (the JS gate does the same). Undelivered, the
                    # slice kept no observation of it, so a later pass retries.
                    if not lease_owned or not self._settle_attempt(checked):
                        continue
                    transaction = (checked.get("details") or {}).get("transaction") or {}
                    window["observations"][checked["payment_hash"]] = {
                        "status": "settled",
                        "transaction_state": transaction.get("transaction_state"),
                    }
                else:
                    if not lease_owned:
                        continue
                    self._record_transition(
                        attempt, checked, int(checked.get("_coverage_started_at", observed_at))
                    )
                committed.append(
                    {key: value for key, value in checked.items() if not key.startswith("_")}
                )
            if not complete and not stalled:
                # Distinct creation buckets can reduce future sweeps; same-second
                # history keeps its physical continuation without skipping timestamps.
                times = sorted({a["created_at"] for a in window["attempts"]})
                if (
                    len(windows) == 0
                    and len(times) > 1
                    and all(a.get("created_at_source") == "wallet" for a in window["attempts"])
                ):
                    middle = times[len(times) // 2]
                    for half in (
                        [a for a in window["attempts"] if a["created_at"] < middle],
                        [a for a in window["attempts"] if a["created_at"] >= middle],
                    ):
                        windows.append(new_window(half, observed_at, overlap_seconds))
                else:
                    windows.append(window)
            checkpoint_now = self._clock() if now is None else observed_at
            self.repository.checkpoint_reconcile_gate(
                claim, scheduler, now=checkpoint_now, release=True
            )
            self._log_pass(list(by_hash.values()), committed, window)
            return {"reason": "ran", "checks": committed}
        except Exception as error:
            log.warning(
                "[openreceive] reconciliation failed (will retry): %s",
                sanitize_failure_message(error),
            )
            return {"reason": "scan_failed"}

    def reconcile_attempts(
        self, attempts: list[ReconcilableAttempt], *, deadline: float | None = None
    ) -> list[dict[str, Any]]:
        """One UNGATED wallet walk over exactly `attempts` (the JS
        reconcileHostPayments({attempts})): settlements go through `settle`,
        other results get their terminal transition (closure still needs a scan
        past expiry plus grace). At most RECONCILE_SCAN_MAX_PAGES per walk;
        `deadline` is a monotonic instant each wallet call is bounded by. A hash
        the walk could not decide is omitted, never not_found.

        It spends wallet calls outside the gate, so only a caller with reason to
        (a create about to mint) uses it. Unlike the gated pass it raises: one
        failing delivery does not starve the rest, and the failures surface
        together at the end."""
        if not attempts:
            return []
        by_hash = {attempt.payment_hash.lower(): attempt for attempt in attempts}
        scanned_at = self._clock()
        payload: dict[str, Any] = {
            "attempts": [attempt.as_dict() for attempt in attempts],
            "max_pages": RECONCILE_SCAN_MAX_PAGES,
        }
        if deadline is not None:
            payload["deadline"] = deadline
        checks = self.service.reconcile_payments(payload)
        failures: list[Exception] = []
        for checked in checks:
            try:
                payment_hash = str(checked.get("payment_hash", "")).lower()
                attempt = by_hash.get(payment_hash)
                if attempt is None:
                    continue
                if checked.get("status") == "settled":
                    # Our own service breaking its contract: loud, and the row
                    # stays pending for the next pass.
                    if not checked.get("paid_at"):
                        failures.append(
                            RuntimeError(
                                f"settled reconcile result for {payment_hash} carried no paid_at; "
                                "the attempt stays pending and will be retried"
                            )
                        )
                        continue
                    self.settle(
                        {
                            "payment_hash": payment_hash,
                            "paid_at": checked["paid_at"],
                            "details": checked.get("details"),
                        }
                    )
                    continue
                self._record_transition(attempt, checked, scanned_at)
            except Exception as error:
                failures.append(error)
        if failures:
            raise RuntimeError(
                f"reconciliation failed for {len(failures)} of {len(checks)} checks: "
                f"{sanitize_failure_message(failures[0])}"
            ) from failures[0]
        return checks

    def attempt_status(self, payment_hash: str) -> dict[str, Any] | None:
        """The persisted {status, paid_at?} for payments/check's row path."""
        record = self.repository.find_by_payment_hash(payment_hash.lower())
        if record is None:
            return None
        status: dict[str, Any] = {"status": record.status}
        if record.paid_at is not None:
            status["paid_at"] = record.paid_at
        return status

    # ------------------------------------------------------- notifications

    def handle_notification(
        self, notification: Mapping[str, Any], *, overlap_seconds: int = 60
    ) -> str:
        """One NWC-02 payload: a `payment_received` that satisfies the settlement
        rule and matches a pending attempt settles directly (no wallet scan for
        that invoice); anything less wakes one bounded pass. Returns
        "ignored" | "settled" | "scanned"."""
        if not _is_payment_received(notification):
            return "ignored"
        if self.settle_from_notification(notification):
            return "settled"
        self.reconcile(overlap_seconds=overlap_seconds)
        return "scanned"

    def settle_from_notification(self, notification: Mapping[str, Any]) -> bool:
        payload = notification.get("notification")
        if not isinstance(payload, Mapping):
            return False
        try:
            transaction = normalize_transaction(payload)
            if settlement_rule.status(transaction) != "settled":
                return False
            payment_hash = str(transaction.get("payment_hash") or "").lower()
            if not payment_hash or self.repository.find_pending_attempt(payment_hash) is None:
                return False
            observed_at = self._clock()
            self.settle(
                {
                    "payment_hash": payment_hash,
                    "paid_at": transaction.get("settled_at") or observed_at,
                    "details": {
                        "transaction": transaction,
                        "observed_at": observed_at,
                        "paid_at_source": "settled_at"
                        if transaction.get("settled_at")
                        else "observed_at",
                    },
                }
            )
            status = self.attempt_status(payment_hash)
            return status is not None and status["status"] == "settled"
        except Exception as error:
            # A direct-settlement failure falls back to the scan-based safety net.
            log.warning(
                "[openreceive] direct settlement from notification failed: %s",
                sanitize_failure_message(error),
            )
            return False

    # ------------------------------------------------------------ internals

    def _requeue_absence_closures_once(self, now: int) -> None:
        """The repository's one-time AbsenceClosureRepair (issue #210), before
        the first gated pass on a database that has not had it: attempts an
        earlier version's narrower scan window closed unseen go back to
        pending, and the pass that follows asks the wallet about them again. It
        runs without the lease, so a ledger with nothing pending is repaired
        too. A repository without the repair is skipped. A failure is logged,
        never stops the pass, and is tried again after
        ABSENCE_REPAIR_RETRY_SECONDS."""
        if (
            self._absence_repair_done
            or not isinstance(self.repository, AbsenceClosureRepair)
            or now < self._absence_repair_retry_at
        ):
            return
        try:
            if not self.repository.absence_closures_requeued():
                requeued = self.repository.requeue_absence_closures(now=now)
                if requeued > 0:
                    log.info(
                        "[openreceive] payment.reconcile.requeued: %d attempts closed as not "
                        "found are checked against the wallet again",
                        requeued,
                    )
            self._absence_repair_done = True
        except Exception as error:
            self._absence_repair_retry_at = now + ABSENCE_REPAIR_RETRY_SECONDS
            log.warning(
                "[openreceive] requeueing attempts closed as not found failed (will retry): %s",
                sanitize_failure_message(error),
            )

    def _settle_attempt(self, checked: dict[str, Any]) -> bool:
        """One failing settlement must not abort the rest of the pass."""
        try:
            self.settle(
                {
                    "payment_hash": checked["payment_hash"],
                    "paid_at": checked["paid_at"],
                    "details": checked.get("details"),
                }
            )
        except Exception as error:
            log.warning(
                "[openreceive] settlement for %s failed (will retry next pass): %s",
                checked["payment_hash"],
                sanitize_failure_message(error),
            )

            return False
        status = self.attempt_status(str(checked["payment_hash"]))
        return status is not None and status.get("status") == "settled"

    def _record_transition(
        self, attempt: ReconcilableAttempt, checked: dict[str, Any], observed_at: int
    ) -> None:
        details = checked.get("details") or {}
        transaction = details.get("transaction") or {} if isinstance(details, Mapping) else {}
        transition = reconciliation.transition(
            expires_at=attempt.expires_at,
            status=str(checked["status"]),
            observed_at=observed_at,
            # The normalized row carries "transaction_state" only.
            transaction_state=transaction.get("transaction_state")
            if isinstance(transaction, Mapping)
            else None,
        )
        if transition is None:
            return
        self.repository.record_reconciliation(
            ReconciliationTransition(
                payment_hash=str(checked["payment_hash"]),
                status=str(transition["status"]),
                observed_at=observed_at,
                reason=str(transition["reason"]),
            )
        )

    @staticmethod
    def _log_pass(
        attempts: list[ReconcilableAttempt],
        results: list[dict[str, Any]],
        window: dict[str, Any],
    ) -> None:
        """One short info line per pass: passes are durably gated, so operators
        can watch settlement discovery without raising the log level."""
        try:
            counts: dict[str, int] = {}
            for checked in results:
                counts[str(checked.get("status"))] = counts.get(str(checked.get("status")), 0) + 1
            decided = [
                f"{counts[status]} {status.replace('_', ' ')}"
                for status in ("settled", "pending", "not_found")
                if counts.get(status)
            ]
            scanned = "" if len(results) == len(attempts) else f" of {len(attempts)} attempts"
            log.info(
                "[openreceive] payment.reconcile.completed: %s%s attempt_count=%d window=%s..%s",
                ", ".join(decided) or "0 decided",
                scanned,
                len(attempts),
                window["from"],
                window["until"] if window["until"] is not None else "unbounded",
            )
        except Exception:
            pass


def reconcile_gate_interval_seconds(
    attempts: list[ReconcilableAttempt], now: int, setting: bool | Mapping[str, Any]
) -> int:
    """The configured floor stretched by invoice age: 3s while any pending
    invoice is under 2 minutes old, 6s under 5 minutes, else 12s."""
    floor = MIN_RECONCILE_INTERVAL_SECONDS
    if isinstance(setting, Mapping) and setting.get("min_interval_seconds") is not None:
        floor = max(int(setting["min_interval_seconds"]), floor)
    if not attempts:
        return floor
    stretch = min(_interval_for_age(max(now - attempt.created_at, 0)) for attempt in attempts)
    return max(floor, stretch)


def _interval_for_age(elapsed: int) -> int:
    if elapsed < 120:
        return 3
    if elapsed < 300:
        return 6
    return 12


def notifications_retry_delay(previous_delay: int | None, subscribed_seconds: float) -> int:
    """Doubles per consecutive failure up to the cap; a subscription that stayed
    up at least that long was healthy, so the next drop restarts the ramp."""
    if previous_delay is None or subscribed_seconds >= NOTIFICATIONS_MAX_BACKOFF_SECONDS:
        return 1
    return min(previous_delay * 2, NOTIFICATIONS_MAX_BACKOFF_SECONDS)


def _is_payment_received(notification: Mapping[str, Any]) -> bool:
    kind = notification.get("notification_type", notification.get("type"))
    return str(kind) == "payment_received"
