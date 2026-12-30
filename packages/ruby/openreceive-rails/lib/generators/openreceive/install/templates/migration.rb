# frozen_string_literal: true

# Both engine-owned tables, in one migration: the payment attempts and the
# durable reconcile gate they share. Same host database, never a second one.
#
<%= fulfillment_note("# ") %>
class CreateOpenReceiveTables < ActiveRecord::Migration[<%= migration_version %>]
  def change
<% if mysql_adapter? -%>
    # MySQL and MariaDB compare text by the table's collation, and their
    # default one ignores case: the orders "ab3X" and "AB3x" would be one
    # reference. utf8mb4_bin compares exact bytes, as Postgres and SQLite do.
    create_table :openreceive_payments, charset: "utf8mb4", collation: "utf8mb4_bin" do |t|
<% else -%>
    create_table :openreceive_payments do |t|
<% end -%>
      # Your order id, as you passed it.
      t.string :reference, null: false
      t.string :payment_hash, null: false, limit: 64
      # Attempt lifecycle: pending | settled | expired | failed | attention.
      t.string :status, null: false, default: "pending"
      # Operator-facing detail for the current status (e.g. "superseded").
      t.string :status_reason
      t.datetime :paid_at
      t.datetime :expires_at, null: false
      # Safe checkout response used for retry without another wallet call.
      t.json :checkout_data, null: false
      # Server-only provider recovery data. Never return or log this column.
      t.json :swap_data
      # Client IP captured at invoice creation; backs optional per-IP rate limiting.
      t.string :client_ip
      # Immutable local-clock stamp the rate limiter windows on. created_at is
      # the wallet-reported invoice time (a skewed wallet clock would move the
      # window) and updated_at moves on every status transition (which would
      # re-enter an old attempt into the current window).
      t.datetime :inserted_at, null: false
      t.timestamps
<% if mysql_adapter? -%>

      # MySQL and MariaDB do not roll a failed migration back. The indexes and
      # the checks are therefore part of the CREATE TABLE statement: the table
      # is made whole, or not at all.
      t.index :payment_hash, unique: true
      t.index [:reference, :created_at]
      t.index [:status, :created_at]
      t.index [:client_ip, :inserted_at]

      # Database-level backstops for the two invariants the engines enforce in
      # code, mirroring the JS paymentsSchemaSql. There is deliberately NO
      # uniqueness constraint over live attempts: liveness is time-dependent,
      # so any such index would reject legitimate reminting.
      t.check_constraint "status IN ('pending', 'settled', 'expired', 'failed', 'attention')",
                         name: "openreceive_payments_status_check"
      # `(?-i)` keeps the match case-sensitive whatever the collation, in a
      # form MySQL 8 and MariaDB both read.
      t.check_constraint "payment_hash REGEXP '(?-i)^[0-9a-f]{64}$'",
                         name: "openreceive_payments_payment_hash_check"
<% end -%>
    end
<% unless mysql_adapter? -%>

    add_index :openreceive_payments, :payment_hash, unique: true
    add_index :openreceive_payments, [:reference, :created_at]
    add_index :openreceive_payments, [:status, :created_at]
    add_index :openreceive_payments, [:client_ip, :inserted_at]
<% end -%>

    # Engine-owned key/value/rev rows: the durable reconcile gate every worker
    # on this database shares, so settlement scans piggybacking on requests
    # collapse to one real wallet call per interval. Same host database as
    # openreceive_payments, never a second one.
<% if mysql_adapter? -%>
    create_table :openreceive_meta, id: false, charset: "utf8mb4", collation: "utf8mb4_bin" do |t|
<% else -%>
    create_table :openreceive_meta, id: false do |t|
<% end -%>
      t.string :key, null: false, primary_key: true
      # The reconcile checkpoint may reach 128 KiB. On MySQL a plain text
      # column holds only 64 KiB, so this limit makes it MEDIUMTEXT (16 MiB);
      # Postgres and SQLite text columns are unbounded either way.
      t.text :value, null: false, limit: 16_777_215
      t.bigint :rev, null: false, default: 0
    end
<% unless mysql_adapter? -%>

    # Database-level backstops for the two invariants the engines enforce in
    # code, mirroring the JS paymentsSchemaSql. There is deliberately
    # NO uniqueness constraint over live attempts: liveness is time-dependent
    # (a superseded row stays pending with a future expires_at, and an expired
    # row stays pending until a wallet scan closes it), so any such index would
    # reject legitimate reminting.
    add_check_constraint :openreceive_payments,
                         "status IN ('pending', 'settled', 'expired', 'failed', 'attention')",
                         name: "openreceive_payments_status_check"
    hash_check =
<%= payment_hash_check_sql %>
    add_check_constraint :openreceive_payments, hash_check,
                         name: "openreceive_payments_payment_hash_check"
<% end -%>

    # Which schema generation is installed. The engine refuses to run against a
    # generation newer than the library it is linked with.
    reversible do |direction|
      direction.up do
<% if mysql_adapter? -%>
        execute(<<~SQL.squish)
          INSERT IGNORE INTO openreceive_meta (`key`, value, rev)
          VALUES ('schema_version', '<%= schema_version %>', 0)
        SQL
<% else -%>
        execute(<<~SQL.squish)
          INSERT INTO openreceive_meta (key, value, rev)
          VALUES ('schema_version', '<%= schema_version %>', 0)
          ON CONFLICT (key) DO NOTHING
        SQL
<% end -%>
      end
    end
  end
end
