# frozen_string_literal: true

require "minitest/autorun"
require "uri"
require "json"
require "active_record"
require "openreceive/rails"

# Real DB acceptance: independent connections must serialize the reference and
# gate. Each lane owns its isolated test database/schema, never the host ledger.
class RepositoryDialectsTest < Minitest::Test
  %w[PGSQL MYSQL].each do |dialect|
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
        if dialect == "MYSQL"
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
      url = ENV["OPENRECEIVE_TEST_#{dialect}_URL"]
      skip "OPENRECEIVE_TEST_#{dialect}_URL not configured" if url.to_s.empty?
      require "erb"
      require "rails/generators"
      require_relative "../lib/generators/openreceive/install/install_generator"
      parsed = URI.parse(url.sub("mysql+pymysql:", "mysql:"))
      name = "openreceive_ruby_#{Process.pid}_#{dialect.downcase}_migration"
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
        migration.new.migrate(:up)
        connection = ActiveRecord::Base.connection
        value = "x" * (128 * 1024)
        connection.execute(
          "INSERT INTO openreceive_meta (#{connection.quote_column_name('key')}, value, rev) " \
          "VALUES ('checkpoint', #{connection.quote(value)}, 0)"
        )
        stored = connection.select_value(
          "SELECT value FROM openreceive_meta WHERE #{connection.quote_column_name('key')} = 'checkpoint'"
        )
        assert_equal value.bytesize, stored.bytesize
        if dialect == "MYSQL"
          type = connection.select_value(
            "SELECT DATA_TYPE FROM information_schema.COLUMNS " \
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'openreceive_meta' AND COLUMN_NAME = 'value'"
          )
          assert_equal "mediumtext", type
        end
      ensure
        ActiveRecord::Base.establish_connection(options.merge(database: parsed.path.delete_prefix("/"), schema_search_path: "public"))
        ActiveRecord::Base.connection.execute(dialect == "PGSQL" ? "DROP SCHEMA #{name} CASCADE" : "DROP DATABASE #{name}")
        ActiveRecord::Base.connection_pool.disconnect!
      end
    end
  end
end
