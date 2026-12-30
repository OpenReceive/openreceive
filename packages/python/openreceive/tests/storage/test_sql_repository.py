from __future__ import annotations

import hashlib
import json
import logging
import threading
from typing import Any

import pytest
from sqlalchemy import Engine, event, text

from openreceive.storage import (
    AttemptConflict,
    LockTimeout,
    PaymentInsert,
    PaymentSettlement,
    ReconciliationTransition,
    SchemaError,
    SettlementRecord,
    selected_for,
)
from openreceive.storage.repository import ABSENCE_REQUEUE_LIMIT
from openreceive.storage.sql import SqlPaymentRepository, payments_schema_sql
from tests.conftest import load_vector


def checkout(reference: str, payment_hash: str, created_at: int, expires_at: int) -> dict[str, Any]:
    return {
        "reference": reference,
        "payment_hash": payment_hash,
        "bolt11": f"lnbc{payment_hash[:8]}",
        "amount_msats": 1000,
        "created_at": created_at,
        "expires_at": expires_at,
        "fiat_quote": None,
    }


def swap_data(asset: str, expires_at: int) -> dict[str, Any]:
    return {
        "version": 1,
        "provider_order": {
            "provider": "fixedfloat",
            "provider_order_id": "ff-1",
            "provider_token": "server-only",
            "pay_in_asset": asset,
            "expires_at": expires_at,
            "state": "awaiting_deposit",
        },
    }


H1, H2, H3 = "1" * 64, "2" * 64, "3" * 64


def close_as_not_found(
    repository: Any,
    name: str,
    created_at: int,
    *,
    source: str = "wallet",
    reason: str = "not_found_after_expiry",
) -> str:
    """Closes an attempt the way a pre-0.6.10 pass did when its window left the
    payment out. Returns its payment hash."""
    payment_hash = hashlib.sha256(name.encode()).hexdigest()
    saved = checkout(name, payment_hash, created_at, created_at + 600)
    saved["created_at_source"] = source
    repository.commit_attempt(PaymentInsert(name, payment_hash, saved))
    repository.record_reconciliation(
        ReconciliationTransition(payment_hash, "expired", created_at + 1_600, reason)
    )
    return payment_hash


def test_commit_then_read_back(repository: SqlPaymentRepository, clock: dict[str, int]) -> None:
    now = clock["now"]
    record = repository.commit_attempt(
        PaymentInsert("ord-1", H1, checkout("ord-1", H1, now, now + 600), client_ip="203.0.113.9")
    )
    assert record.status == "pending"
    assert record.expires_at == now + 600 and record.created_at == now
    assert record.checkout["bolt11"].startswith("lnbc")
    rows = repository.list_for_reference("ord-1")
    assert [row.payment_hash for row in rows] == [H1]
    # Idempotent for a repeated hash; another reference cannot claim it.
    assert (
        repository.commit_attempt(
            PaymentInsert("ord-1", H1, checkout("ord-1", H1, now, now + 600))
        ).payment_hash
        == H1
    )
    with pytest.raises(AttemptConflict):
        repository.commit_attempt(PaymentInsert("ord-2", H1, checkout("ord-2", H1, now, now + 600)))
    assert repository.count_attempts_from_ip("203.0.113.9", now - 3600) == 1
    assert repository.count_attempts_from_ip("203.0.113.9", now + 1) == 0
    assert repository.list_reconcilable_attempts()[0].payment_hash == H1
    assert repository.find_pending_attempt(H1) is not None
    assert repository.find_pending_attempt(H2) is None


def test_live_same_rail_conflicts_and_near_expiry_supersedes(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    now = clock["now"]
    repository.commit_attempt(PaymentInsert("ord-1", H1, checkout("ord-1", H1, now, now + 600)))
    with pytest.raises(AttemptConflict, match="already in progress"):
        repository.commit_attempt(PaymentInsert("ord-1", H2, checkout("ord-1", H2, now, now + 600)))
    # A swap attempt is another rail: allowed alongside the Lightning one.
    repository.commit_attempt(
        PaymentInsert(
            "ord-1",
            H3,
            checkout("ord-1", H3, now, now + 1800),
            swap_data=swap_data("USDT_TRON", now + 900),
        )
    )
    assert repository.list_for_reference("ord-1")[0].expires_at == now + 900  # provider expiry wins
    # Within the reuse buffer the live Lightning row is superseded, not closed.
    clock["now"] = now + 570
    repository.commit_attempt(
        PaymentInsert("ord-1", H2, checkout("ord-1", H2, now + 570, now + 1170))
    )
    by_hash = {row.payment_hash: row for row in repository.list_for_reference("ord-1")}
    assert by_hash[H1].status == "pending" and by_hash[H1].status_reason == "superseded"
    assert by_hash[H2].status == "pending"
    # swap_data never reaches repr or the public dict.
    assert "server-only" not in repr(by_hash[H3])
    assert "swap_data" not in by_hash[H3].public_dict()


def test_settlement_is_write_once_and_fulfills_first_only(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    now = clock["now"]
    repository.commit_attempt(PaymentInsert("ord-1", H1, checkout("ord-1", H1, now, now + 600)))
    repository.commit_attempt(
        PaymentInsert(
            "ord-1",
            H3,
            checkout("ord-1", H3, now, now + 1800),
            swap_data=swap_data("SOL_SOL", now + 900),
        )
    )
    fulfilled: list[PaymentSettlement] = []

    def fulfill(settlement: PaymentSettlement) -> None:
        # Backend-neutral (tests/django re-runs this contract): the SQL
        # repository's in-transaction Connection is asserted in test_app.py.
        assert settlement.reference == "ord-1"
        fulfilled.append(settlement)

    assert (
        repository.record_settlement(
            SettlementRecord(H1, now + 10, {"observed_at": now + 10}), fulfill
        )
        is True
    )
    # Replayed delivery: recorded already, never fulfilled twice.
    assert repository.record_settlement(SettlementRecord(H1, now + 10), fulfill) is False
    # A genuine second payment on a sibling attempt is recorded, not fulfilled.
    assert repository.record_settlement(SettlementRecord(H3, now + 20), fulfill) is False
    assert repository.record_settlement(SettlementRecord("f" * 64, now), fulfill) is False
    by_hash = {row.payment_hash: row for row in repository.list_for_reference("ord-1")}
    assert (
        by_hash[H1].status == "settled"
        and by_hash[H1].paid_at == now + 10
        and by_hash[H1].status_reason is None
    )
    assert by_hash[H3].status == "settled" and by_hash[H3].status_reason == "duplicate_settlement"
    assert [item.reference for item in fulfilled] == ["ord-1"]
    assert fulfilled[0].details == {"observed_at": now + 10}
    with pytest.raises(AttemptConflict, match="already paid"):
        repository.commit_attempt(PaymentInsert("ord-1", H2, checkout("ord-1", H2, now, now + 600)))
    # Terminal rows leave the reconcile set; a settled row is never overwritten.
    assert repository.list_reconcilable_attempts() == []
    repository.record_reconciliation(
        ReconciliationTransition(H1, "expired", now + 5000, "not_found_after_expiry")
    )
    assert repository.find_by_payment_hash(H1).status == "settled"  # type: ignore[union-attr]


def test_fulfill_failure_rolls_the_settlement_back(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    now = clock["now"]
    repository.commit_attempt(PaymentInsert("ord-1", H1, checkout("ord-1", H1, now, now + 600)))

    def fulfill(settlement: PaymentSettlement) -> None:
        raise RuntimeError("host fulfillment failed")

    with pytest.raises(RuntimeError):
        repository.record_settlement(SettlementRecord(H1, now + 10), fulfill)
    assert repository.find_by_payment_hash(H1).status == "pending"  # type: ignore[union-attr]
    # The next pass can deliver it.
    assert repository.record_settlement(SettlementRecord(H1, now + 10), lambda _s: None) is True


def test_record_reconciliation_only_touches_pending_rows(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    now = clock["now"]
    repository.commit_attempt(PaymentInsert("ord-1", H1, checkout("ord-1", H1, now, now + 600)))
    repository.record_reconciliation(
        ReconciliationTransition(H1, "attention", now + 2000, "unsettled_after_expiry")
    )
    row = repository.find_by_payment_hash(H1)
    assert (
        row is not None
        and row.status == "attention"
        and row.status_reason == "unsettled_after_expiry"
    )
    repository.record_reconciliation(
        ReconciliationTransition(H1, "expired", now + 3000, "not_found_after_expiry")
    )
    assert repository.find_by_payment_hash(H1).status == "attention"  # type: ignore[union-attr]
    with pytest.raises(ValueError):
        repository.record_reconciliation(ReconciliationTransition(H1, "settled", now, "nope"))


def test_reconcile_gate_is_a_durable_cas(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    now = clock["now"]
    claim = repository.claim_reconcile_gate(now=now, interval_seconds=2)
    assert claim is not None
    assert repository.claim_reconcile_gate(now=now + 1, interval_seconds=2) is None
    assert repository.claim_reconcile_gate(now=now + 2, interval_seconds=2) is None  # live lease
    scheduler = {"cursor": {"created_at": now, "payment_hash": H1}, "windows": []}
    assert repository.checkpoint_reconcile_gate(claim, scheduler, now=now + 2, release=True)
    # The interval runs from the end of the pass too, not only from its claim.
    assert repository.claim_reconcile_gate(now=now + 3, interval_seconds=2) is None
    next_claim = repository.claim_reconcile_gate(now=now + 4, interval_seconds=2)
    assert next_claim is not None and next_claim["scheduler"] == scheduler
    assert not repository.checkpoint_reconcile_gate(
        claim, {"cursor": None, "windows": []}, now=now + 4
    )
    assert not repository.checkpoint_reconcile_gate(next_claim, scheduler, now=now + 14)
    assert repository.claim_reconcile_gate(now=now + 1000, interval_seconds=2) is not None
    assert repository.claim_reconcile_gate(now=now + 880, interval_seconds=2) is not None


def test_selection_rule_over_the_rows(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    now = clock["now"]
    repository.commit_attempt(PaymentInsert("ord-1", H1, checkout("ord-1", H1, now, now + 600)))
    rows = repository.list_for_reference("ord-1")
    assert selected_for(rows, action="checkout.create", now=now).payment_hash == H1  # type: ignore[union-attr]
    assert selected_for(rows, action="swap.create", now=now, pay_in_asset="SOL_SOL") is None
    assert selected_for(rows, action="payment.check", now=now, payment_hash=H1).payment_hash == H1  # type: ignore[union-attr]
    assert selected_for(rows, action="payment.check", now=now, payment_hash=H2) is None
    assert selected_for(rows, action="swap.read", now=now) is None
    # Inside the reuse buffer the live row is not offered again.
    assert selected_for(rows, action="checkout.create", now=now + 560) is None


def test_rate_limit_window_counts_on_inserted_at(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    # The shared rate-limit-window vector: the budget windows on the immutable
    # inserted_at stamp — created_at is the wallet's clock, updated_at moves.
    vector = load_vector("rate-limit-window.json")
    assert vector["column"] == "inserted_at"
    for index, case in enumerate(vector["cases"]):
        attempt = case["attempt"]
        payment_hash = f"{index:064x}"
        reference = f"rlw-{index}"
        clock["now"] = attempt["inserted_at"]
        repository.commit_attempt(
            PaymentInsert(
                reference,
                payment_hash,
                checkout(
                    reference, payment_hash, attempt["created_at"], attempt["created_at"] + 600
                ),
                client_ip=f"198.51.100.{index}",
            )
        )
        if attempt["updated_at"] != attempt["inserted_at"]:
            # A later status transition moves updated_at only.
            repository.record_reconciliation(
                ReconciliationTransition(
                    payment_hash, "expired", attempt["updated_at"], "not_found_after_expiry"
                )
            )
        counted = (
            repository.count_attempts_from_ip(
                f"198.51.100.{index}", case["now"] - case["window_seconds"]
            )
            == 1
        )
        assert counted == case["expected"]["counted"], case["name"]


def test_schema_guard(engine: Engine) -> None:
    unmigrated = SqlPaymentRepository(
        engine, table_name="orp_missing", meta_table_name="orm_missing"
    )
    with pytest.raises(SchemaError, match="have not been migrated"):
        unmigrated.list_reconcilable_attempts()
    with pytest.raises(SchemaError, match="have not been migrated"):
        unmigrated.count_attempts_from_ip("203.0.113.9", 0)
    newer = SqlPaymentRepository(engine, table_name="orp_newer", meta_table_name="orm_newer")
    newer.create_tables()
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "UPDATE orm_newer SET value = '99' WHERE "
                    + ("`key`" if engine.dialect.name == "mysql" else "key")
                    + " = 'schema_version'"
                )
            )
        with pytest.raises(SchemaError, match="newer than this library"):
            newer.list_reconcilable_attempts()
        with pytest.raises(SchemaError, match="newer than this library"):
            newer.count_attempts_from_ip("203.0.113.9", 0)
    finally:
        with engine.begin() as connection:
            connection.execute(text("DROP TABLE IF EXISTS orp_newer"))
            connection.execute(text("DROP TABLE IF EXISTS orm_newer"))


def test_concurrent_commits_for_one_reference_serialize(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    """Two threads race to mint for one reference: exactly one row wins, the
    other is refused as the live same-rail conflict (or returns the same row on
    a repeated hash) — never two live attempts and never a driver error."""
    now = clock["now"]
    outcomes: list[str] = []
    lock = threading.Lock()
    start = threading.Barrier(8)

    def worker(index: int) -> None:
        payment_hash = f"{index + 100:064x}"
        start.wait()
        try:
            repository.commit_attempt(
                PaymentInsert(
                    "ord-race", payment_hash, checkout("ord-race", payment_hash, now, now + 600)
                )
            )
            outcome = "committed"
        except AttemptConflict:
            outcome = "conflict"
        with lock:
            outcomes.append(outcome)

    threads = [threading.Thread(target=worker, args=(index,)) for index in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)
    assert sorted(outcomes) == ["committed"] + ["conflict"] * 7
    rows = repository.list_for_reference("ord-race")
    assert len(rows) == 1 and rows[0].status == "pending"


def test_concurrent_settlement_fulfills_exactly_once(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    now = clock["now"]
    repository.commit_attempt(PaymentInsert("ord-1", H1, checkout("ord-1", H1, now, now + 600)))
    wins: list[bool] = []
    fulfilled: list[str] = []
    lock = threading.Lock()
    start = threading.Barrier(6)

    def worker() -> None:
        start.wait()
        won = repository.record_settlement(
            SettlementRecord(H1, now + 5), lambda s: fulfilled.append(s.payment_hash)
        )
        with lock:
            wins.append(won)

    threads = [threading.Thread(target=worker) for _ in range(6)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)
    assert wins.count(True) == 1 and fulfilled == [H1]


def test_sustained_concurrent_checkouts_settle_once_each(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    """Eight threads each create and settle twelve orders, so every statement
    runs many times on each pooled connection. psycopg prepares a statement on
    its fifth run, and a transaction pooler hands each transaction any server
    connection: through PgBouncer this fails with "prepared statement already
    exists" unless the engine turns preparing off, as the serverless guide says."""
    now = clock["now"]
    fulfilled: list[str] = []
    errors: list[str] = []
    lock = threading.Lock()
    start = threading.Barrier(8)

    def worker(index: int) -> None:
        start.wait()
        try:
            for order in range(12):
                reference = f"ord-{index}-{order}"
                payment_hash = f"{index * 100 + order + 1000:064x}"
                repository.commit_attempt(
                    PaymentInsert(
                        reference, payment_hash, checkout(reference, payment_hash, now, now + 600)
                    )
                )
                repository.record_settlement(
                    SettlementRecord(payment_hash, now + 5),
                    lambda s: fulfilled.append(s.payment_hash),
                )
        except Exception as error:  # noqa: BLE001 - the assertion reports every failure
            with lock:
                errors.append(f"{type(error).__name__}: {error}")

    threads = [threading.Thread(target=worker, args=(index,)) for index in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=120)
    assert errors == []
    assert len(fulfilled) == 96 and len(set(fulfilled)) == 96


def test_schema_sql_renders_per_dialect() -> None:
    for dialect in ("postgres", "sqlite", "mysql"):
        sql = payments_schema_sql(dialect)
        assert "CREATE TABLE openreceive_payments" in sql
        assert "openreceive_meta" in sql
        assert "'schema_version', '1', 0" in sql
        assert "status IN ('pending', 'settled', 'expired', 'failed', 'attention')" in sql
    assert "ON CONFLICT (key) DO NOTHING" in payments_schema_sql("postgres")
    assert "INSERT OR IGNORE" in payments_schema_sql("sqlite")
    assert "INSERT IGNORE" in payments_schema_sql("mysql")
    assert "payment_hash ~ '^[0-9a-f]{64}$'" in payments_schema_sql("postgresql")
    with pytest.raises(ValueError):
        payments_schema_sql("oracle")


def test_references_that_differ_only_by_case_are_two_orders(repository, clock) -> None:
    # MySQL and MariaDB compare a string by its column's collation, and the
    # default one ignores case: `ab3X` and `AB3x` were one reference there.
    now = clock["now"]
    repository.commit_attempt(PaymentInsert("ab3X", H1, checkout("ab3X", H1, now, now + 600)))
    # Refused as "already in progress for this reference" when the two collide.
    repository.commit_attempt(PaymentInsert("AB3x", H2, checkout("AB3x", H2, now, now + 600)))
    assert [row.payment_hash for row in repository.list_for_reference("ab3X")] == [H1]
    assert [row.payment_hash for row in repository.list_for_reference("AB3x")] == [H2]
    assert repository.list_for_reference("ab3x") == []
    # Paying one neither pays the other nor uses up its fulfillment.
    fulfilled: list[str] = []

    def record(settlement: PaymentSettlement) -> None:
        fulfilled.append(settlement.reference)

    assert repository.record_settlement(SettlementRecord(H1, now + 10), record) is True
    assert [row.status for row in repository.list_for_reference("AB3x")] == ["pending"]
    assert repository.record_settlement(SettlementRecord(H2, now + 11), record) is True
    assert fulfilled == ["ab3X", "AB3x"]


def test_a_mysql_table_on_the_default_collation_still_compares_references_exactly(
    repository: SqlPaymentRepository, engine: Engine, clock: dict[str, int]
) -> None:
    # An install made before the binary collation keeps its column: the
    # repository's own comparison is what keeps two such orders apart there.
    if engine.dialect.name != "mysql":
        pytest.skip("MySQL/MariaDB only: the other databases compare byte for byte")
    with engine.begin() as connection:
        connection.execute(
            text(
                f"ALTER TABLE {repository.tables.payments.name} MODIFY reference "
                "VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL"
            )
        )
    test_references_that_differ_only_by_case_are_two_orders(repository, clock)


def test_mysql_identity_columns_compare_byte_for_byte() -> None:
    # No database needed: the DDL a MySQL/MariaDB host runs names the binary
    # collation on the columns compared for identity, as the JS DDL does.
    mysql_sql = payments_schema_sql("mysql")
    exact = "CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"
    assert f"reference VARCHAR(255) {exact} NOT NULL" in mysql_sql
    assert f"payment_hash VARCHAR(64) {exact} NOT NULL" in mysql_sql
    assert f"`key` VARCHAR(255) {exact} NOT NULL" in mysql_sql
    for dialect in ("postgres", "sqlite"):
        sql = payments_schema_sql(dialect)
        assert "COLLATE" not in sql and "CHARACTER SET" not in sql
        assert "reference VARCHAR(255) NOT NULL" in sql


def test_mysql_meta_value_holds_a_checkpoint_past_64_kib() -> None:
    # TEXT stops at 64 KiB on MySQL; a reconcile checkpoint can reach 128 KiB.
    mysql_sql = payments_schema_sql("mysql")
    assert "value MEDIUMTEXT NOT NULL" in mysql_sql
    # The payload columns are native JSON there, larger than MEDIUMTEXT.
    assert "checkout_data JSON NOT NULL" in mysql_sql and "swap_data JSON" in mysql_sql
    for dialect in ("postgres", "sqlite"):
        assert "value TEXT NOT NULL" in payments_schema_sql(dialect)


def test_an_engine_opened_as_mariadb_gets_the_same_columns() -> None:
    # SQLAlchemy names the dialect "mariadb" for a mariadb:// URL, and a column
    # variant given for "mysql" alone is not used there: `create_tables()` on
    # such an engine made the meta value plain TEXT and left the identity
    # columns on the default collation, which ignores case.
    from sqlalchemy.dialects.mysql.mariadb import MariaDBDialect
    from sqlalchemy.schema import CreateTable

    from openreceive.storage.sql.tables import payments_tables

    dialect = MariaDBDialect()
    assert dialect.name == "mariadb"
    tables = payments_tables(dialect.name)
    payments_sql = str(CreateTable(tables.payments).compile(dialect=dialect))
    meta_sql = str(CreateTable(tables.meta).compile(dialect=dialect))
    exact = "CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"
    assert f"reference VARCHAR(255) {exact} NOT NULL" in payments_sql
    assert f"payment_hash VARCHAR(64) {exact} NOT NULL" in payments_sql
    assert f"`key` VARCHAR(255) {exact} NOT NULL" in meta_sql
    assert "value MEDIUMTEXT NOT NULL" in meta_sql


def test_a_large_reconcile_checkpoint_round_trips(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    claim = repository.claim_reconcile_gate(now=clock["now"], interval_seconds=3)
    assert claim is not None
    scheduler = dict(claim["scheduler"])
    observations = {
        f"{i:064x}": {"status": "pending", "transaction_state": None} for i in range(850)
    }
    scheduler["windows"] = [{"attempts": [], "observations": observations}]
    assert 96 * 1024 < len(json.dumps(scheduler)) < 128 * 1024
    assert repository.checkpoint_reconcile_gate(claim, scheduler, now=clock["now"], release=True)
    clock["now"] += 60
    again = repository.claim_reconcile_gate(now=clock["now"], interval_seconds=3)
    assert again is not None
    assert again["scheduler"]["windows"][0]["observations"] == observations


def test_reconciliation_uses_wallet_snapshot_deadline_and_keeps_deposit_reuse(repository, clock):
    now = clock["now"]
    repository.commit_attempt(
        PaymentInsert(
            "swap-deadline",
            H1,
            checkout("swap-deadline", H1, now, now + 1800),
            swap_data=swap_data("USDT_TRON", now + 600),
        )
    )
    assert repository.find_by_payment_hash(H1).expires_at == now + 600
    assert repository.find_pending_attempt(H1).expires_at == now + 1800
    assert repository.list_reconcilable_attempts()[0].expires_at == now + 1800
    clock["now"] = now + 560
    repository.commit_attempt(
        PaymentInsert(
            "swap-deadline",
            H2,
            checkout("swap-deadline", H2, now + 560, now + 2360),
            swap_data=swap_data("USDT_TRON", now + 1160),
        )
    )
    assert repository.find_pending_attempt(H1) is not None


def test_attention_requires_explicit_review_and_requeue_never_settles(repository, clock):
    now = clock["now"]
    repository.commit_attempt(PaymentInsert("review", H1, checkout("review", H1, now, now + 600)))
    repository.record_reconciliation(
        ReconciliationTransition(H1, "attention", now + 1500, "unsettled_after_expiry")
    )
    assert repository.find_pending_attempt(H1) is None
    assert repository.record_settlement(SettlementRecord(H1, now + 1600)) is False
    report = repository.maintenance_candidates()["candidates"]
    assert len(report) == 1 and report[0]["reason"] == "operator_attention"
    clock["now"] = now + 1700
    assert repository.requeue_reviewed_attempt(report[0], decision_id="review-42")
    assert not repository.requeue_reviewed_attempt(report[0], decision_id="review-42")
    assert repository.find_by_payment_hash(H1).status == "pending"
    assert repository.record_settlement(SettlementRecord(H1, now + 1600))
    assert repository.maintenance_candidates()["candidates"] == []


def test_early_closure_report_excludes_true_wallet_expiry_and_preserves_token(repository, clock):
    now = clock["now"]
    repository.commit_attempt(
        PaymentInsert(
            "early-close",
            H1,
            checkout("early-close", H1, now, now + 1800),
            swap_data=swap_data("USDT_TRON", now + 600),
        )
    )
    repository.record_reconciliation(
        ReconciliationTransition(H1, "expired", now + 1500, "not_found_after_expiry")
    )
    report = repository.maintenance_candidates()["candidates"]
    assert report[0]["reason"] == "early_deposit_deadline_closure"
    assert "server-only" not in str(report)
    assert repository.requeue_reviewed_attempt(report[0], decision_id="upgrade-1")
    assert (
        repository.find_by_payment_hash(H1).swap_data["provider_order"]["provider_token"]
        == "server-only"
    )
    repository.record_reconciliation(
        ReconciliationTransition(H1, "expired", now + 2700, "not_found_after_expiry")
    )
    assert repository.maintenance_candidates()["candidates"] == []


def test_terminal_transition_uses_settlement_reference_lock(repository, clock):
    now = clock["now"]
    repository.commit_attempt(
        PaymentInsert("serialize-closure", H1, checkout("serialize-closure", H1, now, now + 600))
    )
    ready, completed = threading.Event(), threading.Event()
    errors = []

    def close_attempt():
        ready.set()
        try:
            repository.record_reconciliation(
                ReconciliationTransition(H1, "attention", now, "fixture_review")
            )
        except Exception as error:
            errors.append(error)
        finally:
            completed.set()

    with repository._reference_transaction("serialize-closure"):
        worker = threading.Thread(target=close_attempt)
        worker.start()
        assert ready.wait(5)
        assert not completed.wait(0.1), (
            "terminal transition must wait for the settlement reference lock"
        )
    worker.join(timeout=10)
    assert not worker.is_alive() and not errors
    assert repository.find_by_payment_hash(H1).status == "attention"
    assert repository.record_settlement(SettlementRecord(H1, now + 1)) is False
    assert repository.find_by_payment_hash(H1).status == "attention"


def test_rescan_repair_takes_the_newest_attempts_once(repository, clock):
    now = clock["now"]
    hashes = [
        close_as_not_found(repository, f"closed-{index}", now - 86_400 + index)
        for index in range(ABSENCE_REQUEUE_LIMIT + 2)
    ]
    assert repository.absence_closures_requeued() is False
    assert repository.requeue_absence_closures(now=now) == ABSENCE_REQUEUE_LIMIT
    assert repository.absence_closures_requeued() is True
    statuses = [repository.find_by_payment_hash(payment_hash).status for payment_hash in hashes]
    # The newest are taken.
    assert statuses == ["expired", "expired"] + ["pending"] * ABSENCE_REQUEUE_LIMIT
    assert repository.find_by_payment_hash(hashes[2]).status_reason == "requeued_for_rescan"
    # Never twice.
    assert repository.requeue_absence_closures(now=now) == 0


def test_rescan_repair_that_cannot_take_a_lock_is_not_marked_done(repository, clock, monkeypatch):
    now = clock["now"]
    closed = close_as_not_found(repository, "lock-timeout", now - 86_400)

    def lock_timeout(_reference):
        raise LockTimeout("Timed out taking the OpenReceive lock for this reference.")

    with monkeypatch.context() as patch:
        patch.setattr(repository, "_reference_transaction", lock_timeout)
        with pytest.raises(LockTimeout):
            repository.requeue_absence_closures(now=now)
    # The run ended before the marker was written: a later run repairs the attempt.
    assert repository.absence_closures_requeued() is False
    assert repository.find_by_payment_hash(closed).status == "expired"
    assert repository.requeue_absence_closures(now=now) == 1
    assert repository.find_by_payment_hash(closed).status == "pending"
    assert repository.absence_closures_requeued() is True


def test_rescan_repair_skips_an_unreadable_attempt(
    repository: SqlPaymentRepository, clock: dict[str, int]
) -> None:
    now = clock["now"]
    readable = close_as_not_found(repository, "readable", now - 86_400)
    unreadable = close_as_not_found(repository, "unreadable", now - 86_400 + 5)
    payments = repository.tables.payments.name
    # SQLite takes any text; the JSON columns elsewhere take JSON that is no checkout.
    corrupt = "not json" if repository.dialect == "sqlite" else "[]"
    with repository.engine.begin() as connection:
        connection.execute(
            text(f"UPDATE {payments} SET checkout_data = :corrupt WHERE payment_hash = :hash"),
            {"corrupt": corrupt, "hash": unreadable},
        )
    assert repository.requeue_absence_closures(now=now) == 1
    assert repository.find_by_payment_hash(readable).status == "pending"  # type: ignore[union-attr]
    with repository.engine.connect() as connection:
        status = connection.execute(
            text(f"SELECT status FROM {payments} WHERE payment_hash = :hash"), {"hash": unreadable}
        ).scalar()
    assert status == "expired"
    assert repository.absence_closures_requeued() is True


def set_checkout_data(repository: Any, payment_hash: str, value: str) -> None:
    """Overwrites one row's saved checkout behind the repository's back, on
    either backend. `[]` is JSON every column type takes and no checkout."""
    if hasattr(repository, "engine"):
        payments = repository.tables.payments.name
        with repository.engine.begin() as connection:
            connection.execute(
                text(f"UPDATE {payments} SET checkout_data = :value WHERE payment_hash = :hash"),
                {"value": value, "hash": payment_hash},
            )
        return
    from django.db import connection as django_connection

    from openreceive.django.models import OpenReceivePayment

    with django_connection.cursor() as cursor:
        cursor.execute(
            f"UPDATE {OpenReceivePayment._meta.db_table} SET checkout_data = %s "
            "WHERE payment_hash = %s",
            [value, payment_hash],
        )


@pytest.mark.parametrize(
    "unreadable",
    ["[]", '{"reference": "ord-1", "bolt11": "lnbc-secret-looking-value"}'],
    ids=["not a checkout", "no wallet expiry"],
)
def test_an_unreadable_pending_row_is_passed_over_and_logged(
    repository: Any, clock: dict[str, int], caplog: pytest.LogCaptureFixture, unreadable: str
) -> None:
    # One row whose saved invoice cannot be read stopped the whole list, and
    # with it every pass: no other payment was found until someone repaired the
    # row by hand. The Go and .NET stores pass it over and log it.
    now = clock["now"]
    for index, payment_hash in enumerate((H1, H2, H3)):
        reference = f"ord-{index}"
        repository.commit_attempt(
            PaymentInsert(
                reference, payment_hash, checkout(reference, payment_hash, now + index, now + 600)
            )
        )
    set_checkout_data(repository, H2, unreadable)
    with caplog.at_level(logging.ERROR, logger="openreceive"):
        listed = repository.list_reconcilable_attempts()
    assert [attempt.payment_hash for attempt in listed] == [H1, H3]
    lines = [record.getMessage() for record in caplog.records if "unreadable_row" in record.msg]
    assert len(lines) == 1 and H2 in lines[0] and "checkout_data" in lines[0]
    # The line names the column and the payment hash, never the value.
    assert "lnbc" not in lines[0]
    # A page is short only at the ledger's tail: one with an unreadable row in
    # it is filled from the rows after it, or a batch of 200 with one such row
    # would read as the tail and the rows after it would never be checked.
    page = repository.list_reconcilable_attempts(limit=2)
    assert [attempt.payment_hash for attempt in page] == [H1, H3]
    first = repository.list_reconcilable_attempts(limit=1)
    assert [attempt.payment_hash for attempt in first] == [H1]
    after = {"created_at": first[0].created_at, "payment_hash": H1}
    assert [
        a.payment_hash for a in repository.list_reconcilable_attempts(after=after, limit=1)
    ] == [H3]
    assert (
        repository.list_reconcilable_attempts(after={"created_at": now + 2, "payment_hash": H3})
        == []
    )
    # Nothing but unreadable rows is an empty list, not an error.
    set_checkout_data(repository, H1, unreadable)
    set_checkout_data(repository, H3, unreadable)
    assert repository.list_reconcilable_attempts() == []


def test_a_failed_mysql_lock_release_does_not_replace_the_outcome(
    repository: SqlPaymentRepository,
    engine: Engine,
    clock: dict[str, int],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # MySQL/MariaDB take the per-reference lock with GET_LOCK before the
    # transaction and release it after. A release that failed (the session went
    # away) was raised from the `finally`: a committed attempt was reported as
    # a failure, and a failure of the transaction itself was replaced by the
    # release's. SQLite stands in here with the two functions scripted.
    if engine.dialect.name != "sqlite":
        pytest.skip("the lock functions are scripted on SQLite")
    released: list[str] = []

    def release(name: str) -> int:
        released.append(name)
        raise RuntimeError("MySQL server has gone away")

    @event.listens_for(engine, "connect")
    def _lock_functions(dbapi_connection: Any, _record: Any) -> None:
        dbapi_connection.create_function("GET_LOCK", 2, lambda name, timeout: 1)
        dbapi_connection.create_function("RELEASE_LOCK", 1, release)

    engine.dispose()
    monkeypatch.setattr(repository, "dialect", "mysql")
    now = clock["now"]
    # What the transaction did is the outcome.
    record = repository.commit_attempt(
        PaymentInsert("ord-1", H1, checkout("ord-1", H1, now, now + 600))
    )
    assert record.status == "pending" and len(released) == 1
    assert repository.find_by_payment_hash(H1).status == "pending"  # type: ignore[union-attr]

    # Its own error is the outcome, not the release's.
    def refuse(_settlement: PaymentSettlement) -> None:
        raise RuntimeError("host fulfillment failed")

    with pytest.raises(RuntimeError, match="host fulfillment failed"):
        repository.record_settlement(SettlementRecord(H1, now + 10), refuse)
    assert len(released) == 2
    assert repository.find_by_payment_hash(H1).status == "pending"  # type: ignore[union-attr]
    # A session whose release failed is not handed out again holding the lock.
    assert repository.record_settlement(SettlementRecord(H1, now + 10), lambda _s: None) is True
    assert len(released) == 3
