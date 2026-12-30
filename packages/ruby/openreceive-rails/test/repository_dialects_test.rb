# frozen_string_literal: true

require "minitest/autorun"
require "uri"
require "json"
require "active_record"
require "openreceive/rails"

# Real DB acceptance: independent connections must serialize the reference and
# gate. Each lane owns its isolated test database/schema, never the host ledger.
#
# One server per variable, each skipped when unset: OPENRECEIVE_TEST_PGSQL_URL,
# OPENRECEIVE_TEST_MYSQL_URL and OPENRECEIVE_TEST_MARIADB_URL (a mysql:// URL as
# well: MariaDB is reached through the same adapter, and is its own lane because
# it reads SQL that MySQL does not, and the other way round).
class RepositoryDialectsTest < Minitest::Test
  %w[PGSQL MYSQL MARIADB].each do |dialect|
    define_method("test_#{dialect.downcase}_transaction_and_gate_contract") do
      url = ENV["OPENRECEIVE_TEST_#{dialect}_URL"]
      skip "OPENRECEIVE_TEST_#{dialect}_URL not configured" if url.to_s.empty?
      parsed = URI.parse(url.sub("mysql+pymysql:", "mysql:"))
      name = "openreceive_ruby_#{Process.pid}_#{dialect.downcase}"
      options = { adapter: dialect == "PGSQL" ? "postgresql" : "mysql2", host: parsed.host, port: parsed.port,
        username: parsed.user, password: parsed.password, database: parsed.path.delete_prefix("/"), pool: 8 }
      ActiveRecord::Base.establish_connection(options)
      admin = ActiveRecord::Base.connection
      if dialect == "PGSQL"
        admin.execute("CREATE SCHEMA #{name}")
        options[:schema_search_path] = name
      else
        admin.execute("CREATE DATABASE #{name}")
        options[:database] = name
      end
      begin
        ActiveRecord::Base.establish_connection(options)
        ActiveRecord::Schema.verbose = false
        ActiveRecord::Schema.define do
          create_table :openreceive_payments do |t|
            t.string :reference, null: false
            t.string :payment_hash, null: false, limit: 64
            t.string :status, null: false
            t.string :status_reason
            t.datetime :paid_at
            t.datetime :expires_at, null: false
            t.json :checkout_data, null: false
            t.json :swap_data
            t.string :client_ip
            t.datetime :inserted_at, null: false
            t.timestamps
          end
          add_index :openreceive_payments, :payment_hash, unique: true
          create_table :openreceive_meta, id: false, primary_key: :key do |t|
            t.string :key, primary_key: true
            t.text :value, null: false, limit: 16_777_215
            t.bigint :rev, default: 0, null: false
          end
          create_table :entitlements, id: false do |t|
            t.string :reference, primary_key: true
          end
        end
        require_relative "../app/models/open_receive_meta"
        require_relative "../app/models/open_receive_payment"
        OpenReceiveMeta.reset_column_information
        OpenReceivePayment.reset_column_information
        OpenReceiveMeta.instance_variable_set(:@schema_version_checked, false)
        now = Time.now.to_i
        hash = "1" * 64
        checkout = { "reference" => "one", "payment_hash" => hash, "created_at" => now, "expires_at" => now + 1800, "amount_msats" => 1000, "bolt11" => "lnbcfixture" }
        OpenReceivePayment.commit_attempt!(reference: "one", payment_hash: hash, checkout: checkout)
        unless dialect == "PGSQL"
          ActiveRecord::Base.transaction do
            error = assert_raises(RuntimeError) do
              OpenReceivePayment.mark_paid_once!(payment_hash: hash, paid_at: now + 1)
            end
            assert_match(/outermost transaction/, error.message)
          end
          assert_equal "pending", OpenReceivePayment.find_by!(payment_hash: hash).status
        end
        transition_thread = nil
        OpenReceivePayment.with_reference_lock("one") do
          ready = Queue.new
          transition_thread = Thread.new do
            ActiveRecord::Base.connection_pool.with_connection do
              ready << true
              OpenReceivePayment.record_reconciliation!(payment_hash: hash, status: "attention", observed_at: now, reason: "fixture_review")
            end
          end
          ready.pop
          assert_nil transition_thread.join(0.1), "terminal transition must wait for the same reference lock"
        end
        transition_thread.join
        assert_equal "attention", OpenReceivePayment.find_by!(payment_hash: hash).status
        assert_nil OpenReceivePayment.mark_paid_once!(payment_hash: "f" * 64, paid_at: now)
        OpenReceivePayment.find_by!(payment_hash: hash).update!(status: "pending", status_reason: nil)
        assert_raises(RuntimeError) do
          OpenReceivePayment.mark_paid_once!(payment_hash: hash, paid_at: now + 1) { raise "rollback" }
        end
        assert_equal "pending", OpenReceivePayment.find_by!(payment_hash: hash).status
        errors = Queue.new
        workers = 4.times.map do
          Thread.new do
            ActiveRecord::Base.connection_pool.with_connection do |connection|
              OpenReceivePayment.mark_paid_once!(payment_hash: hash, paid_at: now + 2) do
                connection.execute("INSERT INTO entitlements (reference) VALUES ('one')")
              end
            rescue StandardError => e
              errors << e
            end
          end
        end
        workers.each(&:join)
        raise errors.pop unless errors.empty?
        assert_equal 1, ActiveRecord::Base.connection.select_value("SELECT COUNT(*) FROM entitlements").to_i
        assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: hash).status
        claims = Queue.new
        workers = 4.times.map do
          Thread.new do
            ActiveRecord::Base.connection_pool.with_connection do
              claims << OpenReceiveMeta.claim_reconcile_gate(now: now, interval_seconds: 2)
            end
          end
        end
        workers.each(&:join)
        won = 4.times.map { claims.pop }.compact
        assert_equal 1, won.length
        newer = OpenReceiveMeta.claim_reconcile_gate(now: now + 11, interval_seconds: 2)
        refute_nil newer
        refute OpenReceiveMeta.checkpoint_reconcile_gate(won.first, won.first.fetch("scheduler"), now: now + 11)
        # The one-time repair (issue #210): workers that run it at the same time
        # put a wallet-timed attempt closed as not found back to pending once.
        closed = { "wallet" => "2" * 64, "host" => "3" * 64 }
        closed.each do |source, closed_hash|
          OpenReceivePayment.commit_attempt!(reference: "closed-#{source}", payment_hash: closed_hash,
            checkout: checkout.merge("reference" => "closed-#{source}", "payment_hash" => closed_hash,
              "created_at" => now - 3600, "expires_at" => now - 3000, "created_at_source" => source))
          OpenReceivePayment.record_reconciliation!(payment_hash: closed_hash, status: "expired", observed_at: now - 2000, reason: "not_found_after_expiry")
        end
        refute OpenReceivePayment.absence_closures_requeued?
        requeued = Queue.new
        workers = 4.times.map do
          Thread.new do
            ActiveRecord::Base.connection_pool.with_connection do
              requeued << OpenReceivePayment.requeue_absence_closures!(now: now)
            rescue StandardError => e
              errors << e
            end
          end
        end
        workers.each(&:join)
        raise errors.pop unless errors.empty?
        assert_equal 1, requeued.size.times.sum { requeued.pop }
        assert OpenReceivePayment.absence_closures_requeued?
        assert_equal %w[pending requeued_for_rescan], OpenReceivePayment.find_by!(payment_hash: closed.fetch("wallet")).attributes.values_at("status", "status_reason")
        assert_equal %w[expired not_found_after_expiry], OpenReceivePayment.find_by!(payment_hash: closed.fetch("host")).attributes.values_at("status", "status_reason")
        assert_equal 0, OpenReceivePayment.requeue_absence_closures!(now: now)
        assert_equal 1, OpenReceiveMeta.where(key: OpenReceivePayment::ABSENCE_REQUEUE_KEY).count
      ensure
        ActiveRecord::Base.establish_connection(options.merge(database: parsed.path.delete_prefix("/"), schema_search_path: "public"))
        ActiveRecord::Base.connection.execute(dialect == "PGSQL" ? "DROP SCHEMA #{name} CASCADE" : "DROP DATABASE #{name}")
        ActiveRecord::Base.connection_pool.disconnect!
      end
    end

    # The install generator's own migration, rendered for this adapter and
    # run: a reconcile checkpoint at its 128 KiB cap must fit in
    # openreceive_meta.value. A plain text column on MySQL holds 64 KiB, and a
    # strict-mode server refuses the write with "Data too long".
    define_method("test_#{dialect.downcase}_generated_migration_holds_a_full_checkpoint") do
      with_generated_migration(dialect, "migration") do |connection, _statements|
        value = "x" * (128 * 1024)
        connection.execute(
          "INSERT INTO openreceive_meta (#{connection.quote_column_name('key')}, value, rev) " \
          "VALUES ('checkpoint', #{connection.quote(value)}, 0)"
        )
        stored = connection.select_value(
          "SELECT value FROM openreceive_meta WHERE #{connection.quote_column_name('key')} = 'checkpoint'"
        )
        assert_equal value.bytesize, stored.bytesize
        unless dialect == "PGSQL"
          type = connection.select_value(
            "SELECT DATA_TYPE FROM information_schema.COLUMNS " \
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'openreceive_meta' AND COLUMN_NAME = 'value'"
          )
          assert_equal "mediumtext", type
        end
      end
    end

    # The same migration, for what it must leave behind on every server: both
    # tables, their indexes, the two checks and the schema version. The
    # payment-hash check was once written with REGEXP_LIKE, which MariaDB does
    # not have: the migration stopped there, with the tables made and
    # unchecked, because MySQL and MariaDB do not roll DDL back.
    define_method("test_#{dialect.downcase}_generated_migration_makes_checked_tables") do
      with_generated_migration(dialect, "checks") do |connection, statements|
        unless dialect == "PGSQL"
          # Each table is one statement, so a statement the server refuses
          # leaves no table without its indexes and checks.
          assert_empty statements.grep(/\A\s*(?:ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX)\b/i)
          assert_equal 2, statements.grep(/\A\s*CREATE\s+TABLE\b/i).length
          tables = connection.select_rows(
            "SELECT TABLE_NAME, ENGINE, TABLE_COLLATION FROM information_schema.TABLES " \
            "WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME"
          )
          assert_equal [%w[openreceive_meta InnoDB utf8mb4_bin], %w[openreceive_payments InnoDB utf8mb4_bin]], tables
        end
        assert connection.index_exists?(:openreceive_payments, :payment_hash, unique: true)
        assert connection.index_exists?(:openreceive_payments, [:reference, :created_at])
        assert connection.index_exists?(:openreceive_payments, [:status, :created_at])
        assert connection.index_exists?(:openreceive_payments, [:client_ip, :inserted_at])
        assert_equal OpenReceive::Server::PAYMENTS_SCHEMA_VERSION.to_s, connection.select_value(
          "SELECT value FROM openreceive_meta WHERE #{connection.quote_column_name('key')} = 'schema_version'"
        ).to_s

        insert = lambda do |payment_hash, status|
          connection.execute(<<~SQL.squish)
            INSERT INTO openreceive_payments
              (reference, payment_hash, status, expires_at, checkout_data, inserted_at, created_at, updated_at)
            VALUES
              ('checked', '#{payment_hash}', '#{status}', '2099-01-01', '{}', '2099-01-01', '2099-01-01', '2099-01-01')
          SQL
        end
        insert.call("c" * 64, "pending")
        # Uppercase hex too: the check is case-sensitive whatever the collation.
        ["z" * 64, "C" * 64, "c" * 63].each do |payment_hash|
          assert_raises(ActiveRecord::StatementInvalid) { insert.call(payment_hash, "pending") }
        end
        assert_raises(ActiveRecord::StatementInvalid) { insert.call("d" * 64, "paid") }
      end
    end

    # References are compared byte for byte. The default collation of MySQL and
    # MariaDB ignores case, so the orders "ab3X" and "AB3x" were one reference
    # there: paying the first made the second "already paid".
    define_method("test_#{dialect.downcase}_references_that_differ_only_in_case_are_two_orders") do
      with_generated_migration(dialect, "case") do |_connection, _statements|
        require_relative "../app/models/open_receive_meta"
        require_relative "../app/models/open_receive_payment"
        OpenReceiveMeta.reset_column_information
        OpenReceivePayment.reset_column_information
        OpenReceiveMeta.instance_variable_set(:@schema_version_checked, false)
        now = Time.now.to_i
        commit = lambda do |reference, payment_hash|
          OpenReceivePayment.commit_attempt!(
            reference: reference, payment_hash: payment_hash,
            checkout: { "reference" => reference, "payment_hash" => payment_hash, "created_at" => now,
                        "expires_at" => now + 1800, "amount_msats" => 1000, "bolt11" => "lnbcfixture" }
          )
        end
        commit.call("ab3X", "1" * 64)
        fulfilled = []
        OpenReceivePayment.mark_paid_once!(payment_hash: "1" * 64, paid_at: now) { |payment| fulfilled << payment.reference }

        assert_nil OpenReceivePayment.selected_for(reference: "AB3x", action: "checkout.create")
        commit.call("AB3x", "2" * 64)
        assert_equal ["1" * 64], OpenReceivePayment.where(reference: "ab3X").pluck(:payment_hash)
        assert_equal %w[pending], OpenReceivePayment.where(reference: "AB3x").pluck(:status)
        OpenReceivePayment.mark_paid_once!(payment_hash: "2" * 64, paid_at: now) { |payment| fulfilled << payment.reference }
        assert_equal %w[ab3X AB3x], fulfilled
        assert_nil OpenReceivePayment.find_by!(payment_hash: "2" * 64).status_reason
      end
    end
  end

  private

  # Runs the install generator's migration, rendered for the adapter of
  # `dialect`, in a database (or Postgres schema) of its own, and yields the
  # connection with every SQL statement the migration sent.
  def with_generated_migration(dialect, suffix)
    url = ENV["OPENRECEIVE_TEST_#{dialect}_URL"]
    skip "OPENRECEIVE_TEST_#{dialect}_URL not configured" if url.to_s.empty?
    require "erb"
    require "rails/generators"
    require_relative "../lib/generators/openreceive/install/install_generator"
    parsed = URI.parse(url.sub("mysql+pymysql:", "mysql:"))
    name = "openreceive_ruby_#{Process.pid}_#{dialect.downcase}_#{suffix}"
    options = { adapter: dialect == "PGSQL" ? "postgresql" : "mysql2", host: parsed.host, port: parsed.port,
      username: parsed.user, password: parsed.password, database: parsed.path.delete_prefix("/"), pool: 2 }
    ActiveRecord::Base.establish_connection(options)
    if dialect == "PGSQL"
      ActiveRecord::Base.connection.execute("CREATE SCHEMA #{name}")
      options[:schema_search_path] = name
    else
      ActiveRecord::Base.connection.execute("CREATE DATABASE #{name}")
      options[:database] = name
    end
    begin
      ActiveRecord::Base.establish_connection(options)
      ActiveRecord::Migration.verbose = false
      generator = OpenReceive::Generators::InstallGenerator.new([], {})
      template = File.read(File.join(OpenReceive::Generators::InstallGenerator.source_root, "migration.rb"))
      migration = Module.new.module_eval(
        "#{ERB.new(template, trim_mode: '-').result(generator.instance_eval { binding })}\nCreateOpenReceiveTables"
      )
      statements = []
      record = ->(*, payload) { statements << payload[:sql].to_s unless payload[:name] == "SCHEMA" }
      ActiveSupport::Notifications.subscribed(record, "sql.active_record") { migration.new.migrate(:up) }
      yield ActiveRecord::Base.connection, statements
    ensure
      ActiveRecord::Base.establish_connection(options.merge(database: parsed.path.delete_prefix("/"), schema_search_path: "public"))
      ActiveRecord::Base.connection.execute(dialect == "PGSQL" ? "DROP SCHEMA #{name} CASCADE" : "DROP DATABASE #{name}")
      ActiveRecord::Base.connection_pool.disconnect!
    end
  end
end
