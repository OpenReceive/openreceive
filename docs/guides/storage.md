# Payment storage

Your application owns orders. The library owns the `openreceive_payments`
rows, and those rows live in your database.

OpenReceive never owns orders, users, prices, or fulfillment. It never needs a
separate database, Redis, or migration runner. You run the migration with your
own tools and pass the library a database handle (`db`). The library owns:

- the schema
- locking per reference
- write-once settlement
- the reconciliation state machine

## Schema

`npx openreceive scaffold payments` (or the Rails install generator) writes
the migration. Keep every column it creates:

```text
openreceive_payments
  id             primary key
  reference      required, indexed; many attempts per reference
  payment_hash   required, unique, 64 lowercase hex
  status         pending | settled | expired | failed | attention
  status_reason  nullable operator-facing detail
  paid_at        nullable, write-once
  expires_at     required payer instruction/reuse deadline
  created_at     required wallet creation time or host fallback
  updated_at     required
  inserted_at    required, stamped once
  checkout_data  required payer-safe JSON (bolt11, amount, timestamps)
  swap_data      nullable, server-only provider credential
  client_ip      nullable, captured at invoice creation
```

The same migration also creates `openreceive_meta`. Leave that table in place.
Every instance of your app shares it. It holds:

- the versioned reconcile gate
- bounded scan progress
- audit entries for explicit operator repairs

`checkout_data` lets a page reload serve the same invoice again without
another wallet call. The invoice expiry stored there is the reconciliation
deadline. The swap deposit expiry only controls reuse and display. The snapshot
also records whether the creation time came from the wallet. That way, legacy
or host-supplied timestamps cannot narrow the history the library checks.
Never serialize or log `swap_data`.

SQL you write in `onPaid` goes to your driver unchanged. Use `?` on SQLite and
MySQL, and `$1` on Postgres.

`client_ip` supports the opt-in [rate limiter](rate-limiting.md). Treat it as
request-log metadata covered by your privacy policy.

## Attempt state machine

| Status      | Meaning |
| ----------- | --- |
| `pending`   | Live, or waiting for reconciliation |
| `settled`   | Payment verified by the wallet. Never overwritten |
| `expired`   | Closed unpaid |
| `failed`    | The wallet reported the invoice failed |
| `attention` | Needs an operator. Show this internally, never to the payer |

Only `pending` attempts are reconciled. Each attempt can be settled only once.
`onPaid` runs only for the first settled attempt on a reference. If the payer
also pays a sibling invoice, that second payment is recorded but never
fulfills the order again.

Your server clock alone never closes an unpaid attempt. The library waits for a
complete wallet scan that covers the attempt. That scan must run at or after
the saved wallet invoice expiry plus the 900-second observation grace. A
resumed or truncated scan can find a settlement, but it cannot prove that no
payment arrived.

## Live attempts

An order has one live payment session. Inside that session there is at most one
live attempt per rail or asset, so the payer can switch payment methods. Your
application never deals with those terms. To your app, an order is either
unpaid or paid.

One row holds at most one provider swap order. A swap retry creates a new row.

## MySQL and MariaDB

Node apps on MySQL ≥ 8.0.16 or MariaDB ≥ 10.2.7 pass a mysql2 `Pool` as `db`,
or an ORM factory with `"mysql"` ([Node ORM recipes](node-orms.md)). CI runs
MySQL 8.4 and MariaDB 11.8. The tables must be InnoDB.
`npx openreceive scaffold payments --dialect mysql` writes them with a binary
collation. The library compares references exactly, so a table your ORM made
with a case-insensitive collation still keeps `Order-1` and `order-1` apart.

The library locks each order with a row in `openreceive_meta`, held until its
transaction commits. It does not use `GET_LOCK`, which Vitess databases such as
PlanetScale restrict. OpenReceive has not been tested on a Vitess database.

MySQL has no `RETURNING` on `UPDATE`. In `onPaid`, run your guarded `UPDATE`,
then `SELECT ROW_COUNT() AS claimed` through the same `query`.

### Upgrading an older MySQL install

Tables made before 0.6.8 by the Rails, SQLAlchemy, PHP or .NET engine have
`TEXT` columns, which MySQL and MariaDB cap at 64 KiB. A reconcile checkpoint
may reach 128 KiB, and a strict-mode server refuses that write. New installs
get `MEDIUMTEXT`. An existing install keeps `TEXT` until you change it, so run
this once. It is safe to run again.

Rails and SQLAlchemy (FastAPI, Flask):

```sql
ALTER TABLE openreceive_meta MODIFY value MEDIUMTEXT NOT NULL;
```

PHP (Laravel, Symfony, Sylius, Shopware, WordPress, PrestaShop, HikaShop,
FOSSBilling, Paymenter) and ASP.NET Core, with your platform's table prefix
(`wp_` on WordPress):

```sql
ALTER TABLE openreceive_payments
  MODIFY checkout_data MEDIUMTEXT NOT NULL,
  MODIFY swap_data MEDIUMTEXT NULL;
ALTER TABLE openreceive_meta MODIFY value MEDIUMTEXT NOT NULL;
```

Nothing to do on Postgres or SQLite, with the Node or Go engine, or with the
Django ORM. Magento applies the change on `bin/magento setup:upgrade`, and
nopCommerce when the plugin updates.

### References that differ only by case

On MySQL and MariaDB a column compares text without regard to case unless it
is told otherwise, so orders `ab3X` and `AB3x` were one order to the Rails and
Python engines. New installs make the tables compare byte for byte, as the
Node and Go engines always did. An existing install needs one step:

- Django: `python manage.py migrate openreceive`.
- SQLAlchemy (FastAPI, Flask): the engine already compares exactly. To match
  a new install, run:

  ```sql
  ALTER TABLE openreceive_payments
    MODIFY reference VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    MODIFY payment_hash VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL;
  ALTER TABLE openreceive_meta
    MODIFY `key` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL;
  ```

- Rails:

  ```sql
  ALTER TABLE openreceive_payments CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
  ALTER TABLE openreceive_meta CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
  ```

A Rails app on MariaDB whose install migration stopped at `REGEXP_LIKE`
(0.6.19 or earlier) has both tables without the payment hash check and the
schema row. Add them, then record the migration as run:

```sql
ALTER TABLE openreceive_payments ADD CONSTRAINT openreceive_payments_payment_hash_check
  CHECK (payment_hash REGEXP '(?-i)^[0-9a-f]{64}$');
INSERT IGNORE INTO openreceive_meta (`key`, value, rev) VALUES ('schema_version', '1', 0);
```

## Supabase over HTTPS

A server that cannot open a Postgres connection to Supabase, such as a
Cloudflare Worker, keeps the same two tables in Supabase and reaches them
over Supabase's HTTPS API: pass `supabase: { url, key }` instead of `db`.
`openreceive scaffold payments --supabase` writes the migration, which also
holds the SQL functions that lock each reference while they write.
Fulfillment is your SQL function `openreceive_on_paid`, run inside the
settlement transaction, instead of `onPaid`. See
[Supabase over HTTPS](supabase.md#supabase-over-https).

## Escape hatch

If no supported `db` handle can reach your storage, implement
`PaymentRepository` and pass it as `payments` instead of `db`. You then own:

- commit locking
- the first-settlement claim
- reconciliation transitions
- the atomic `recordSettlementWithFulfillment` callback transaction
- durable `findByPaymentHash` acknowledgment
- lease-based `claimReconcileGate` / `checkpointReconcileGate` progress (or
  pass `opportunisticReconcile: false`)

See the [upgrade and reviewed repair procedure](payment-safety-upgrade.md).

This is the advanced path, not the quickstart. See
[Node ORM recipes](node-orms.md) and the interface in `@openreceive/http`.

Rails applications get the migration from
`bin/rails generate openreceive:install`. The engine owns the
`OpenReceivePayment` model. See the [Rails quickstart](quickstart-rails.md).

Python hosts get the same two tables in the same shape: datetime columns, JSON,
and snake_case. This is the Rails schema, not the JS one, so each table still
has one engine shape. Django ships the tables as a migration inside the
`openreceive.django` app (`manage.py migrate`). It includes the ORM-backed
repository and the same per-reference lock, done per backend:

- PostgreSQL: `pg_advisory_xact_lock(hashtextextended(reference, 8210223))`
- MySQL: `GET_LOCK` around the transaction
- SQLite: the transaction boundary. Give a SQLite database
  `OPTIONS = {"transaction_mode": "IMMEDIATE"}` so concurrent commits wait in
  line instead of failing.

FastAPI, Flask and plain WSGI hosts render the same DDL with
`openreceive scaffold payments --alembic` or `--sql`. See the
[Django quickstart](quickstart-django.md) and the
[FastAPI quickstart](quickstart-fastapi.md).

PHP hosts render the same two tables, again in the Rails shape, with
`OpenReceive\Storage\PaymentsSchema::statements($dialect)`. The dialect is
`pgsql`, `mysql` or `sqlite`. Run the statements through your own migration
tool. `PaymentsSchema::dropStatements()` is the `down()`. For a script,
`PaymentsSchema::migrate($db)` does it in one call. The repository is
`SqlPaymentRepository` over `PdoConnection`. It uses the same lock per dialect:
`pg_advisory_xact_lock`, `GET_LOCK` released in `finally`, and
`BEGIN IMMEDIATE` plus `PDO::ATTR_TIMEOUT` on SQLite. It never selects
`swap_data` into a public array. The engine refuses to serve a database whose
`openreceive_meta` names a NEWER schema version than the installed package.
See the [PHP quickstart](quickstart-php.md).

### .NET hosts

ASP.NET Core and nopCommerce render the same two tables with
`PaymentsSchema.Statements(dialect)` (`SqlDialect.Postgres`, `MySql`,
`Sqlite` or `SqlServer`); `PaymentsSchema.DropStatements` is the `Down`. Each
dialect serializes a reference's commits and settlement its own way:

| Database | Driver | Per-reference lock |
| --- | --- | --- |
| PostgreSQL | `Npgsql` | `pg_advisory_xact_lock`, released with the transaction |
| MySQL 8 / MariaDB | `MySqlConnector` | `GET_LOCK` around the transaction |
| SQLite | `Microsoft.Data.Sqlite` | `BEGIN IMMEDIATE` (one writer at a time) |
| SQL Server / Azure SQL | `Microsoft.Data.SqlClient` | `sp_getapplock` owned by the transaction |

The `payment_hash` unique index is the backstop on every dialect. SQL Server
identity columns use the binary collation `Latin1_General_100_BIN2`. SQLite
suits one server (with `PRAGMA journal_mode=WAL`).

`settlement.Session` is the engine's open connection (`Connection`) and
transaction (`Transaction`). An EF Core `DbContext` joins them with
`SetDbConnection` and `UseTransactionAsync` before its first query; register it
with `AddDbContext`, not `AddDbContextPool`, and open no transaction of your
own. Without EF Core, write through the session directly: its `ExecuteAsync`,
`QueryAsync` and `CreateCommand` take `?` placeholders on every dialect:

```csharp
var claimed = await settlement.Session!.ExecuteAsync(
    "UPDATE orders SET state = 'paid', paid_at = ? WHERE id = ? AND state = 'awaiting_payment'",
    new object?[] { settlement.PaidAt, settlement.Reference },
    cancellationToken);
```

`PaidAt` is Unix seconds. `SaveChangesAsync` works too once the context has
joined: if your entity owns the transition, read the order with a row lock
(`FromSql` with `FOR UPDATE`, or `WITH (UPDLOCK, ROWLOCK)` on SQL Server;
SQLite already holds its one write lock), change it, and save inside that
transaction. See the [ASP.NET Core quickstart](quickstart-aspnetcore.md).

### Go hosts

The Go module has the same two tables in the Node shape: text columns and Unix
seconds. Copy the file for your database from
[`packages/go/migrations`](../../packages/go/migrations) into your own
migrations, or render the statements with
`openreceive.Migration(dialect, paymentsTable, metaTable)`. Every change to an
order's attempts is one transaction that takes that order's lock first:

| Database | Per-reference lock |
| --- | --- |
| PostgreSQL | `pg_advisory_xact_lock`, released with the transaction |
| MySQL 8, MariaDB | a row in `openreceive_meta`, locked until the commit |
| SQLite | `BEGIN IMMEDIATE` (one writer at a time) |

No transaction is open while the engine waits for the wallet or a provider, so
a pool of one connection is enough. PostgreSQL transactions run at
`READ COMMITTED` whatever the server's default, and MySQL's at the server's
own. On SQLite use WAL mode and `synchronous(FULL)`, and keep the file on a
local disk of one machine.

`OnPaid` and `OnIssued` get that transaction as an `openreceive.Tx`: the four
`…Context` methods of `*sql.Tx`, without `Commit` and `Rollback`. Write with
your driver's own placeholders, `$1` on PostgreSQL and `?` elsewhere. There is
no interface for a repository of your own: any `database/sql` driver for these
databases works. See the [Go quickstart](quickstart-go.md).
