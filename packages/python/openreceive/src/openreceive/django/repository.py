"""The ORM-backed `PaymentRepository`: the same commit locking, write-once
settlement, reconciliation transitions and durable CAS gate as
`openreceive.storage.sql.SqlPaymentRepository`, over the host's Django
connection. The DECISIONS (is a row live, does it conflict or supersede, which
attempt a route acts on) are imported from `openreceive.storage.repository`
and never re-implemented here — this file only knows how to read and write
`OpenReceivePayment` rows.

Per-reference serialization boundary, per backend (the handoff's table):
- PostgreSQL: `pg_advisory_xact_lock(hashtextextended(reference, 8210223))`
  inside `transaction.atomic()` — the same expression and seed as the JS
  repository and the Rails model.
- MySQL/MariaDB: `GET_LOCK('openreceive:'+sha256(reference)[:40], 10)` taken
  BEFORE the transaction on the thread's connection and released AFTER
  commit; releasing inside would leave a window where a second worker could
  commit against state this one already read.
- SQLite: the transaction boundary (`select_for_update()` is a no-op there).
  Give the database `OPTIONS = {"transaction_mode": "IMMEDIATE"}` so two
  concurrent commits queue on the busy timeout instead of failing with
  "database is locked".
The payment_hash UNIQUE constraint is the backstop on every backend.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any

from django.conf import settings
from django.db import DEFAULT_DB_ALIAS, IntegrityError, connections, transaction
from django.db.models import Q

from openreceive.django.models import OpenReceiveMeta, OpenReceivePayment
from openreceive.storage.reconcile_state import checkpoint_state, claim_state, parse_gate
from openreceive.storage.repository import (
    ABSENCE_REQUEUE_KEY,
    ABSENCE_REQUEUE_LIMIT,
    ABSENCE_REQUEUE_LOOKBACK_SECONDS,
    ADVISORY_LOCK_SEED,
    ATTEMPT_STATUSES,
    PAYMENTS_SCHEMA_VERSION,
    RECONCILE_BATCH_SIZE,
    RECONCILE_GATE_KEY,
    SCHEMA_VERSION_KEY,
    AttemptConflict,
    FulfillHook,
    LockTimeout,
    PaymentInsert,
    PaymentRecord,
    PaymentSettlement,
    ReconcilableAttempt,
    ReconciliationTransition,
    SchemaError,
    SettlementRecord,
    is_live,
    live_attempt_commit_decision,
    normalize_payment_hash,
    settlement_expires_at,
)

log = logging.getLogger("openreceive")

MYSQL_LOCK_TIMEOUT_SECONDS = 10
RECONCILE_GATE_CAS_RETRIES = 6

STORAGE_GUIDE_URL = "https://openreceive.org/guides/storage.md"
AMBIENT_TRANSACTION_MESSAGE = (
    "OpenReceive on MySQL/MariaDB requires an outermost transaction: it was called inside "
    "transaction.atomic() (or a view under ATOMIC_REQUESTS), where its per-order lock cannot be "
    "held until the commit. Call it outside the atomic block, and put "
    "@transaction.non_atomic_requests on a view of your own that calls it. The views mounted "
    "from openreceive.django.urls already opt out. "
    "https://openreceive.org/guides/quickstart-django.md"
)


def to_datetime(unix_seconds: int) -> datetime:
    """UTC; timezone-aware when the project runs with USE_TZ (the default),
    naive-UTC otherwise — the Rails `datetime` convention either way."""
    stamp = datetime.fromtimestamp(int(unix_seconds), tz=timezone.utc)
    return stamp if getattr(settings, "USE_TZ", True) else stamp.replace(tzinfo=None)


def to_unix(value: object) -> int:
    if isinstance(value, datetime):
        stamp = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return int(stamp.timestamp())
    if isinstance(value, str):
        return to_unix(datetime.fromisoformat(value))
    if isinstance(value, (int, float)):
        return int(value)
    raise TypeError(f"unsupported timestamp column value: {value!r}")


class DjangoPaymentRepository:
    supports_after_commit = True

    """`using` names the DATABASES alias the two tables live in (the
    `OPENRECEIVE["DATABASE"]` setting, default "default")."""

    def __init__(
        self, *, using: str = DEFAULT_DB_ALIAS, clock: Callable[[], int] | None = None
    ) -> None:
        self.using = using
        self._clock: Callable[[], int] = clock or (lambda: int(time.time()))
        self._schema_checked = False

    @property
    def vendor(self) -> str:
        vendor: str = connections[self.using].vendor
        return vendor

    def _payments(self) -> Any:
        return OpenReceivePayment.objects.using(self.using)

    def _meta(self) -> Any:
        return OpenReceiveMeta.objects.using(self.using)

    # ------------------------------------------------------------- reads

    def list_for_reference(self, reference: str) -> list[PaymentRecord]:
        self.assert_supported_schema()
        return self._rows_for_reference(reference)

    def list_reconcilable_attempts(
        self, *, after: dict[str, Any] | None = None, limit: int = RECONCILE_BATCH_SIZE
    ) -> list[ReconcilableAttempt]:
        """The oldest pending attempts after a cursor, at most a batch. A row
        whose saved invoice cannot be read is logged and passed over: it must
        not stop every other payment from being found. It stays pending, for a
        person to look at. The list is short only at the ledger's tail, so a
        page with an unreadable row is filled from the rows after it."""
        self.assert_supported_schema()
        bounded = min(limit, RECONCILE_BATCH_SIZE)
        attempts: list[ReconcilableAttempt] = []
        while len(attempts) < bounded:
            wanted = bounded - len(attempts)
            query = self._payments().filter(status="pending")
            if after is not None:
                query = query.filter(
                    Q(created_at__gt=to_datetime(after["created_at"]))
                    | Q(
                        created_at=to_datetime(after["created_at"]),
                        payment_hash__gt=after["payment_hash"],
                    )
                )
            rows = list(
                query.order_by("created_at", "payment_hash").values_list(
                    "payment_hash", "created_at", "checkout_data"
                )[:wanted]
            )
            for row in rows:
                try:
                    attempts.append(self._reconcilable(row))
                except (ValueError, TypeError, SchemaError) as error:
                    # The message names the column and the payment hash, never the value.
                    log.error(
                        "[openreceive] payment.reconcile.unreadable_row: a pending "
                        "payment attempt cannot be checked: %s",
                        error,
                    )
            if len(rows) < wanted:
                break
            after = {"created_at": to_unix(rows[-1][1]), "payment_hash": str(rows[-1][0])}
        return attempts

    def find_pending_attempt(self, payment_hash: str) -> ReconcilableAttempt | None:
        self.assert_supported_schema()
        row = (
            self._payments()
            .filter(payment_hash=payment_hash.lower(), status="pending")
            .values_list("payment_hash", "created_at", "checkout_data")
            .first()
        )
        return None if row is None else self._reconcilable(row)

    def find_by_payment_hash(self, payment_hash: str) -> PaymentRecord | None:
        self.assert_supported_schema()
        model = self._payments().filter(payment_hash=payment_hash.lower()).first()
        return None if model is None else self._record(model)

    def count_attempts_from_ip(self, client_ip: str, since_unix_seconds: int) -> int:
        self.assert_supported_schema()
        count: int = (
            self._payments()
            .filter(client_ip=client_ip, inserted_at__gte=to_datetime(since_unix_seconds))
            .count()
        )
        return count

    # ------------------------------------------------------------ writes

    def commit_attempt(self, insert: PaymentInsert) -> PaymentRecord:
        self.assert_supported_schema()
        payment_hash = normalize_payment_hash(insert.payment_hash)
        reference = str(insert.reference or "")
        if not reference:
            raise ValueError("reference is required")
        now = self._clock()
        with self._reference_transaction(reference):
            same = self._payments().filter(payment_hash=payment_hash).first()
            if same is not None:
                if same.reference != reference:
                    raise AttemptConflict("payment hash belongs to another reference")
                return self._record(same)
            existing = self._rows_for_reference(reference)
            if any(row.status == "settled" for row in existing):
                raise AttemptConflict("This reference is already paid.")
            for live in (row for row in existing if is_live(row, now)):
                decision = live_attempt_commit_decision(live, insert.swap_data, now)
                if decision == "conflict":
                    raise AttemptConflict(
                        "An unpaid checkout for this payment method is already in progress for this reference."
                    )
                if decision == "supersede":
                    # Marked, not closed: the invoice stays payable until it
                    # expires wallet-side; closing it here on the local clock
                    # would drop it out of the scan set.
                    self._payments().filter(
                        payment_hash=live.payment_hash, status="pending"
                    ).update(status_reason="superseded", updated_at=to_datetime(now))
            stamp = to_datetime(now)
            created = self._payments().create(
                reference=reference,
                payment_hash=payment_hash,
                status="pending",
                status_reason=None,
                paid_at=None,
                expires_at=to_datetime(insert.expires_at),
                checkout_data=dict(insert.checkout),
                swap_data=None if insert.swap_data is None else dict(insert.swap_data),
                client_ip=insert.client_ip or None,
                inserted_at=stamp,
                created_at=to_datetime(insert.created_at),
                updated_at=stamp,
            )
            return self._record(created)

    def record_reconciliation(self, transition: ReconciliationTransition) -> None:
        self.assert_supported_schema()
        if transition.status not in ("expired", "failed", "attention"):
            raise ValueError(f"invalid reconciliation status: {transition.status}")
        record = self.find_by_payment_hash(transition.payment_hash.lower())
        if record is None:
            return
        with self._reference_transaction(record.reference):
            self._payments().filter(
                payment_hash=transition.payment_hash.lower(), status="pending"
            ).update(
                status=transition.status,
                status_reason=transition.reason,
                updated_at=to_datetime(transition.observed_at),
            )

    def record_settlement(
        self,
        settlement: SettlementRecord,
        fulfill: FulfillHook | None = None,
        *,
        after_commit: FulfillHook | None = None,
    ) -> bool:
        self.assert_supported_schema()
        payment_hash = settlement.payment_hash.lower()
        preliminary = self._payments().filter(payment_hash=payment_hash).first()
        if preliminary is None:
            return False
        with self._reference_transaction(preliminary.reference):
            rows = self._rows_for_reference(preliminary.reference)
            row = next(
                (candidate for candidate in rows if candidate.payment_hash == payment_hash), None
            )
            if row is None or row.status != "pending":
                return False
            first_for_reference = not any(candidate.status == "settled" for candidate in rows)
            self._payments().filter(payment_hash=payment_hash).update(
                status="settled",
                status_reason=None if first_for_reference else "duplicate_settlement",
                paid_at=to_datetime(settlement.paid_at),
                updated_at=to_datetime(self._clock()),
            )
            if first_for_reference and fulfill is not None:
                # The ORM transaction is ambient (`transaction.atomic()` wraps
                # this block), so the host's on_paid uses plain ORM calls;
                # there is no connection handle to pass.
                fulfill(
                    PaymentSettlement(
                        reference=row.reference,
                        payment_hash=payment_hash,
                        paid_at=int(settlement.paid_at),
                        details=settlement.details,
                        connection=None,
                    )
                )
            if first_for_reference and after_commit is not None:
                context = PaymentSettlement(
                    row.reference, payment_hash, int(settlement.paid_at), settlement.details
                )
                transaction.on_commit(lambda: after_commit(context), using=self.using)
            return first_for_reference

    def claim_reconcile_gate(
        self, *, now: int, interval_seconds: int, lease_seconds: int = 10
    ) -> dict[str, Any] | None:
        self.assert_supported_schema()
        for _ in range(RECONCILE_GATE_CAS_RETRIES):
            with transaction.atomic(using=self.using):
                row = self._meta().filter(key=RECONCILE_GATE_KEY).first()
                gate = claim_state(
                    parse_gate(row.value if row else None), now, interval_seconds, lease_seconds
                )
                if gate is None:
                    return None
                encoded = json.dumps(gate)
                if row is None:
                    try:
                        with transaction.atomic(using=self.using):
                            self._meta().create(key=RECONCILE_GATE_KEY, value=encoded, rev=0)
                    except IntegrityError:
                        continue
                else:
                    self._meta().filter(key=RECONCILE_GATE_KEY, rev=row.rev).update(
                        value=encoded, rev=row.rev + 1
                    )
                readback = (
                    self._meta()
                    .filter(key=RECONCILE_GATE_KEY)
                    .values_list("value", flat=True)
                    .first()
                )
            if readback == encoded:
                return {"token": gate["token"], "scheduler": gate["scheduler"]}
        return None

    def checkpoint_reconcile_gate(
        self, claim: dict[str, Any], scheduler: dict[str, Any], *, now: int, release: bool = False
    ) -> bool:
        self.assert_supported_schema()
        with transaction.atomic(using=self.using):
            row = self._meta().filter(key=RECONCILE_GATE_KEY).first()
            if row is None:
                return False
            gate = checkpoint_state(parse_gate(row.value), claim, scheduler, now, release)
            if gate is None:
                return False
            return bool(
                self._meta()
                .filter(key=RECONCILE_GATE_KEY, rev=row.rev)
                .update(value=json.dumps(gate), rev=row.rev + 1)
                == 1
            )

    def maintenance_candidates(
        self, *, after: dict[str, Any] | None = None, limit: int = 100
    ) -> dict[str, Any]:
        """Bounded dry-run report; paginate with next_cursor until it is None."""
        from openreceive.storage.maintenance import repair_candidate

        self.assert_supported_schema()
        limit = min(max(limit, 1), 1000)
        query = self._payments().filter(status__in=["attention", "expired"])
        if after is not None:
            query = query.filter(
                Q(updated_at__gt=to_datetime(after["updated_at"]))
                | Q(
                    updated_at=to_datetime(after["updated_at"]),
                    payment_hash__gt=after["payment_hash"],
                )
            )
        rows = list(query.order_by("updated_at", "payment_hash")[:limit])
        candidates = [repair_candidate(self._record(row), to_unix(row.updated_at)) for row in rows]
        cursor = (
            {"updated_at": to_unix(rows[-1].updated_at), "payment_hash": str(rows[-1].payment_hash)}
            if len(rows) == limit
            else None
        )
        return {
            "candidates": [candidate for candidate in candidates if candidate is not None],
            "next_cursor": cursor,
            "scanned": len(rows),
        }

    def requeue_reviewed_attempt(self, candidate: dict[str, Any], *, decision_id: str) -> bool:
        from openreceive.storage.maintenance import repair_candidate, repair_decision

        self.assert_supported_schema()
        decision = repair_decision(decision_id)
        payment_hash = normalize_payment_hash(candidate["payment_hash"])
        record = self.find_by_payment_hash(payment_hash)
        if record is None:
            return False
        with self._reference_transaction(record.reference):
            row = self._payments().filter(payment_hash=payment_hash).select_for_update().first()
            if (
                row is None
                or row.status != candidate["status"]
                or to_unix(row.updated_at) != candidate["updated_at"]
            ):
                return False
            current = repair_candidate(self._record(row), to_unix(row.updated_at))
            if current != candidate:
                return False
            audit_key = "repair:" + payment_hash + ":" + decision
            if self._meta().filter(key=audit_key).exists():
                return False
            now = self._clock()
            self._meta().create(
                key=audit_key,
                value=json.dumps({**current, "decision_id": decision, "requeued_at": now}),
                rev=0,
            )
            self._payments().filter(
                payment_hash=payment_hash, status=row.status, updated_at=row.updated_at
            ).update(
                status="pending", status_reason="operator_requeued", updated_at=to_datetime(now)
            )
        return True

    def absence_closures_requeued(self) -> bool:
        """Whether the one-time AbsenceClosureRepair has run on this database."""
        self.assert_supported_schema()
        return bool(self._meta().filter(key=ABSENCE_REQUEUE_KEY).exists())

    def requeue_absence_closures(self, *, now: int) -> int:
        """The AbsenceClosureRepair (issue #210): the newest wallet-timed
        attempts closed as not found go back to pending, once per database.
        Returns how many; never grants credit."""
        if self.absence_closures_requeued():
            return 0
        rows = list(
            self._payments()
            .filter(
                status="expired",
                status_reason="not_found_after_expiry",
                created_at__gte=to_datetime(now - ABSENCE_REQUEUE_LOOKBACK_SECONDS),
            )
            .order_by("-created_at", "-payment_hash")
            .values_list("payment_hash", "reference", "checkout_data")[:ABSENCE_REQUEUE_LIMIT]
        )
        requeued = 0
        for payment_hash, reference, checkout_data in rows:
            try:
                checkout = _json_column(checkout_data, "checkout_data", str(payment_hash))
            except ValueError:
                # An unreadable row stays closed and must not keep the repair from finishing.
                continue
            # A host-timed attempt was always scanned without an upper bound: its closure stands.
            if checkout.get("created_at_source", "host") != "wallet":
                continue
            # Settlement, repair and automated closure serialize on the same
            # lock. A database error here ends the repair before it is marked
            # done, so a later pass runs it again.
            with self._reference_transaction(str(reference)):
                updated = int(
                    self._payments()
                    .filter(
                        payment_hash=payment_hash,
                        status="expired",
                        status_reason="not_found_after_expiry",
                    )
                    .update(
                        status="pending",
                        status_reason="requeued_for_rescan",
                        updated_at=to_datetime(now),
                    )
                )
            requeued += updated
        try:
            with transaction.atomic(using=self.using):
                self._meta().create(
                    key=ABSENCE_REQUEUE_KEY,
                    value=json.dumps({"requeued_at": now, "requeued": requeued}),
                    rev=0,
                )
        except IntegrityError:
            # Another worker wrote the marker first: it is left as it is.
            pass
        return requeued

    # ------------------------------------------------------------ schema

    def assert_supported_schema(self) -> None:
        """One probe per repository, on first use (never at import or boot, so
        `migrate` and shells run against an unmigrated database): a missing
        meta table is diagnosed as "the migration never ran here"; a database
        written by a NEWER library is refused."""
        if self._schema_checked:
            return
        connection = connections[self.using]
        meta_table = OpenReceiveMeta._meta.db_table
        if meta_table not in connection.introspection.table_names():
            raise SchemaError(
                f"The {meta_table} table does not exist — the OpenReceive tables have not been migrated "
                "in this database. Run `manage.py migrate openreceive` through your normal workflow. "
                + STORAGE_GUIDE_URL
            )
        stored = self._meta().filter(key=SCHEMA_VERSION_KEY).values_list("value", flat=True).first()
        if stored is not None:
            try:
                version: int | None = int(str(stored).strip())
            except ValueError:
                version = None
            if version is not None and version > PAYMENTS_SCHEMA_VERSION:
                raise SchemaError(
                    f"{meta_table} reports openreceive schema version {version}, newer than this library's "
                    f"{PAYMENTS_SCHEMA_VERSION}. Upgrade openreceive before serving this database."
                )
        self._schema_checked = True

    # --------------------------------------------------------- internals

    def assert_can_commit(self) -> None:
        """Refuses a write this repository could not make from where it was
        called: on MySQL/MariaDB, inside a transaction the caller already
        opened (`transaction.atomic()`, or `ATOMIC_REQUESTS` on a view of the
        host's own). The per-reference lock there is connection-scoped
        (`GET_LOCK`), taken before the transaction and released after its
        commit; under an outer transaction it would be released while the
        write is still uncommitted, and a second worker could commit against
        state this one already read. `OpenReceiveApp` calls this before it
        asks the wallet for an invoice, so the refusal costs no wallet call."""
        connection = connections[self.using]
        if connection.vendor == "mysql" and (
            connection.in_atomic_block or not connection.get_autocommit()
        ):
            raise RuntimeError(AMBIENT_TRANSACTION_MESSAGE)

    @contextmanager
    def _reference_transaction(self, reference: str) -> Iterator[None]:
        connection = connections[self.using]
        if connection.vendor == "mysql":
            self.assert_can_commit()
            name = "openreceive:" + hashlib.sha256(reference.encode("utf-8")).hexdigest()[:40]
            with connection.cursor() as cursor:
                cursor.execute("SELECT GET_LOCK(%s, %s)", [name, MYSQL_LOCK_TIMEOUT_SECONDS])
                acquired = cursor.fetchone()
            if acquired is None or int(acquired[0] or 0) != 1:
                raise LockTimeout("Timed out taking the OpenReceive lock for this reference.")
            try:
                with transaction.atomic(using=self.using):
                    yield
            finally:
                try:
                    with connection.cursor() as cursor:
                        cursor.execute("SELECT RELEASE_LOCK(%s)", [name])
                        cursor.fetchone()
                except Exception:
                    # The release fails only on a session that is gone, and MySQL
                    # frees a session's locks when it ends. What the transaction
                    # did, or its own error, is the outcome. The session is
                    # dropped so this thread cannot go on with it.
                    with contextlib.suppress(Exception):
                        connection.close()
            return
        with transaction.atomic(using=self.using):
            if connection.vendor == "postgresql":
                with connection.cursor() as cursor:
                    cursor.execute(
                        "SELECT pg_advisory_xact_lock(hashtextextended(%s, %s))",
                        [reference, ADVISORY_LOCK_SEED],
                    )
                    cursor.fetchone()
            yield

    def _rows_for_reference(self, reference: str) -> list[PaymentRecord]:
        return [
            self._record(model)
            for model in self._payments()
            .filter(reference=reference)
            .order_by("-created_at", "-payment_hash")
            # A MySQL/MariaDB column still on the database's default collation
            # (migration 0002 not applied yet) matches "Order-1" to "order-1";
            # only the exact reference counts, as in the JS repository.
            if model.reference == reference
        ]

    @staticmethod
    def _record(model: OpenReceivePayment) -> PaymentRecord:
        status = str(model.status)
        if status not in ATTEMPT_STATUSES:
            raise ValueError(f"Unexpected openreceive_payments status: {status}")
        return PaymentRecord(
            reference=str(model.reference),
            payment_hash=str(model.payment_hash),
            status=status,
            status_reason=model.status_reason,
            paid_at=None if model.paid_at is None else to_unix(model.paid_at),
            expires_at=to_unix(model.expires_at),
            created_at=to_unix(model.created_at),
            checkout=_json_column(model.checkout_data, "checkout_data", str(model.payment_hash)),
            swap_data=None
            if model.swap_data is None
            else _json_column(model.swap_data, "swap_data", str(model.payment_hash)),
        )

    @staticmethod
    def _reconcilable(row: tuple[Any, Any, Any]) -> ReconcilableAttempt:
        payment_hash, created_at, checkout_data = row
        return ReconcilableAttempt(
            payment_hash=str(payment_hash),
            created_at=to_unix(created_at),
            created_at_source=_json_column(checkout_data, "checkout_data", str(payment_hash)).get(
                "created_at_source", "host"
            ),
            expires_at=settlement_expires_at(
                _json_column(checkout_data, "checkout_data", str(payment_hash)), str(payment_hash)
            ),
        )


def _json_column(value: object, column: str, payment_hash: str) -> dict[str, Any]:
    """The message names the column and row only — never the value, which may
    hold server-only swap credentials."""
    if isinstance(value, dict):
        return dict(value)
    if isinstance(value, (str, bytes)):
        try:
            parsed = json.loads(value)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            return parsed
    raise ValueError(
        f"Corrupt {column} JSON on openreceive payment attempt {payment_hash}; the row cannot be read."
    )
