"""The shipped migration is the whole schema: it applies on sqlite (and on
Postgres when OPENRECEIVE_TEST_PGSQL_URL is set), seeds `schema_version`, and
the models it creates match it exactly (`makemigrations --check`)."""

from __future__ import annotations

from io import StringIO

import pytest
from django.core.management import call_command
from django.db import IntegrityError, connection, transaction
from django.utils import timezone

from openreceive.django.models import OpenReceiveMeta, OpenReceivePayment
from openreceive.storage.repository import PAYMENTS_SCHEMA_VERSION, SCHEMA_VERSION_KEY

pytestmark = pytest.mark.django_db(transaction=True)


def test_migration_created_both_tables_and_seeded_the_schema_version() -> None:
    # Unapply and re-apply on the live test database: the transactional
    # fixture flushes seed rows between tests, and this is also the migration
    # applying against tables that already existed once.
    call_command("migrate", "openreceive", "zero", verbosity=0)
    assert "openreceive_meta" not in set(connection.introspection.table_names())
    call_command("migrate", "openreceive", verbosity=0)
    tables = set(connection.introspection.table_names())
    assert {"openreceive_payments", "openreceive_meta"} <= tables
    marker = OpenReceiveMeta.objects.get(key=SCHEMA_VERSION_KEY)
    assert marker.value == str(PAYMENTS_SCHEMA_VERSION) and marker.rev == 0


def test_migration_0002_gives_mysql_identity_columns_the_binary_collation() -> None:
    # No MySQL needed for the statements themselves; on MySQL/MariaDB the
    # applied schema is read back too.
    import importlib

    migration = importlib.import_module("openreceive.django.migrations.0002_mysql_exact_references")
    assert migration.mysql_exact_collation_sql(lambda name: f"`{name}`") == [
        "ALTER TABLE `openreceive_payments` MODIFY `reference` varchar(255) "
        "CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL",
        "ALTER TABLE `openreceive_payments` MODIFY `payment_hash` varchar(64) "
        "CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL",
        "ALTER TABLE `openreceive_meta` MODIFY `key` varchar(255) "
        "CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL",
    ]
    if connection.vendor != "mysql":
        return
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT TABLE_NAME, COLUMN_NAME, COLLATION_NAME FROM information_schema.COLUMNS "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN "
            "('openreceive_payments', 'openreceive_meta') "
            "AND COLUMN_NAME IN ('reference', 'payment_hash', 'key')"
        )
        collations = {(table, column): collation for table, column, collation in cursor.fetchall()}
    assert collations == {
        ("openreceive_payments", "reference"): "utf8mb4_bin",
        ("openreceive_payments", "payment_hash"): "utf8mb4_bin",
        ("openreceive_meta", "key"): "utf8mb4_bin",
    }


def test_models_and_migration_agree() -> None:
    out = StringIO()
    call_command("makemigrations", "openreceive", check=True, dry_run=True, stdout=out)
    assert "No changes detected" in out.getvalue()


def test_check_constraints_are_enforced_by_the_database() -> None:
    stamp = timezone.now()
    row = {
        "reference": "ord-1",
        "payment_hash": "a" * 64,
        "expires_at": stamp,
        "checkout_data": {},
        "inserted_at": stamp,
        "created_at": stamp,
        "updated_at": stamp,
    }
    with pytest.raises(IntegrityError), transaction.atomic():
        OpenReceivePayment.objects.create(**{**row, "status": "bogus"})
    with pytest.raises(IntegrityError), transaction.atomic():
        OpenReceivePayment.objects.create(**{**row, "payment_hash": "A" * 64})
    created = OpenReceivePayment.objects.create(**row)
    assert "swap_data" not in repr(created) and created.status == "pending"
