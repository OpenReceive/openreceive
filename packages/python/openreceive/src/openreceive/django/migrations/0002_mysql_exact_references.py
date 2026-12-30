"""MySQL and MariaDB only: the identity columns compare byte for byte.

Django creates a `CharField` with the database's default collation, and the
MySQL/MariaDB default ignores case and accents: orders `ab3X` and `AB3x` were
one reference there, while PostgreSQL, SQLite and the JS repository (whose DDL
makes the table `utf8mb4_bin`) keep them apart. This gives `reference`,
`payment_hash` and the meta table's `key` the binary collation. Indexes, the
UNIQUE and PRIMARY KEY constraints and every row stay as they are; each table
is rebuilt once. Other databases are left untouched, and so is the model
state: a `db_collation` on the field would name a collation that PostgreSQL
and SQLite do not have.

The repository also compares the reference in code, so a project that
upgrades the package before it runs `migrate` is already exact.
"""

from __future__ import annotations

from typing import Any

from django.db import migrations

MYSQL_EXACT_COLLATION = "utf8mb4_bin"

# (table, column, column type as migration 0001 created it)
MYSQL_EXACT_COLUMNS = (
    ("openreceive_payments", "reference", "varchar(255)"),
    ("openreceive_payments", "payment_hash", "varchar(64)"),
    ("openreceive_meta", "key", "varchar(255)"),
)


def mysql_exact_collation_sql(quote_name: Any) -> list[str]:
    """One ALTER per column, as the migration runs them on MySQL/MariaDB."""
    return [
        f"ALTER TABLE {quote_name(table)} MODIFY {quote_name(column)} {column_type} "
        f"CHARACTER SET utf8mb4 COLLATE {MYSQL_EXACT_COLLATION} NOT NULL"
        for table, column, column_type in MYSQL_EXACT_COLUMNS
    ]


def compare_references_exactly(apps: Any, schema_editor: Any) -> None:
    if schema_editor.connection.vendor != "mysql":
        return
    for statement in mysql_exact_collation_sql(schema_editor.quote_name):
        schema_editor.execute(statement)


class Migration(migrations.Migration):
    dependencies = [("openreceive", "0001_initial")]

    operations = [
        # Nothing to undo: the binary collation is also correct for 0001's schema.
        # Not atomic: MySQL cannot roll DDL back, and Django refuses an ALTER
        # inside the transaction it would otherwise open around this step.
        migrations.RunPython(compare_references_exactly, migrations.RunPython.noop, atomic=False),
    ]
