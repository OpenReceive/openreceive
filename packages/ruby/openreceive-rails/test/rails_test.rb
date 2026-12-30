# frozen_string_literal: true

require "minitest/autorun"
require "active_support/testing/time_helpers"
require "yaml"
require "erb"
require "json"
require "logger"
require "stringio"
require "ipaddr"
require "securerandom"
require "openreceive/rails"
require "active_record"

ActiveRecord::Base.establish_connection(adapter: "sqlite3", database: ":memory:")
ActiveRecord::Schema.verbose = false
ActiveRecord::Schema.define do
  create_table :orders, id: :string, force: true do |t|
    t.string :status, null: false, default: "pending_payment"
    t.timestamps
  end

  # Mirrors the install generator's migration template.
  create_table :openreceive_payments, force: true do |t|
    t.string :reference, null: false
    t.string :payment_hash, null: false, limit: 64
    t.string :status, null: false, default: "pending"
    t.string :status_reason
    t.datetime :paid_at
    t.datetime :expires_at, null: false
    t.json :checkout_data, null: false
    t.json :swap_data
    t.string :client_ip
    t.datetime :inserted_at, null: false
    t.timestamps
    t.check_constraint "status IN ('pending', 'settled', 'expired', 'failed', 'attention')",
                       name: "openreceive_payments_status_check"
    t.check_constraint "length(payment_hash) = 64 AND payment_hash NOT GLOB '*[^0-9a-f]*'",
                       name: "openreceive_payments_payment_hash_check"
  end
  add_index :openreceive_payments, :payment_hash, unique: true
  add_index :openreceive_payments, [:reference, :created_at]
  add_index :openreceive_payments, [:status, :created_at]
  add_index :openreceive_payments, [:client_ip, :inserted_at]

  # Mirrors the install generator's openreceive_meta table (durable reconcile
  # gate + installed schema version), including the migration's seed insert.
  create_table :openreceive_meta, id: false, force: true do |t|
    t.string :key, null: false, primary_key: true
    t.text :value, null: false
    t.bigint :rev, null: false, default: 0
  end
  execute(<<~SQL.squish)
    INSERT INTO openreceive_meta (key, value, rev)
    VALUES ('schema_version', '#{OpenReceive::Server::PAYMENTS_SCHEMA_VERSION}', 0)
    ON CONFLICT (key) DO NOTHING
  SQL
end

class Order < ActiveRecord::Base
  before_create { self.id ||= SecureRandom.uuid }

  def mark_paid!
    update!(status: "paid")
  end
end

require_relative "../app/models/open_receive_payment"
require_relative "../app/models/open_receive_meta"

# Test wallet: mints deterministic invoices and lets tests flip transaction
# states so payments/check and reconciliation observe them.
class FakeWallet
  attr_reader :transactions

  def initialize
    @counter = 0
    @transactions = []
  end

  def make_invoice(request)
    @counter += 1
    hash = @counter.to_s(16).rjust(64, "0")
    now = Time.now.to_i
    @transactions << {
      "type" => "incoming", "payment_hash" => hash, "invoice" => "ln-#{@counter}",
      "amount_msats" => request.fetch("amount_msats"), "transaction_state" => "pending",
      "created_at" => now
    }
    { "invoice" => "ln-#{@counter}", "payment_hash" => hash,
      "amount_msats" => request.fetch("amount_msats"),
      "created_at" => now, "expires_at" => now + request.fetch("expiry", 600) }
  end

  def list_transactions(request)
    rows = @transactions.slice(request.fetch("offset", 0), request.fetch("limit", 20)) || []
    { "transactions" => rows }
  end

  def add_transaction(hash, state:, settled_at: nil)
    row = {
      "type" => "incoming", "payment_hash" => hash, "invoice" => "ln-seeded",
      "amount_msats" => 100_000, "created_at" => Time.now.to_i - 60
    }
    # state: nil seeds a wallet record with no finality signal at all, like a
    # wallet that never sets NIP-47 state fields.
    row["transaction_state"] = state unless state.nil?
    row["settled_at"] = settled_at unless settled_at.nil?
    @transactions << row
  end

  def settle!(hash, at:)
    row = @transactions.find { |transaction| transaction["payment_hash"] == hash }
    row["transaction_state"] = "settled"
    row["settled_at"] = at
  end
end

module OpenReceivePaymentTestHelpers
  # Bare handler calls send the contract type; the content-type gate is tested in the server gem.
  JSON_REQUEST = { "CONTENT_TYPE" => "application/json" }.freeze

  def create_order
    Order.create!
  end

  def unique_hash
    SecureRandom.hex(32)
  end

  def build_checkout(reference:, hash:, created_at: Time.now.to_i, expires_at: Time.now.to_i + 600)
    {
      "reference" => reference, "payment_hash" => hash, "bolt11" => "lnbc1",
      "amount_msats" => 100_000, "created_at" => created_at, "expires_at" => expires_at
    }
  end

  def build_swap_data(pay_in_asset: "USDT_TRON", expires_at: Time.now.to_i + 600)
    {
      "version" => 1,
      "provider_order" => {
        "provider" => "test-swap", "provider_order_id" => "swap-1",
        "pay_in_asset" => pay_in_asset, "expires_at" => expires_at
      }
    }
  end

  def commit!(order, hash, expires_at: Time.now.to_i + 600, swap_data: nil)
    OpenReceivePayment.commit_attempt!(
      reference: order.id,
      payment_hash: hash,
      checkout: build_checkout(reference: order.id, hash: hash, expires_at: expires_at),
      swap_data: swap_data
    )
  end

  def reset_tables!
    OpenReceivePayment.delete_all
    OpenReceiveMeta.delete_all
    Order.delete_all
    OpenReceive.reset_config!
  end
end

class ReconciliationDecisionTableTest < Minitest::Test
  VECTORS = JSON.parse(File.read(File.expand_path("../../../../spec/test-vectors/attempt-reconciliation.json", __dir__)))

  def test_grace_matches_shared_vectors
    assert_equal VECTORS.fetch("expiry_grace_seconds"),
                 OpenReceive::Server::Reconciliation::EXPIRY_GRACE_SECONDS
  end

  def test_every_shared_vector
    VECTORS.fetch("vectors").each do |vector|
      actual = OpenReceive::Server::Reconciliation.transition(
        expires_at: vector.dig("attempt", "expires_at"),
        status: vector.fetch("status"),
        observed_at: vector.fetch("observed_at"),
        transaction_state: vector["transaction_state"]
      )
      expected = vector.fetch("expected")
      if expected.nil?
        assert_nil actual, vector.fetch("name")
      else
        assert_equal expected, actual, vector.fetch("name")
      end
    end
  end

  def test_unexpected_status_raises
    assert_raises(ArgumentError) do
      OpenReceive::Server::Reconciliation.transition(expires_at: 0, status: "settled", observed_at: 0)
    end
  end

  def test_post_grace_pending_needs_an_explicit_in_flight_claim_for_attention
    grace = OpenReceive::Server::Reconciliation::EXPIRY_GRACE_SECONDS
    decide = lambda do |transaction_state|
      OpenReceive::Server::Reconciliation.transition(
        expires_at: 2000, status: "pending", observed_at: 2000 + grace,
        transaction_state: transaction_state
      )
    end
    assert_equal({ "status" => "expired", "reason" => "no_finality_after_expiry" }, decide.call(nil))
    assert_equal({ "status" => "attention", "reason" => "unsettled_after_expiry" }, decide.call("pending"))
    assert_equal({ "status" => "attention", "reason" => "unsettled_after_expiry" }, decide.call("accepted"))
  end
end

class OpenReceivePaymentModelTest < Minitest::Test
  include OpenReceivePaymentTestHelpers

  def setup
    reset_tables!
  end

  def test_commit_attempt_is_idempotent_for_a_repeated_hash
    order = create_order
    hash = unique_hash
    first = commit!(order, hash)
    second = commit!(order, hash)
    assert_equal first.id, second.id
    assert_equal 1, OpenReceivePayment.count
    assert_equal "pending", first.reload.status
  end

  def test_commit_attempt_rejects_a_hash_from_another_order
    order = create_order
    hash = unique_hash
    commit!(order, hash)
    assert_raises(OpenReceivePayment::AttemptConflict) { commit!(create_order, hash) }
  end

  def test_commit_attempt_rejects_a_settled_order
    order = create_order
    hash = unique_hash
    commit!(order, hash)
    OpenReceivePayment.mark_paid_once!(payment_hash: hash, paid_at: Time.now.to_i)
    assert_raises(OpenReceivePayment::AttemptConflict) { commit!(order, unique_hash) }
  end

  def test_commit_attempt_rejects_a_reusable_live_same_rail_attempt
    order = create_order
    commit!(order, unique_hash, expires_at: Time.now.to_i + 600)
    assert_raises(OpenReceivePayment::AttemptConflict) { commit!(order, unique_hash) }
  end

  def test_commit_attempt_supersedes_a_near_expiry_same_rail_attempt_without_closing_it
    order = create_order
    stale_hash = unique_hash
    commit!(order, stale_hash, expires_at: Time.now.to_i + 30)
    replacement = commit!(order, unique_hash)

    stale = OpenReceivePayment.find_by(payment_hash: stale_hash)
    # Still payable wallet-side, so it stays pending (and therefore in the scan
    # set); only a wallet scan past expiry plus grace may close it.
    assert_equal "pending", stale.status
    assert_equal "superseded", stale.status_reason
    assert_equal "pending", replacement.status
    assert_equal 2, OpenReceivePayment.count
    assert_includes OpenReceivePayment.reconcilable_attempts.map { |row| row.fetch("payment_hash") },
                    stale_hash
  end

  def test_a_superseded_attempt_is_not_reused_or_superseded_again
    order = create_order
    stale_hash = unique_hash
    commit!(order, stale_hash, expires_at: Time.now.to_i + 30)
    commit!(order, unique_hash)
    # The live replacement is what conflicts; the superseded row must not be
    # what any later decision is made from.
    assert_raises(OpenReceivePayment::AttemptConflict) { commit!(order, unique_hash) }
    stale = OpenReceivePayment.find_by(payment_hash: stale_hash)
    assert_equal "pending", stale.status
    assert_equal "superseded", stale.status_reason
  end

  def test_commit_attempt_leaves_other_rails_live_for_method_switching
    order = create_order
    lightning = commit!(order, unique_hash)
    swap = commit!(order, unique_hash, swap_data: build_swap_data)
    assert_equal %w[pending pending], [lightning.reload.status, swap.reload.status]
  end

  def test_mark_paid_once_settles_and_fulfills_exactly_once
    order = create_order
    hash = unique_hash
    commit!(order, hash)
    fulfilled = []
    paid_at = Time.now.to_i

    OpenReceivePayment.mark_paid_once!(payment_hash: hash, paid_at: paid_at) do |payment|
      fulfilled << [payment.reference, payment.payment_hash]
    end
    OpenReceivePayment.mark_paid_once!(payment_hash: hash, paid_at: paid_at + 99) do |*|
      fulfilled << :replayed
    end

    payment = OpenReceivePayment.find_by(payment_hash: hash)
    assert_equal "settled", payment.status
    assert_nil payment.status_reason
    assert_equal paid_at, payment.paid_at.to_i
    assert_equal [[order.id.to_s, hash]], fulfilled
  end

  def test_mark_paid_once_records_a_sibling_duplicate_settlement_without_refulfilling
    order = create_order
    lightning_hash = unique_hash
    swap_hash = unique_hash
    commit!(order, lightning_hash)
    commit!(order, swap_hash, swap_data: build_swap_data)
    fulfilled = []

    OpenReceivePayment.mark_paid_once!(payment_hash: lightning_hash, paid_at: Time.now.to_i) do |*args|
      fulfilled << args
    end
    OpenReceivePayment.mark_paid_once!(payment_hash: swap_hash, paid_at: Time.now.to_i + 5) do |*args|
      fulfilled << args
    end

    duplicate = OpenReceivePayment.find_by(payment_hash: swap_hash)
    assert_equal "settled", duplicate.status
    assert_equal "duplicate_settlement", duplicate.status_reason
    assert_equal 1, fulfilled.length
  end

  def test_record_reconciliation_applies_only_while_pending
    order = create_order
    hash = unique_hash
    commit!(order, hash)
    observed_at = Time.now.to_i

    OpenReceivePayment.record_reconciliation!(
      payment_hash: hash, status: "failed", observed_at: observed_at, reason: "wallet_reported_failed"
    )
    payment = OpenReceivePayment.find_by(payment_hash: hash)
    assert_equal %w[failed wallet_reported_failed], [payment.status, payment.status_reason]
    assert_equal observed_at, payment.updated_at.to_i

    # Idempotent: the row is no longer pending, so a repeat does nothing.
    OpenReceivePayment.record_reconciliation!(
      payment_hash: hash, status: "expired", observed_at: observed_at + 1, reason: "not_found_after_expiry"
    )
    assert_equal "failed", payment.reload.status
  end

  def test_record_reconciliation_never_overwrites_a_settled_attempt
    order = create_order
    hash = unique_hash
    commit!(order, hash)
    paid_at = Time.now.to_i
    OpenReceivePayment.mark_paid_once!(payment_hash: hash, paid_at: paid_at)

    OpenReceivePayment.record_reconciliation!(
      payment_hash: hash, status: "expired", observed_at: paid_at + 9999, reason: "not_found_after_expiry"
    )
    payment = OpenReceivePayment.find_by(payment_hash: hash)
    assert_equal "settled", payment.status
    assert_equal paid_at, payment.paid_at.to_i
  end

  def test_record_reconciliation_accepts_only_terminal_non_settled_statuses
    assert_raises(ArgumentError) do
      OpenReceivePayment.record_reconciliation!(
        payment_hash: unique_hash, status: "settled", observed_at: 0, reason: "nope"
      )
    end
  end

  def test_reconcilable_attempts_takes_only_the_oldest_batch
    order = create_order
    batch = OpenReceive::Server::RECONCILE_BATCH_SIZE
    now = Time.now.to_i
    (batch + 5).times do |index|
      OpenReceivePayment.create!(
        reference: order.id,
        payment_hash: format("%064x", index + 1),
        status: "pending",
        expires_at: Time.at(now + 600).utc,
        checkout_data: { "expires_at" => now + 600 },
        created_at: Time.at(now - (batch + 5) + index).utc,
        inserted_at: Time.current
      )
    end

    hashes = OpenReceivePayment.reconcilable_attempts.map { |attempt| attempt.fetch("payment_hash") }
    assert_equal batch, hashes.length
    # Oldest first, mirroring the JS OPENRECEIVE_RECONCILE_BATCH_SIZE page: the
    # attempts closest to their closure deadline are covered now; the five
    # newest rows wait for a later pass.
    assert_equal format("%064x", 1), hashes.first
    refute_includes hashes, format("%064x", batch + 5)
  end

  # A row whose saved invoice cannot be read is passed over and logged (the Go
  # Store#Pending and .NET ReconcilableAttemptsAsync rule): raised, it stopped
  # every other payment from being found, on every pass.
  def test_reconcilable_attempts_passes_over_an_unreadable_row_and_logs_it
    order = create_order
    now = Time.now.to_i
    hashes = Array.new(3) { unique_hash }
    hashes.each_with_index do |hash, index|
      OpenReceivePayment.create!(
        reference: order.id, payment_hash: hash, status: "pending",
        expires_at: Time.at(now + 600).utc,
        checkout_data: index == 1 ? { "bolt11" => "lnbc-without-an-expiry" } : { "expires_at" => now + 600 },
        created_at: Time.at(now - 10 + index).utc, inserted_at: Time.current
      )
    end
    previous = ::Rails.logger
    log = StringIO.new
    ::Rails.logger = Logger.new(log)
    begin
      2.times do
        assert_equal [hashes[0], hashes[2]],
                     OpenReceivePayment.reconcilable_attempts.map { |attempt| attempt.fetch("payment_hash") }
      end
    ensure
      ::Rails.logger = previous
    end
    lines = log.string.lines.grep(/payment\.reconcile\.unreadable_row/)
    assert_equal 1, lines.length, "one line a minute for the same row"
    assert_includes lines.first, hashes[1]
    refute_includes lines.first, "lnbc-without-an-expiry"
    assert_equal "pending", OpenReceivePayment.find_by!(payment_hash: hashes[1]).status
  end

  # The pass takes a short batch for the ledger's tail and starts over. So the
  # list reads on past unreadable rows: a full batch with one of them in it
  # must not look like the tail, or the rows after it would never be scanned.
  def test_a_batch_is_short_only_at_the_ledgers_tail_whatever_rows_cannot_be_read
    order = create_order
    batch = OpenReceive::Server::RECONCILE_BATCH_SIZE
    now = Time.now.to_i
    unreadable = [3, batch]
    (batch + 5).times do |index|
      OpenReceivePayment.create!(
        reference: order.id, payment_hash: format("%064x", index + 1), status: "pending",
        expires_at: Time.at(now + 600).utc,
        checkout_data: unreadable.include?(index + 1) ? { "expires_at" => "soon" } : { "expires_at" => now + 600 },
        created_at: Time.at(now - (batch + 5) + index).utc, inserted_at: Time.current
      )
    end
    _out, _err = capture_io do
      first = OpenReceivePayment.reconcilable_attempts
      assert_equal batch, first.length
      hashes = first.map { |attempt| attempt.fetch("payment_hash") }
      unreadable.each { |number| refute_includes hashes, format("%064x", number) }
      assert_equal format("%064x", batch + 2), hashes.last
      rest = OpenReceivePayment.reconcilable_attempts(after: first.last.slice("created_at", "payment_hash"))
      assert_equal [batch + 3, batch + 4, batch + 5].map { |number| format("%064x", number) },
                   rest.map { |attempt| attempt.fetch("payment_hash") }
    end
  end

  # A database session standing in for MySQL's: it grants the named lock and
  # then cannot release it, as a session that went away after the commit.
  class LostMysqlSession < SimpleDelegator
    attr_reader :statements

    def select_value(sql, *rest)
      (@statements ||= []) << sql
      return 1 if sql.include?("GET_LOCK")
      raise ActiveRecord::ConnectionNotEstablished, "MySQL server has gone away" if sql.include?("RELEASE_LOCK")

      super
    end
  end

  # MySQL's named lock is released in an ensure. A release that fails there
  # must not replace what the transaction did, or the error it raised itself
  # (the PHP withReferenceLock rule): a payment committed was reported failed.
  def test_a_failed_mysql_lock_release_replaces_neither_the_result_nor_the_error
    session = LostMysqlSession.new(OpenReceivePayment.connection)
    OpenReceivePayment.define_singleton_method(:connection) { session }
    order = create_order
    hash = unique_hash

    row = OpenReceivePayment.send(:with_mysql_reference_lock, order.id.to_s) do
      OpenReceivePayment.create!(
        reference: order.id, payment_hash: hash, status: "pending", expires_at: Time.at(Time.now.to_i + 600).utc,
        checkout_data: { "expires_at" => Time.now.to_i + 600 }, created_at: Time.current, inserted_at: Time.current
      )
    end
    assert_equal hash, row.payment_hash, "the transaction's result is the outcome"
    assert OpenReceivePayment.exists?(payment_hash: hash), "and what it wrote is committed"

    error = assert_raises(ArgumentError) do
      OpenReceivePayment.send(:with_mysql_reference_lock, order.id.to_s) { raise ArgumentError, "the transaction's own" }
    end
    assert_equal "the transaction's own", error.message
    assert_equal 2, session.statements.count { |sql| sql.include?("RELEASE_LOCK") }, "the release was tried each time"
  ensure
    OpenReceivePayment.singleton_class.send(:remove_method, :connection)
  end

  def test_reconcilable_attempts_returns_pending_rows_only
    order = create_order
    pending_hash = unique_hash
    expires_at = Time.now.to_i + 600
    commit!(order, pending_hash, expires_at: expires_at)
    settled_order = create_order
    settled_hash = unique_hash
    commit!(settled_order, settled_hash)
    OpenReceivePayment.mark_paid_once!(payment_hash: settled_hash, paid_at: Time.now.to_i)

    attempts = OpenReceivePayment.reconcilable_attempts
    assert_equal 1, attempts.length
    attempt = attempts.first
    assert_equal pending_hash, attempt.fetch("payment_hash")
    assert_equal expires_at, attempt.fetch("expires_at")
    assert_kind_of Integer, attempt.fetch("created_at")
  end

  def test_selected_for_raises_already_paid_for_create_actions
    order = create_order
    hash = unique_hash
    commit!(order, hash)
    OpenReceivePayment.mark_paid_once!(payment_hash: hash, paid_at: Time.now.to_i)
    assert_raises(OpenReceivePayment::AttemptConflict) do
      OpenReceivePayment.selected_for(reference: order.id, action: "checkout.create")
    end
  end

  def test_swap_data_is_filtered_from_serialization_and_inspection
    order = create_order
    payment = commit!(order, unique_hash, swap_data: build_swap_data)
    refute_includes payment.serializable_hash.keys, "swap_data"
    refute_includes JSON.parse(payment.to_json).keys, "swap_data"
    assert_includes OpenReceivePayment.filter_attributes, :swap_data
  end
end

class SchemaVersionGateTest < Minitest::Test
  include OpenReceivePaymentTestHelpers

  def setup
    reset_tables!
    reset_schema_check!
  end

  def teardown
    OpenReceiveMeta.delete_all
    reset_schema_check!
    OpenReceive.reset_config!
  end

  # The probe is memoized per process (one check on the engine's first database
  # touch, like the JS repository); tests around the marker must reset it.
  def reset_schema_check!
    return unless OpenReceiveMeta.instance_variable_defined?(:@schema_version_checked)

    OpenReceiveMeta.remove_instance_variable(:@schema_version_checked)
  end

  def seed_schema_version(value)
    OpenReceiveMeta.create!(key: "schema_version", value: value.to_s, rev: 0)
  end

  def test_a_newer_stored_schema_version_refuses_every_engine_entry_point
    seed_schema_version(OpenReceive::Server::PAYMENTS_SCHEMA_VERSION + 1)

    error = assert_raises(OpenReceive::ConfigurationError) { OpenReceivePayment.reconcilable_attempts }
    assert_match(/schema version #{OpenReceive::Server::PAYMENTS_SCHEMA_VERSION + 1}/, error.message)
    assert_match(/newer than this library's #{OpenReceive::Server::PAYMENTS_SCHEMA_VERSION}/, error.message)
    assert_match(/Upgrade openreceive-rails/, error.message)

    assert_raises(OpenReceive::ConfigurationError) { commit!(create_order, unique_hash) }
    assert_raises(OpenReceive::ConfigurationError) do
      OpenReceivePayment.mark_paid_once!(payment_hash: unique_hash, paid_at: Time.now.to_i)
    end
    assert_raises(OpenReceive::ConfigurationError) do
      OpenReceiveMeta.claim_reconcile_gate(now: Time.now.to_i, interval_seconds: 2)
    end
  end

  def test_the_installed_schema_version_passes
    seed_schema_version(OpenReceive::Server::PAYMENTS_SCHEMA_VERSION)
    assert_equal [], OpenReceivePayment.reconcilable_attempts
  end

  def test_a_missing_marker_row_is_tolerated_as_unversioned
    assert_equal [], OpenReceivePayment.reconcilable_attempts
  end

  def test_a_non_integer_marker_is_tolerated_as_unversioned
    seed_schema_version("not-a-number")
    assert_equal [], OpenReceivePayment.reconcilable_attempts
  end

  def test_the_probe_runs_once_per_process
    assert_equal [], OpenReceivePayment.reconcilable_attempts
    # Too late for this process: the probe already ran, on first use.
    seed_schema_version(OpenReceive::Server::PAYMENTS_SCHEMA_VERSION + 1)
    assert_equal [], OpenReceivePayment.reconcilable_attempts
  end

  # A database the install migration never ran against is refused with the fix
  # and the storage guide, not the raw StatementInvalid the first payments
  # query would raise. Fires from the request-serving paths only, so
  # db:migrate and the generator still run against an empty database.
  def test_missing_tables_are_diagnosed_with_the_install_fix
    drop_meta_table!

    error = assert_raises(OpenReceive::ConfigurationError) { OpenReceivePayment.reconcilable_attempts }
    assert_match(/openreceive_meta table does not exist/, error.message)
    assert_match(%r{bin/rails generate openreceive:install}, error.message)
    assert_match(%r{bin/rails db:migrate}, error.message)
    assert_match(%r{https://openreceive\.org/guides/storage\.md}, error.message)

    assert_raises(OpenReceive::ConfigurationError) do
      OpenReceiveMeta.claim_reconcile_gate(now: Time.now.to_i, interval_seconds: 2)
    end

    # The refusal is not memoized: once the host migrates, this process serves.
    recreate_meta_table!
    assert_equal [], OpenReceivePayment.reconcilable_attempts
  ensure
    recreate_meta_table!
  end

  def configure_doctor!
    OpenReceive.configure do |config|
      config.nwc_client = FakeWallet.new
      config.authorize = ->(_context) { true }
      config.amount_for = ->(_reference) { { "sats" => 100 } }
      config.on_paid = ->(_settlement) {}
    end
  end

  # The doctor is a health gate, like the JS `openreceive doctor --db` and
  # Django's openreceive_doctor: the task exits 1 unless the report is ok.
  def test_doctor_passes_a_clean_install_and_fails_on_missing_tables
    configure_doctor!
    report = OpenReceive.doctor_report(env: {}, mount_path: "/openreceive")
    assert report.fetch("ok"), report.fetch("lines").join("\n")
    assert_includes report.fetch("lines"), "  database:         openreceive_payments and openreceive_meta present"

    drop_meta_table!
    report = OpenReceive.doctor_report(env: {}, mount_path: "/openreceive")
    refute report.fetch("ok")
    assert(report.fetch("lines").any? { |line| line.include?("database:         openreceive_meta missing") })
  ensure
    recreate_meta_table!
  end

  def test_doctor_fails_on_a_newer_schema_a_missing_hook_or_no_configure
    configure_doctor!
    seed_schema_version(OpenReceive::Server::PAYMENTS_SCHEMA_VERSION + 1)
    refute OpenReceive.doctor_report(env: {}, mount_path: "/openreceive").fetch("ok")

    OpenReceiveMeta.delete_all
    reset_schema_check!
    OpenReceive.config.amount_for = nil
    report = OpenReceive.doctor_report(env: {}, mount_path: "/openreceive")
    refute report.fetch("ok")
    assert_includes report.fetch("lines"),
                    "  amount_for:       MISSING — the engine refuses to serve checkouts without it"

    OpenReceive.reset_config!
    refute OpenReceive.doctor_report(env: {}, mount_path: nil).fetch("ok")
  end

  # A generated placeholder hook and an unmounted engine are reported, but
  # they do not fail the gate (the Django doctor's rule).
  def test_doctor_reports_placeholders_without_failing
    configure_doctor!
    OpenReceive.config.on_paid = OpenReceive::LOGGING_ON_PAID
    report = OpenReceive.doctor_report(env: { "NWC_URI" => "secret-value" }, mount_path: nil)
    assert report.fetch("ok"), report.fetch("lines").join("\n")
    assert_includes report.fetch("lines"), "  NWC_URI:          set"
    refute_includes report.fetch("lines").join("\n"), "secret-value"
    assert(report.fetch("lines").any? { |line| line.include?("generated placeholder (logging-only)") })
  end

  def drop_meta_table!
    connection = ActiveRecord::Base.connection
    connection.drop_table(:openreceive_meta)
    connection.schema_cache.clear!
    OpenReceiveMeta.reset_column_information
    reset_schema_check!
  end

  # Idempotent: restores the shared in-memory schema (mirrors the definition at
  # the top of this file) for whatever test runs next.
  def recreate_meta_table!
    connection = ActiveRecord::Base.connection
    unless connection.table_exists?(:openreceive_meta)
      connection.create_table(:openreceive_meta, id: false) do |t|
        t.string :key, null: false, primary_key: true
        t.text :value, null: false
        t.bigint :rev, null: false, default: 0
      end
    end
    connection.schema_cache.clear!
    OpenReceiveMeta.reset_column_information
    reset_schema_check!
  end
end

class ConfigurationContractTest < Minitest::Test
  include OpenReceivePaymentTestHelpers

  def setup
    reset_tables!
  end

  def teardown
    OpenReceive.reset_config!
  end

  def test_configuration_has_no_store_or_namespace
    config = OpenReceive::Configuration.new
    refute_respond_to config, :store
    refute_respond_to config, :namespace
    refute_respond_to config, :token_keys
    assert_respond_to config, :amount_for
    refute_respond_to config, :load_order
    assert_respond_to config, :allow_spend_capable_wallet
  end

  # Step 0 of the agent directions is a SEARCH ("look for NWC_URI in .env, Rails
  # credentials, the deploy config…") with a different answer on every host
  # shape — and no answer at all in a container, where the value exists only in
  # the running process. `bin/rails openreceive:doctor` is that search as one
  # command, and its one hard rule is that it reports PRESENCE and never a
  # value.
  def test_doctor_reports_presence_only_and_never_a_secret
    task = File.read(File.expand_path("../lib/tasks/openreceive.rake", __dir__))
    assert_includes task, "task doctor: :environment"
    # The task exits non-zero when a check failed: it is a health gate.
    assert_includes task, %q(exit 1 unless report.fetch("ok"))
    # The report itself is built in the library.
    rake = File.read(File.expand_path("../lib/openreceive/configuration.rb", __dir__))
    # Every credential line goes through the set/unset lambda. An interpolation
    # of the value itself is the one mistake this task must never make.
    assert_includes rake, %q(env[name].to_s.strip.empty? ? "unset" : "set")
    refute_match(/\#\{ENV\[/i, rake)
    refute_match(/\#\{ENV\[/i, task)
    for name in %w[NWC_URI LSC_URI_PRIMARY LSC_URI_BACKUP]
      assert_includes rake, name
    end
    # It names the two placeholders the engine warns about, so one command
    # answers "is this install finished?" as well as "are the secrets there?".
    assert_includes rake, "ALLOW_ALL_AUTHORIZE"
    assert_includes rake, "LOGGING_ON_PAID"
  end

  def test_doctor_wallet_report_never_raises_and_redacts_the_connection
    assert_equal(
      "skipped — OpenReceive.configure has not run",
      with_unconfigured_openreceive { OpenReceive.doctor_wallet_report }
    )

    OpenReceive.configure do |config|
      config.nwc = "nostr+walletconnect://deadbeef?relay=wss://relay.invalid&secret=SUPERSECRET"
      config.authorize = OpenReceive::ALLOW_ALL_AUTHORIZE
      config.amount_for = ->(_reference) { nil }
      config.on_paid = ->(_settlement) {}
    end
    report = OpenReceive.doctor_wallet_report
    assert_match(/^FAILED — /, report)
    # A connect failure can quote the URI, secret and all. A doctor an operator
    # is invited to paste into an issue must not be the thing that leaks it.
    refute_includes report, "SUPERSECRET"
    refute_includes report, "nostr+walletconnect://"
    # The redaction itself, directly: whatever the failure turns out to be on a
    # given machine, this is the rule the report leans on.
    leak = RuntimeError.new(
      "connect failed for nostr+walletconnect://deadbeef?secret=SUPERSECRET"
    )
    sanitized = OpenReceive.sanitize_failure_message(leak)
    assert_includes sanitized, "[REDACTED_NWC]"
    refute_includes sanitized, "SUPERSECRET"
  ensure
    OpenReceive.configure { |config| config.nwc = nil }
  end

  def with_unconfigured_openreceive
    was = OpenReceive.instance_variable_get(:@configured)
    OpenReceive.instance_variable_set(:@configured, false)
    yield
  ensure
    OpenReceive.instance_variable_set(:@configured, was)
  end

  def test_validate_requires_authorize_plus_amount_for_or_advanced_hooks
    config = OpenReceive::Configuration.new
    config.nwc_client = FakeWallet.new
    assert_raises(OpenReceive::ConfigurationError) { config.validate! }

    config.authorize = ->(_context) { true }
    assert_raises(OpenReceive::ConfigurationError) { config.validate! }

    config.on_paid = ->(_settlement) {}
    error = assert_raises(OpenReceive::ConfigurationError) { config.validate! }
    assert_match(/amount_for/, error.message)

    config.amount_for = ->(reference) { Order.exists?(reference) ? { "sats" => 100 } : nil }
    assert config.validate!
  end

  def test_validate_accepts_the_advanced_hook_surface
    config = OpenReceive::Configuration.new
    config.nwc_client = FakeWallet.new
    config.authorize = ->(_context) { true }
    config.on_paid = ->(_event) {}
    config.resolve_checkout = ->(**_context) { { "amount" => { "sats" => 1 } } }
    error = assert_raises(OpenReceive::ConfigurationError) { config.validate! }
    assert_match(/configured together/, error.message)

    config.on_checkout_created = ->(**_payment) {}
    # Opportunistic reconcile (on by default) scans engine-owned rows, which a
    # custom repository does not have: advanced mode must opt out explicitly
    # rather than have the default settlement path silently degrade.
    error = assert_raises(OpenReceive::ConfigurationError) { config.validate! }
    assert_match(/opportunistic_reconcile/, error.message)

    config.opportunistic_reconcile = false
    assert config.validate!
  end
end

class EngineHostIntegrationTest < Minitest::Test
  include OpenReceivePaymentTestHelpers

  def setup
    reset_tables!
    @wallet = FakeWallet.new
    @fulfilled = []
    fulfilled = @fulfilled
    OpenReceive.configure do |config|
      config.authorize = ->(_context) { true }
      config.nwc_client = @wallet
      config.amount_for = ->(reference) { Order.exists?(reference) ? { "sats" => 100 } : nil }
      config.on_paid = ->(settlement) { fulfilled << settlement }
    end
  end

  def teardown
    OpenReceive.reset_config!
  end

  def create_checkout(reference)
    OpenReceive.config.request_handler.create_checkout(
      raw_body: JSON.generate("reference" => reference), request: JSON_REQUEST, request_id: "req-test"
    )
  end

  def test_create_commits_a_pending_attempt_and_reuses_it_on_retry
    order = create_order
    first = create_checkout(order.id)
    second = create_checkout(order.id)

    assert_equal 201, first.first
    hash = first.last.dig("checkout", "payment_hash")
    assert_equal hash, second.last.dig("checkout", "payment_hash")
    assert_equal 1, @wallet.transactions.length

    payment = OpenReceivePayment.find_by(payment_hash: hash)
    assert_equal ["pending", order.id], [payment.status, payment.reference]
  end

  def test_unknown_order_is_not_found
    status, _headers, body = create_checkout("missing-order")
    assert_equal 404, status
    assert_equal "NOT_FOUND", body["code"]
  end

  def test_overlapping_same_method_commit_is_409_not_persist_503
    order = create_order
    assert_equal 201, create_checkout(order.id).first

    loser = build_checkout(reference: order.id, hash: unique_hash)
    error = assert_raises(OpenReceive::Server::ConflictError) do
      # Concurrent creates both resolve as "mint" before either commits. The
      # loser reaches on_checkout_created with a new hash and must stay a 409,
      # not the handler's infrastructure-failure 503 persist wrap.
      OpenReceive.config.request_handler.send(:commit, loser)
    end
    assert_equal 409, error.status
    assert_equal "CONFLICT", error.code
    assert_match(/already in progress for this reference/, error.message)
  end

  def test_settlement_fulfills_once_and_blocks_further_creates
    order = create_order
    hash = create_checkout(order.id).last.dig("checkout", "payment_hash")
    @wallet.settle!(hash, at: Time.now.to_i)

    check = lambda do
      OpenReceive.config.request_handler.check_payment(
        raw_body: JSON.generate("reference" => order.id, "payment_hash" => hash),
        request: JSON_REQUEST, request_id: "req-check"
      )
    end
    assert_equal "settled", check.call.last.fetch("status")
    assert_equal "settled", check.call.last.fetch("status")

    assert_equal 1, @fulfilled.length
    settlement = @fulfilled.first
    assert_equal [order.id, hash], [settlement.reference, settlement.payment_hash]
    assert_equal "settled", OpenReceivePayment.find_by(payment_hash: hash).status

    status, _headers, body = create_checkout(order.id)
    assert_equal 409, status
    assert_equal "CONFLICT", body["code"]
  end

  def test_rate_limiting_counts_rows_stamps_client_ip_and_exempts_reuse
    OpenReceive.config.rate_limiting = { limit_per_hour: 2 }
    OpenReceive.config.reset_runtime!
    request = JSON_REQUEST.merge("REMOTE_ADDR" => "203.0.113.7")
    create = lambda do |reference|
      OpenReceive.config.request_handler.create_checkout(
        raw_body: JSON.generate("reference" => reference), request: request, request_id: "req-rl"
      )
    end

    first_order = create_order
    assert_equal 201, create.call(first_order.id).first
    assert_equal 201, create.call(create_order.id).first
    # The extractor's IP is stamped on the committed rows the counter reads.
    assert_equal ["203.0.113.7"], OpenReceivePayment.pluck(:client_ip).uniq

    status, _headers, body = create.call(create_order.id)
    assert_equal 429, status
    assert_equal "RATE_LIMITED", body["code"]
    assert_equal true, body["retryable"]
    # The built-in limiter carries the JS built-in limiter's wording; the
    # generic "Too many requests." belongs to the host-supplied rate_limit hook.
    assert_equal "Too many payment attempts. Please try again later.", body["message"]

    # Reuse of an already-committed attempt is never throttled.
    reuse_status, _reuse_headers, reuse_body = create.call(first_order.id)
    assert_equal 201, reuse_status
    assert reuse_body.dig("checkout", "payment_hash")
  end

  def test_rate_limiting_rejects_a_non_positive_limit
    OpenReceive.config.rate_limiting = { limit_per_hour: 0 }
    OpenReceive.config.reset_runtime!
    # A zero budget would silently block every attributable payer while looking
    # like a configured limit, so it is a configuration error, not a policy.
    error = assert_raises(OpenReceive::ConfigurationError) do
      OpenReceive.config.request_handler
    end
    assert_match(/limit_per_hour must be a positive integer/, error.message)
  end

  def test_rate_limiting_allows_requests_it_cannot_attribute_to_an_ip
    OpenReceive.config.rate_limiting = { limit_per_hour: 1 }
    OpenReceive.config.client_ip = ->(_request) { nil }
    OpenReceive.config.reset_runtime!
    create = lambda do
      OpenReceive.config.request_handler.create_checkout(
        raw_body: JSON.generate("reference" => create_order.id), request: JSON_REQUEST, request_id: "req-anon"
      )
    end
    # Unattributable traffic is not counted (and must not be blocked wholesale).
    assert_equal 201, create.call.first
    assert_equal 201, create.call.first
  ensure
    OpenReceive.config.client_ip = nil
    OpenReceive.config.reset_runtime!
  end

  def test_rate_limiting_buckets_ipv6_clients_by_their_64
    OpenReceive.config.rate_limiting = { limit_per_hour: 1 }
    OpenReceive.config.reset_runtime!
    create = lambda do |reference, remote_addr|
      OpenReceive.config.request_handler.create_checkout(
        raw_body: JSON.generate("reference" => reference),
        request: JSON_REQUEST.merge("REMOTE_ADDR" => remote_addr), request_id: "req-v6"
      )
    end

    assert_equal 201, create.call(create_order.id, "2001:db8:1:2:aaaa:bbbb:cccc:dddd").first
    # The stamped client_ip is the JS-identical /64 bucket, so rotating
    # privacy addresses inside one /64 share a single budget.
    assert_equal ["2001:db8:1:2::/64"], OpenReceivePayment.pluck(:client_ip).uniq

    status, _headers, body = create.call(create_order.id, "2001:db8:1:2:1111:2222:3333:4444")
    assert_equal 429, status
    assert_equal "RATE_LIMITED", body["code"]

    # A v4-mapped address collapses to the plain IPv4 bucket.
    assert_equal 201, create.call(create_order.id, "::ffff:203.0.113.7").first
    assert_includes OpenReceivePayment.pluck(:client_ip).uniq, "203.0.113.7"
  end

  def test_settlement_survives_a_host_deleted_order
    order = create_order
    hash = create_checkout(order.id).last.dig("checkout", "payment_hash")
    order.delete

    payment = OpenReceivePayment.mark_paid_once!(payment_hash: hash, paid_at: Time.now.to_i)
    assert_equal "settled", payment.status
  end
end

# The built-in per-IP limiter counts one client address as one payer. Mirrors
# the limiter tests at the end of tests/rate-limit.test.mjs: a loopback or
# private address is the host's own proxy and is never counted, and a refusal
# names the address it refused in the server log.
class RateLimitingAddressTest < Minitest::Test
  include OpenReceivePaymentTestHelpers
  include ActiveSupport::Testing::TimeHelpers

  START = 1_700_000_000

  def setup
    reset_tables!
    travel_to(Time.at(START).utc)
    @previous_logger = ::Rails.logger
    @log = StringIO.new
    ::Rails.logger = Logger.new(@log)
    OpenReceive.configure do |config|
      config.authorize = ->(_context) { true }
      config.nwc_client = FakeWallet.new
      config.amount_for = ->(reference) { Order.exists?(reference) ? { "sats" => 100 } : nil }
      config.on_paid = ->(_settlement) {}
    end
  end

  def teardown
    travel_back
    ::Rails.logger = @previous_logger
    OpenReceive.reset_config!
  end

  # A fresh limiter, as a newly booted process has.
  def limit!(settings)
    OpenReceive.config.rate_limiting = settings
    OpenReceive.config.reset_runtime!
    @log.truncate(0)
    @log.rewind
  end

  def create_from(remote_addr)
    OpenReceive.config.request_handler.create_checkout(
      raw_body: JSON.generate("reference" => create_order.id),
      request: JSON_REQUEST.merge("REMOTE_ADDR" => remote_addr), request_id: "req-address"
    )
  end

  def assert_refused(response)
    status, _headers, body = response
    # The 429 itself is what it always was.
    assert_equal [429, "RATE_LIMITED", "Too many payment attempts. Please try again later.", true],
                 [status, body["code"], body["message"], body["retryable"]]
  end

  def limiter_warnings
    @log.string.lines.grep(/\[openreceive\] rate limiting/)
  end

  def test_a_proxys_own_address_is_never_counted
    counted = 0
    count = OpenReceivePayment.method(:count_attempts_from_ip)
    OpenReceivePayment.define_singleton_method(:count_attempts_from_ip) do |*arguments|
      counted += 1
      count.call(*arguments)
    end
    {
      "127.0.0.1" => "127.0.0.1", "::ffff:10.0.0.7" => "10.0.0.7", "172.18.0.3" => "172.18.0.3",
      "::1" => "0:0:0:0::/64", "fd12:3456::9" => "fd12:3456:0:0::/64"
    }.each do |proxy, stamped|
      OpenReceivePayment.delete_all
      limit!(limit_per_hour: 1)
      # For a payer's address the second of these is a 429. This is the host's
      # proxy, and refusing it would stop every checkout on the site.
      3.times { assert_equal 201, create_from(proxy).first, proxy }
      assert_equal 0, counted, "#{proxy} must not be counted"
      # The row still records the address the request came from.
      assert_equal [stamped], OpenReceivePayment.pluck(:client_ip).uniq
      # Said once, not on every request.
      assert_equal 1, limiter_warnings.length, proxy
      assert_includes limiter_warnings.first,
                      "rate limiting is on, but this request's client address is #{stamped}, a private " \
                      "or loopback address: your own proxy or network, not the payer."
      assert_includes limiter_warnings.first, "such requests are not limited"
      assert_includes limiter_warnings.first, "https://openreceive.org/guides/rate-limiting.md"
    end
  ensure
    OpenReceivePayment.define_singleton_method(:count_attempts_from_ip, count) unless count.nil?
  end

  def test_a_payer_is_still_limited_after_a_proxy_address_was_allowed
    limit!(limit_per_hour: 1)
    2.times { assert_equal 201, create_from("10.0.0.7").first }
    assert_equal 201, create_from("203.0.113.9").first
    assert_refused(create_from("203.0.113.9"))
    2.times { assert_equal 201, create_from("10.0.0.7").first }
  end

  def test_a_refusal_names_the_address_in_the_log_at_most_once_a_minute
    limit!(limit_per_hour: 1)
    assert_equal 201, create_from("203.0.113.9").first
    assert_empty limiter_warnings
    3.times { assert_refused(create_from("203.0.113.9")) }
    travel_to(Time.at(START + 59).utc)
    assert_refused(create_from("203.0.113.9"))
    assert_equal 1, limiter_warnings.length
    travel_to(Time.at(START + 60).utc)
    assert_refused(create_from("203.0.113.9"))
    assert_equal 2, limiter_warnings.length
    assert_includes limiter_warnings.first,
                    "rate limiting refused a new payment from 203.0.113.9: 1 made in the last hour, limit 1."
    # The line an operator needs when the address is their own load balancer.
    assert_includes limiter_warnings.first,
                    "If 203.0.113.9 is your proxy, load balancer or CDN rather than one payer, " \
                    "every payer is sharing this limit"
    assert_includes limiter_warnings.first, "https://openreceive.org/guides/rate-limiting.md"
  end

  def test_a_daily_refusal_names_the_24_hour_window
    limit!(limit_per_hour: 5, limit_per_day: 2)
    2.times { assert_equal 201, create_from("2001:db8:1:2::9").first }
    assert_refused(create_from("2001:db8:1:2::9"))
    assert_includes limiter_warnings.first,
                    "refused a new payment from 2001:db8:1:2::/64: 2 made in the last 24 hours, limit 2."
  end

  def test_a_host_supplied_identifier_is_counted_as_given
    OpenReceive.config.client_ip = ->(_request) { "account-42" }
    limit!(limit_per_hour: 1)
    assert_equal 201, create_from("10.0.0.7").first
    assert_equal ["account-42"], OpenReceivePayment.pluck(:client_ip)
    assert_refused(create_from("10.0.0.7"))
    assert_includes limiter_warnings.first, "refused a new payment from account-42: 1 made in the last hour"
  end

  def test_the_limiter_decides_the_same_without_a_logger
    ::Rails.logger = nil
    limit!(limit_per_hour: 1)
    2.times { assert_equal 201, create_from("192.168.1.10").first }
    assert_equal 201, create_from("203.0.113.9").first
    assert_refused(create_from("203.0.113.9"))
  end
end

# What the engine takes as the client address when the host set no
# config.client_ip. For a Rails request the address that connected decides:
# one of the app's trusted proxies is answered with the client it forwarded
# (remote_ip), and any other address is the client itself, whatever its
# headers say. No application is booted here, so the trusted proxies are
# Rails' own private ranges; client_ip_trusted_proxies_test.rb runs every case
# through a booted application, with and without a listed public proxy.
class DefaultClientIpTest < Minitest::Test
  CLIENT = "203.0.113.9"
  PROXY = "198.51.100.20"
  # A client that connects straight to the app, and the address it would
  # like to be taken for.
  DIRECT = "203.0.113.50"
  FORGED = "192.0.2.99"
  # The app's own reverse proxy on a private address, with the public proxy
  # in front of it.
  ENV_THROUGH_PROXY = { "REMOTE_ADDR" => "10.0.0.5", "HTTP_X_FORWARDED_FOR" => "#{CLIENT}, #{PROXY}" }.freeze

  def setup
    OpenReceive.reset_config!
  end

  def teardown
    OpenReceive.reset_config!
  end

  def client_ip(request)
    OpenReceive.config.send(:resolved_client_ip).call(request)
  end

  # The request as the engine's controller sees it behind Rails' RemoteIp
  # middleware.
  def rails_request(env)
    seen = nil
    app = lambda do |inner|
      seen = ActionDispatch::Request.new(inner)
      [200, {}, []]
    end
    ActionDispatch::RemoteIp.new(app).call(env.dup)
    seen
  end

  def test_a_trusted_proxy_is_answered_with_the_client_it_forwarded
    # The private proxy appended the client after whatever the client sent.
    request = rails_request("REMOTE_ADDR" => "10.0.0.5", "HTTP_X_FORWARDED_FOR" => "#{FORGED}, #{CLIENT}")
    assert_equal CLIENT, client_ip(request)
    # A server listening on IPv6 reports an IPv4 proxy in its mapped form.
    request = rails_request("REMOTE_ADDR" => "::ffff:10.0.0.5", "HTTP_X_FORWARDED_FOR" => CLIENT)
    assert_equal CLIENT, client_ip(request)
    # A public proxy the app has not listed is the last address Rails will
    # not look past, exactly as with Rack.
    assert_equal PROXY, Rack::Request.new(ENV_THROUGH_PROXY.dup).ip
    assert_equal PROXY, client_ip(rails_request(ENV_THROUGH_PROXY))
  end

  def test_any_other_address_is_the_client_whatever_its_headers_say
    forged = rails_request("REMOTE_ADDR" => DIRECT, "HTTP_X_FORWARDED_FOR" => FORGED)
    # Rails on its own takes the header's word for it.
    assert_equal FORGED, forged.remote_ip
    assert_equal DIRECT, client_ip(forged)
    [
      { "HTTP_CLIENT_IP" => FORGED },
      { "HTTP_FORWARDED" => "for=#{FORGED}" },
      { "HTTP_X_FORWARDED_FOR" => "#{FORGED}, 10.0.0.5" },
      { "HTTP_X_FORWARDED_FOR" => FORGED, "HTTP_CLIENT_IP" => "192.0.2.50" },
      {}
    ].each do |headers|
      assert_equal DIRECT, client_ip(rails_request(headers.merge("REMOTE_ADDR" => DIRECT))), headers.inspect
    end
    assert_equal DIRECT, client_ip(rails_request("REMOTE_ADDR" => "::ffff:#{DIRECT}", "HTTP_X_FORWARDED_FOR" => FORGED))
    assert_equal "2001:db8:1:2::/64",
                 client_ip(rails_request("REMOTE_ADDR" => "2001:db8:1:2::9", "HTTP_X_FORWARDED_FOR" => FORGED))
    # A public proxy the app has not listed is counted as one client.
    assert_equal PROXY, client_ip(rails_request("REMOTE_ADDR" => PROXY, "HTTP_X_FORWARDED_FOR" => CLIENT))
  end

  def test_a_request_no_address_connected_for_is_attributed_by_rack
    # A Unix socket: Rack takes it for the app's own proxy, as before.
    socket = { "REMOTE_ADDR" => "unix:", "HTTP_X_FORWARDED_FOR" => CLIENT }
    assert_equal CLIENT, Rack::Request.new(socket.dup).ip
    assert_equal CLIENT, client_ip(rails_request(socket))
    assert_nil client_ip(ActionDispatch::Request.new({}))
  end

  def test_anything_else_is_attributed_as_before
    # A Rails request no RemoteIp middleware has seen answers with Rack's ip.
    assert_equal PROXY, client_ip(ActionDispatch::Request.new(ENV_THROUGH_PROXY.dup))
    # A plain Rack request, a Rack env Hash from a bare handler call, nothing.
    assert_equal PROXY, client_ip(Rack::Request.new(ENV_THROUGH_PROXY.dup))
    assert_equal "10.0.0.5", client_ip(ENV_THROUGH_PROXY)
    assert_equal "2001:db8:1:2::/64", client_ip("REMOTE_ADDR" => "2001:db8:1:2::9")
    assert_nil client_ip({})
    assert_nil client_ip(nil)
  end

  def test_a_request_rails_calls_a_spoofing_attempt_is_attributed_by_rack
    env = ENV_THROUGH_PROXY.merge("HTTP_CLIENT_IP" => "192.0.2.50")
    request = rails_request(env)
    assert_raises(ActionDispatch::RemoteIp::IpSpoofAttackError) { request.remote_ip }
    assert_equal PROXY, client_ip(request)
  end

  def test_the_hosts_own_client_ip_still_wins
    OpenReceive.config.client_ip = ->(request) { request.get_header("HTTP_CF_CONNECTING_IP") }
    env = ENV_THROUGH_PROXY.merge("HTTP_CF_CONNECTING_IP" => "2001:db8:9:9::1")
    assert_equal "2001:db8:9:9::/64", client_ip(rails_request(env))
    assert_equal "2001:db8:9:9::/64", client_ip(rails_request(env.merge("REMOTE_ADDR" => DIRECT)))
  end
end

# The production boot (Engine after_initialize) builds config.service. With the
# wallet's relay refusing connections, that boot used to raise
# WalletPreflightError and the app never answered. Now it boots, checkouts get
# the retryable 503, and the first checkout after the wait is served.
class WalletUnreachableAtBootTest < Minitest::Test
  include OpenReceivePaymentTestHelpers

  # Shaped like nwc-ruby's NotSentError, which the engine reads by name.
  class NotSentError < StandardError; end

  # Shaped like nwc-ruby's error for a wallet's coded refusal.
  class WalletServiceError < StandardError
    def code = "UNAUTHORIZED"
  end

  class RelayWallet < FakeWallet
    attr_accessor :down, :info
    attr_reader :preflights

    def initialize
      super
      @down = true
      @info = { "methods" => %w[make_invoice list_transactions] }
      @preflights = 0
      @handler = nil
    end

    def get_info
      @preflights += 1
      if @down
        raise NotSentError, "not sent: relay relay.test failed before the request was written " \
                            "(OpenSSL::SSL::SSLError: unexpected eof while reading)"
      end

      @info
    end

    def subscribe_notifications(&handler)
      @handler = handler
      :subscribed
    end
  end

  def setup
    reset_tables!
    @wallet = RelayWallet.new
    OpenReceive.configure do |config|
      config.authorize = ->(_context) { true }
      config.nwc_client = @wallet
      config.amount_for = ->(reference) { Order.exists?(reference) ? { "sats" => 100 } : nil }
      config.on_paid = ->(_settlement) {}
    end
  end

  def teardown
    OpenReceive.reset_config!
  end

  def create_checkout(reference)
    OpenReceive.config.request_handler.create_checkout(
      raw_body: JSON.generate("reference" => reference), request: JSON_REQUEST, request_id: "req-test"
    )
  end

  # Pretends the wait since the last failed check is over.
  def wait_out_the_retry
    service = OpenReceive.config.service
    service.instance_variable_set(:@wallet_failed_at, service.instance_variable_get(:@wallet_failed_at) - 60)
  end

  def test_the_boot_survives_and_checkouts_are_served_once_the_relay_answers
    _out, err = capture_io { OpenReceive.config.service }
    assert_includes err, "[openreceive] wallet.unreachable: OpenReceive could not reach the wallet's relay at start-up"
    assert_includes err, "The first checkout after 1 s tries again."
    refute_includes err, "Use a receive-only NWC connection"
    assert_match(/\AFAILED — the wallet check has not passed \(.*NotSentError: not sent/, OpenReceive.doctor_wallet_report)

    order = create_order
    status, _headers, body = create_checkout(order.id)
    assert_equal 503, status
    assert_equal ["WALLET_UNAVAILABLE", true], [body["code"], body["retryable"]]
    assert_equal "The payment service is not available. Please try again shortly.", body["message"]
    assert_equal 1, @wallet.preflights
    assert_empty OpenReceivePayment.all

    @wallet.down = false
    wait_out_the_retry
    capture_io do
      status, _headers, body = create_checkout(order.id)
    end
    assert_equal 201, status, body.inspect
    assert_equal 2, @wallet.preflights
    assert_equal "ok — the wallet answered and is receive-only", OpenReceive.doctor_wallet_report
  end

  # A wallet publishes its methods for anyone to read, so only a signed
  # request can show that the secret in the code is wrong.
  def test_doctor_fails_when_the_wallet_refuses_the_code
    @wallet.down = false
    capture_io { OpenReceive.config.service }
    @wallet.define_singleton_method(:list_transactions) do |_request|
      raise WalletServiceError, "UNAUTHORIZED: this public key has no wallet connected"
    end
    assert_match(/\AFAILED — the wallet refused this code \(UNAUTHORIZED\)/, OpenReceive.doctor_wallet_report)
  end

  def test_doctor_fails_when_the_wallet_never_answers_a_signed_request
    @wallet.down = false
    capture_io { OpenReceive.config.service }
    @wallet.define_singleton_method(:list_transactions) { |_request| raise Timeout::Error, "deadline" }
    assert_match(/\AFAILED — .*did not answer a signed request/, OpenReceive.doctor_wallet_report)
  end

  def test_doctors_proof_reads_one_history_row
    @wallet.down = false
    capture_io { OpenReceive.config.service }
    seen = []
    @wallet.define_singleton_method(:list_transactions) do |request|
      seen << request.fetch("limit")
      { "transactions" => [] }
    end
    assert_equal "ok — the wallet answered and is receive-only", OpenReceive.doctor_wallet_report
    assert_equal [1], seen
  end

  def test_a_later_check_refuses_a_spend_capable_wallet
    capture_io { OpenReceive.config.service }
    @wallet.down = false
    @wallet.info = { "methods" => %w[make_invoice list_transactions pay_invoice] }
    wait_out_the_retry
    status = nil
    _out, err = capture_io { status, = create_checkout(create_order.id) }
    assert_equal 503, status
    assert_includes err, "wallet.refused: OpenReceive reached the wallet's relay, but the wallet check failed"
    assert_includes err, "NOT receive-only"
    assert_empty OpenReceivePayment.all
  end

  def test_the_notifications_worker_does_not_subscribe_before_the_check_passes
    capture_io { OpenReceive.config.service }
    error = assert_raises(OpenReceive::Server::WalletFailureError) { OpenReceive.listen_for_notifications! }
    assert_equal "WALLET_UNAVAILABLE", error.code
    assert_nil @wallet.instance_variable_get(:@handler)

    @wallet.down = false
    wait_out_the_retry
    capture_io { assert_equal :subscribed, OpenReceive.listen_for_notifications! }
  end

  def test_a_wallet_that_is_wrong_still_stops_the_boot
    @wallet.down = false
    @wallet.info = { "methods" => %w[make_invoice list_transactions pay_invoice] }
    assert_raises(OpenReceive::Server::SpendCapableWalletError) { OpenReceive.config.service }
  end
end

class ReconcileTest < Minitest::Test
  include OpenReceivePaymentTestHelpers

  def setup
    reset_tables!
    @wallet = FakeWallet.new
    @fulfilled = []
    fulfilled = @fulfilled
    OpenReceive.configure do |config|
      config.authorize = ->(_context) { true }
      config.nwc_client = @wallet
      config.amount_for = ->(reference) { Order.exists?(reference) ? { "sats" => 100 } : nil }
      config.on_paid = ->(settlement) { fulfilled << settlement }
    end
  end

  def teardown
    OpenReceive.reset_config!
  end

  def pending_attempt(expires_at:)
    order = create_order
    hash = unique_hash
    commit!(order, hash, expires_at: expires_at)
    [order, hash]
  end

  def test_reconcile_applies_the_shared_decision_table_and_delivers_settlements
    now = Time.now.to_i
    grace = OpenReceive::Server::Reconciliation::EXPIRY_GRACE_SECONDS
    settled_order, settled_hash = pending_attempt(expires_at: now + 600)
    _failed_order, failed_hash = pending_attempt(expires_at: now + 600)
    _live_order, live_hash = pending_attempt(expires_at: now + 600)
    _gone_order, gone_hash = pending_attempt(expires_at: now - grace - 100)
    _stuck_order, stuck_hash = pending_attempt(expires_at: now - grace - 100)
    _stale_order, stale_hash = pending_attempt(expires_at: now - grace - 100)

    @wallet.add_transaction(settled_hash, state: "settled", settled_at: now - 5)
    @wallet.add_transaction(failed_hash, state: "failed")
    @wallet.add_transaction(stuck_hash, state: "pending")
    # A wallet record with no state at all: an ordinary abandoned invoice on a
    # wallet that never sets NIP-47 finality fields.
    @wallet.add_transaction(stale_hash, state: nil)
    # live_hash and gone_hash have no wallet transaction: not_found.

    # reconcile! returns the per-hash check results so callers (payments/check)
    # can serve a requested hash straight from the pass.
    checks = OpenReceive.reconcile!(now: now)
    assert_equal 6, checks.length
    checks_by_hash = checks.to_h { |check| [check.fetch("payment_hash"), check] }
    assert_equal "settled", checks_by_hash.fetch(settled_hash)["status"]
    assert_equal now - 5, checks_by_hash.fetch(settled_hash)["paid_at"]
    assert_equal "not_found", checks_by_hash.fetch(gone_hash)["status"]

    by_hash = ->(hash) { OpenReceivePayment.find_by(payment_hash: hash) }
    settled = by_hash.call(settled_hash)
    assert_equal "settled", settled.status
    assert_equal now - 5, settled.paid_at.to_i
    assert_equal [settled_order.id], @fulfilled.map(&:reference)

    failed = by_hash.call(failed_hash)
    assert_equal %w[failed wallet_reported_failed], [failed.status, failed.status_reason]

    assert_equal "pending", by_hash.call(live_hash).status

    gone = by_hash.call(gone_hash)
    assert_equal %w[expired not_found_after_expiry], [gone.status, gone.status_reason]

    stuck = by_hash.call(stuck_hash)
    assert_equal %w[attention unsettled_after_expiry], [stuck.status, stuck.status_reason]

    stale = by_hash.call(stale_hash)
    assert_equal %w[expired no_finality_after_expiry], [stale.status, stale.status_reason]

    # A second pass scans only the still-pending attempt and never re-fulfills.
    assert_equal 0, OpenReceive.reconcile!(now: now).length
    assert_equal 1, OpenReceive.reconcile!(now: now + 12).length
    assert_equal 1, @fulfilled.length
  end

  def test_a_truncated_scan_leaves_unseen_attempts_untouched
    now = Time.now.to_i
    grace = OpenReceive::Server::Reconciliation::EXPIRY_GRACE_SECONDS
    settled_order, settled_hash = pending_attempt(expires_at: now + 600)
    _unseen_order, unseen_hash = pending_attempt(expires_at: now - grace - 100)

    @wallet.add_transaction(settled_hash, state: "settled", settled_at: now - 5)
    19.times { @wallet.add_transaction(unique_hash, state: nil) }
    # A wallet that ignores `offset` serves the same full page forever: the
    # walk ends truncated, and unseen_hash is never proven absent.
    transactions = @wallet.transactions
    @wallet.define_singleton_method(:list_transactions) do |request|
      { "transactions" => transactions.first(Integer(request.fetch("limit", 20))) }
    end

    checks = OpenReceive.reconcile!(now: now)
    refute_includes checks.map { |check| check["payment_hash"] }, unseen_hash

    # Absence from a truncated pass is no information: the attempt stays
    # pending however far past expiry-plus-grace the pass observed it.
    assert_equal "pending", OpenReceivePayment.find_by(payment_hash: unseen_hash).status
    # Rows the truncated walk DID see still settle.
    assert_equal "settled", OpenReceivePayment.find_by(payment_hash: settled_hash).status
    assert_equal [settled_order.id], @fulfilled.map(&:reference)
  end

  def test_reconcile_pads_the_scan_window_until_by_the_overlap
    now = Time.now.to_i
    _order, hash = pending_attempt(expires_at: now + 600)
    @wallet.add_transaction(hash, state: "settled", settled_at: now - 5)
    requests = []
    original = @wallet.method(:list_transactions)
    @wallet.define_singleton_method(:list_transactions) do |request|
      requests << request
      original.call(request)
    end

    OpenReceive.reconcile!(now: now, overlap_seconds: 60)
    refute_empty requests
    # Mirrors the JS scan window: `until` is the observation instant plus the
    # overlap, so wallet-side clock skew cannot hide a fresh settlement.
    assert(requests.all? { |request| request["from"] == 0 && !request.key?("until") })
  end

  def test_a_failed_wallet_scan_closes_nothing
    now = Time.now.to_i
    _order, hash = pending_attempt(expires_at: now - 9_999)
    @wallet.define_singleton_method(:list_transactions) { |_request| raise "relay down" }

    # Wallet failures normalize to the shared error vocabulary but still abort
    # the pass so nothing closes.
    assert_equal({ "reason" => "scan_failed" }, OpenReceive.gated_reconcile!(now: now))
    assert_equal "pending", OpenReceivePayment.find_by(payment_hash: hash).status
  end

  def test_reconcile_job_wraps_one_pass
    require "active_job"
    require_relative "../app/jobs/openreceive/reconcile_job"
    ActiveJob::Base.logger = Logger.new(IO::NULL)
    now = Time.now.to_i
    _order, hash = pending_attempt(expires_at: now + 600)
    @wallet.add_transaction(hash, state: "settled", settled_at: now - 1)

    OpenReceive::ReconcileJob.perform_now

    assert_equal "settled", OpenReceivePayment.find_by(payment_hash: hash).status
    assert_equal 1, @fulfilled.length
  end

  # One wallet row the normalizer drops, next to a settled attempt the walk
  # can read and an attempt past expiry plus grace that has no readable row.
  def reconcile_with_a_dropped_row(dropped)
    now = Time.now.to_i
    grace = OpenReceive::Server::Reconciliation::EXPIRY_GRACE_SECONDS
    settled_order, settled_hash = pending_attempt(expires_at: now + 600)
    _gone_order, gone_hash = pending_attempt(expires_at: now - grace - 100)
    @wallet.add_transaction(settled_hash, state: "settled", settled_at: now - 5)
    @wallet.transactions << dropped.call(gone_hash)
    OpenReceive.reconcile!(now: now)
    assert_equal "settled", OpenReceivePayment.find_by(payment_hash: settled_hash).status
    assert_equal [settled_order.id], @fulfilled.map(&:reference)
    OpenReceivePayment.find_by(payment_hash: gone_hash)
  end

  def test_a_dropped_row_carrying_an_attempt_hash_closes_nothing_by_absence
    # The attempt's own row was dropped (here: an amount the normalizer cannot
    # read). It may be the paid row, so the pass must not close it expired.
    gone = reconcile_with_a_dropped_row(lambda do |hash|
      { "type" => "incoming", "payment_hash" => hash, "amount" => "garbage", "state" => "settled" }
    end)
    assert_equal "pending", gone.status
  end

  def test_a_dropped_row_without_a_readable_hash_closes_nothing_by_absence
    gone = reconcile_with_a_dropped_row(->(_hash) { { "type" => "incoming", "payment_hash" => "not-hex" } })
    assert_equal "pending", gone.status
  end

  def test_a_dropped_row_naming_another_invoice_still_lets_absence_close
    gone = reconcile_with_a_dropped_row(lambda do |_hash|
      { "type" => "incoming", "payment_hash" => "e" * 64, "amount" => "garbage" }
    end)
    assert_equal %w[expired not_found_after_expiry], [gone.status, gone.status_reason]
  end
end

class ReconcileScanSliceTest < Minitest::Test
  # Two full pages: the first holds the paid attempt, the walk is cut at one
  # page per slice, and the other attempt is never listed.
  class TwoPageWallet
    def initialize(paid_hash)
      @rows = Array.new(40) do |index|
        { "type" => "incoming", "payment_hash" => format("%064x", index + 1), "amount_msats" => 1000,
          "transaction_state" => "settled", "created_at" => 1000, "settled_at" => 1100 }
      end
      @rows[3] = @rows[3].merge("payment_hash" => paid_hash, "settled_at" => 1200)
    end

    def list_transactions(request)
      { "transactions" => @rows.drop(Integer(request.fetch("offset", 0))).first(20) }
    end
  end

  def test_an_undelivered_settlement_is_delivered_again_by_the_next_slice
    paid = "a" * 64
    service = OpenReceive::Server::Service.new(nwc_client: TwoPageWallet.new(paid), clock: -> { 1000 })
    attempts = [paid, "b" * 64].map do |hash|
      { "payment_hash" => hash, "created_at" => 1000, "expires_at" => 1600, "created_at_source" => "wallet" }
    end
    window = OpenReceive::ReconcileScan.new_window(attempts, 1000, 60)
    deliveries = []
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 60

    # The host's delivery fails on the first slice (an on_paid that raised).
    _checks, complete, = OpenReceive::ReconcileScan.slice(service, window, max_pages: 1, deadline: deadline,
      on_finality: ->(check) { deliveries << check.fetch("payment_hash") })
    refute complete
    refute window.fetch("observations").key?(paid), "finality is never kept as an observation"

    # The resumed slice reads the paid row again and delivers it again.
    checks, = OpenReceive::ReconcileScan.slice(service, JSON.parse(JSON.generate(window)), max_pages: 2,
      deadline: deadline, on_finality: ->(check) { deliveries << check.fetch("payment_hash") })
    assert_equal [paid, paid], deliveries
    assert_equal "settled", checks.find { |check| check["payment_hash"] == paid }&.fetch("status")
  end
end

class NotificationsTest < Minitest::Test
  include OpenReceivePaymentTestHelpers

  # FakeWallet plus NWC-02 notification support: captures the subscription,
  # lets tests push notifications through the stored handler, and counts
  # list_transactions calls so tests can prove direct settlement never scans.
  class NotifyingWallet < FakeWallet
    attr_reader :list_transactions_calls

    def initialize
      super
      @list_transactions_calls = 0
    end

    def list_transactions(request)
      @list_transactions_calls += 1
      super
    end

    def subscribe_notifications(&handler)
      @handler = handler
      :subscribed
    end

    def notify(notification)
      @handler.call(notification)
    end
  end

  def setup
    reset_tables!
    @wallet = NotifyingWallet.new
    @fulfilled = []
    fulfilled = @fulfilled
    OpenReceive.configure do |config|
      config.authorize = ->(_context) { true }
      config.nwc_client = @wallet
      config.amount_for = ->(reference) { Order.exists?(reference) ? { "sats" => 100 } : nil }
      config.on_paid = ->(settlement) { fulfilled << settlement }
    end
  end

  def teardown
    OpenReceive.reset_config!
  end

  def test_settled_notification_payload_settles_directly_with_zero_wallet_scans
    now = Time.now.to_i
    order = create_order
    hash = unique_hash
    commit!(order, hash, expires_at: now + 600)
    # Deliberately no wallet transaction: only direct settlement can settle.

    assert_equal :subscribed, OpenReceive.listen_for_notifications!

    # A payload satisfying the settlement rule settles the pending attempt
    # directly over the authenticated notification channel.
    @wallet.notify(
      "notification_type" => "payment_received",
      "notification" => {
        "type" => "incoming", "payment_hash" => hash, "amount" => 100_000,
        "state" => "settled", "settled_at" => now - 1, "preimage" => "corroborating-only"
      }
    )

    payment = OpenReceivePayment.find_by(payment_hash: hash)
    assert_equal "settled", payment.status
    assert_equal now - 1, payment.paid_at.to_i
    assert_equal [order.id], @fulfilled.map(&:reference)
    assert_equal 0, @wallet.list_transactions_calls,
                 "direct settlement must not scan the wallet for that invoice"
    assert_empty OpenReceivePayment.reconcilable_attempts
  end

  def test_a_notification_whose_settled_at_has_a_fraction_of_a_second_settles
    now = Time.now.to_i
    order = create_order
    hash = unique_hash
    commit!(order, hash, expires_at: now + 600)
    OpenReceive.listen_for_notifications!

    @wallet.notify(
      "notification_type" => "payment_received",
      "notification" => {
        "type" => "incoming", "payment_hash" => hash, "amount" => 100_000,
        "created_at" => now - 60.75, "settled_at" => now - 1 + 0.5
      }
    )

    payment = OpenReceivePayment.find_by(payment_hash: hash)
    assert_equal "settled", payment.status
    assert_equal now - 1, payment.paid_at.to_i
    assert_equal [order.id], @fulfilled.map(&:reference)
    assert_equal 0, @wallet.list_transactions_calls
  end

  def test_notification_without_a_finality_signal_falls_back_to_reconcile
    now = Time.now.to_i
    order = create_order
    hash = unique_hash
    commit!(order, hash, expires_at: now + 600)
    @wallet.add_transaction(hash, state: "settled", settled_at: now - 1)

    OpenReceive.listen_for_notifications!

    # A preimage alone is corroborating evidence, never finality; the
    # reconcile! wallet scan is what settles.
    @wallet.notify(
      "notification_type" => "payment_received",
      "notification" => { "payment_hash" => hash, "preimage" => "corroborating-only" }
    )

    payment = OpenReceivePayment.find_by(payment_hash: hash)
    assert_equal "settled", payment.status
    assert_equal [order.id], @fulfilled.map(&:reference)
    assert_operator @wallet.list_transactions_calls, :>, 0,
                    "a non-final payload must trigger the bounded wallet scan"
  end

  def test_settled_payload_for_an_unknown_hash_only_triggers_a_scan
    now = Time.now.to_i
    order = create_order
    hash = unique_hash
    commit!(order, hash, expires_at: now + 600)

    OpenReceive.listen_for_notifications!
    unknown = unique_hash
    @wallet.notify(
      "notification_type" => "payment_received",
      "notification" => { "payment_hash" => unknown, "state" => "settled", "settled_at" => now }
    )

    assert_equal "pending", OpenReceivePayment.find_by(payment_hash: hash).status
    assert_empty @fulfilled
    assert_operator @wallet.list_transactions_calls, :>, 0
  end

  def test_payment_received_notification_without_a_payload_wakes_reconcile_and_settles
    now = Time.now.to_i
    order = create_order
    hash = unique_hash
    commit!(order, hash, expires_at: now + 600)
    @wallet.add_transaction(hash, state: "settled", settled_at: now - 1)

    OpenReceive.listen_for_notifications!

    # Hash-only notification: a wake-up hint; the reconcile! wallet scan settles.
    @wallet.notify(
      "notification_type" => "payment_received",
      "notification" => { "payment_hash" => hash }
    )

    payment = OpenReceivePayment.find_by(payment_hash: hash)
    assert_equal "settled", payment.status
    assert_equal [order.id], @fulfilled.map(&:reference)
  end

  def test_other_notification_types_never_wake_reconcile
    now = Time.now.to_i
    order = create_order
    hash = unique_hash
    commit!(order, hash, expires_at: now + 600)
    @wallet.add_transaction(hash, state: "settled", settled_at: now - 1)

    OpenReceive.listen_for_notifications!
    @wallet.notify("notification_type" => "payment_sent", "notification" => {})

    assert_equal "pending", OpenReceivePayment.find_by(payment_hash: hash).status
    assert_empty @fulfilled
  end

  def test_unsupported_client_raises_a_clear_error
    OpenReceive.config.nwc_client = FakeWallet.new
    error = assert_raises(OpenReceive::ConfigurationError) { OpenReceive.listen_for_notifications! }
    assert_match(/does not support NWC-02 notifications/, error.message)
    assert_match(/ReconcileJob/, error.message)
  end

end

class NotificationsWorkerBackoffTest < Minitest::Test
  def test_the_delay_doubles_per_consecutive_failure_and_caps
    delays = []
    previous = nil
    8.times do
      previous = OpenReceive.notifications_retry_delay(previous, 0.2)
      delays << previous
    end
    assert_equal [1, 2, 4, 8, 16, 32, 60, 60], delays
  end

  def test_the_delay_resets_after_a_healthy_subscription_period
    healthy = OpenReceive::NOTIFICATIONS_MAX_BACKOFF_SECONDS
    assert_equal 1, OpenReceive.notifications_retry_delay(60, healthy)
    assert_equal 1, OpenReceive.notifications_retry_delay(60, healthy + 3600)
    assert_equal 60, OpenReceive.notifications_retry_delay(60, healthy - 1)
  end

  def test_the_worker_loop_uses_the_shared_retry_delay
    source = File.read(File.expand_path("../lib/tasks/openreceive.rake", __dir__))
    assert_includes source, "OpenReceive.notifications_retry_delay"
    refute_includes source, "backoff = [backoff * 2"
  end

  # The seconds between the worker's periodic passes. `sleep 0` ran the passes
  # back to back, and a negative number ended the pass thread at its first
  # sleep while the worker went on listening, with no periodic pass behind it.
  # Both are refused before the worker starts, as Django's worker refuses them.
  def test_the_reconcile_interval_must_be_a_positive_whole_number_of_seconds
    name = "OPENRECEIVE_NOTIFICATIONS_RECONCILE_INTERVAL_SECONDS"
    assert_equal 15, OpenReceive.notifications_reconcile_interval_seconds({})
    assert_equal 15, OpenReceive.notifications_reconcile_interval_seconds(name => "  ")
    assert_equal 30, OpenReceive.notifications_reconcile_interval_seconds(name => " 30 ")
    ["0", "-5", "1.5", "soon"].each do |raw|
      error = assert_raises(OpenReceive::ConfigurationError, raw) do
        OpenReceive.notifications_reconcile_interval_seconds(name => raw)
      end
      assert_includes error.message, name
      assert_includes error.message, raw.inspect
    end
    source = File.read(File.expand_path("../lib/tasks/openreceive.rake", __dir__))
    assert_includes source, "interval = OpenReceive.notifications_reconcile_interval_seconds"
    refute_includes source, "Integer(ENV.fetch("
  end
end

# The default Ruby wallet client: OpenReceive builds nwc-ruby from NWC_URI and
# wraps it in OpenReceive::NwcRubyReceiveClient. nwc-ruby's listener is named
# subscribe_to_notifications and yields a value object rather than the NWC-02
# wire hash, so the adapter is what makes push settlement work at all here.
class NwcRubyAdapterNotificationsTest < Minitest::Test
  include OpenReceivePaymentTestHelpers

  # Shaped like NwcRuby::NIP47::Notification: the type, plus the raw NWC-02
  # `notification` object as `data`.
  class NwcRubyNotification
    attr_reader :type, :data

    def initialize(type:, data:)
      @type = type
      @data = data
    end
  end

  # Shaped like NwcRuby::Client: keyword params, and a keyword-only listener
  # that takes a block.
  class NwcRubyStyleWallet
    attr_reader :list_transactions_calls

    def initialize
      @list_transactions_calls = 0
      @handler = nil
    end

    # Receive-only: the worker runs the wallet check before it subscribes.
    def get_info
      { "methods" => %w[make_invoice list_transactions], "notifications" => %w[payment_received] }
    end

    def subscribe_to_notifications(since: Time.now.to_i, kinds: [23_196, 23_197], &block)
      raise ArgumentError, "block required" unless block

      _ = [since, kinds]
      @handler = block
      :subscribed
    end

    def list_transactions(**_params)
      @list_transactions_calls += 1
      { "transactions" => [] }
    end

    def notify(type, payload)
      @handler.call(NwcRubyNotification.new(type: type, data: payload))
    end
  end

  def setup
    reset_tables!
    @wallet = NwcRubyStyleWallet.new
    @fulfilled = []
    fulfilled = @fulfilled
    OpenReceive.configure do |config|
      config.authorize = ->(_context) { true }
      config.nwc_client = OpenReceive::NwcRubyReceiveClient.new(client: @wallet)
      config.amount_for = ->(reference) { Order.exists?(reference) ? { "sats" => 100 } : nil }
      config.on_paid = ->(settlement) { fulfilled << settlement }
    end
  end

  def teardown
    OpenReceive.reset_config!
  end

  def test_nwc_ruby_notification_object_settles_directly_with_zero_wallet_scans
    now = Time.now.to_i
    order = create_order
    hash = unique_hash
    commit!(order, hash, expires_at: now + 600)

    assert_equal :subscribed, OpenReceive.listen_for_notifications!

    @wallet.notify(
      "payment_received",
      "type" => "incoming", "state" => "settled", "payment_hash" => hash,
      "amount" => 100_000, "settled_at" => now - 1, "preimage" => "corroborating-only"
    )

    payment = OpenReceivePayment.find_by(payment_hash: hash)
    assert_equal "settled", payment.status
    assert_equal now - 1, payment.paid_at.to_i
    assert_equal [order.id], @fulfilled.map(&:reference)
    assert_equal 0, @wallet.list_transactions_calls,
                 "direct settlement must not scan the wallet for that invoice"
  end

  def test_payment_sent_never_reaches_the_engine
    now = Time.now.to_i
    order = create_order
    hash = unique_hash
    commit!(order, hash, expires_at: now + 600)

    OpenReceive.listen_for_notifications!
    # Same payment_hash, wrong direction: the adapter filters to the requested
    # type, so this cannot settle and cannot even wake a scan.
    @wallet.notify(
      "payment_sent",
      "type" => "outgoing", "state" => "settled", "payment_hash" => hash, "settled_at" => now
    )

    assert_equal "pending", OpenReceivePayment.find_by(payment_hash: hash).status
    assert_empty @fulfilled
    assert_equal 0, @wallet.list_transactions_calls
  end
end

# The engine's mounted routes are the same contract the OpenAPI document
# describes. Without this, a `get` where the spec says `post` (or a dropped
# route) only surfaces as a 404/405 in someone's app.
class OpenReceiveRailsRouteContractTest < Minitest::Test
  OPENAPI_PATH = File.expand_path("../../../../spec/openapi/openreceive-http.v1.yaml", __dir__)
  ROUTES_PATH = File.expand_path("../config/routes.rb", __dir__)

  # Read the engine's route DSL directly: a bare gem test has no booted Rails
  # app to reflect over, and the DSL file is the thing that must not drift.
  def test_engine_routes_match_the_openapi_contract
    spec = YAML.safe_load(File.read(OPENAPI_PATH))
    expected = spec.fetch("paths").flat_map do |path, operations|
      operations.keys.select { |verb| %w[get post].include?(verb) }
                .map { |verb| [verb.upcase, path.sub(%r{\A/}, "")] }
    end.sort

    actual = File.read(ROUTES_PATH).scan(/^\s*(get|post)\s+"([^"]+)"/).map do |verb, path|
      [verb.upcase, path]
    end.sort

    assert_equal expected, actual,
                 "engine routes drifted from spec/openapi/openreceive-http.v1.yaml"
  end
end

class OpenReceiveRailsGeneratorTemplateTest < Minitest::Test
  TEMPLATE_ROOT = File.expand_path(
    "../lib/generators/openreceive/install/templates",
    __dir__
  )

  TemplateContext = Struct.new(
    :migration_version,
    :schema_version,
    :payment_hash_check_sql,
    :mysql_adapter?,
    keyword_init: true
  ) do
    # Mirrors InstallGenerator#fulfillment_note, minus the ASCII-8BIT tagging
    # Thor's binread templates need; these tests read templates as UTF-8.
    def fulfillment_note(prefix)
      OpenReceive::FulfillmentNote.render(prefix: prefix)
    end

    def render(path)
      ERB.new(File.read(path), trim_mode: "-").result(binding)
    end
  end

  def setup
    @context = TemplateContext.new(
      migration_version: "7.1",
      schema_version: OpenReceive::Server::PAYMENTS_SCHEMA_VERSION,
      payment_hash_check_sql: '      "payment_hash ~ \'^[0-9a-f]{64}$\'"',
      mysql_adapter?: false
    )
  end

  def test_payment_model_is_engine_owned_not_generated
    refute File.exist?(File.join(TEMPLATE_ROOT, "payment.rb"))
    model = File.read(File.expand_path("../app/models/open_receive_payment.rb", __dir__))
    assert_includes model, 'self.table_name = "openreceive_payments"'
    assert_includes model, "self.filter_attributes += [:swap_data]"
    assert_includes model, 'super.except("swap_data")'
    # The per-reference lock is OpenReceive's own.
    assert_includes model, "def self.with_reference_lock"
    assert_includes model, "pg_advisory_xact_lock(hashtextextended(?, ?))"
    refute_includes model, "order.with_lock"
    refute_includes model, "order_class"
    refute_includes model, "constantize"
  end

  def test_migration_has_status_columns_and_many_attempts_per_order
    rendered = @context.render(File.join(TEMPLATE_ROOT, "migration.rb"))
    assert_includes rendered, "t.string :reference, null: false"
    assert_includes rendered, 't.string :status, null: false, default: "pending"'
    assert_includes rendered, "t.string :status_reason"
    assert_includes rendered, "add_index :openreceive_payments, :payment_hash, unique: true"
    assert_includes rendered, "add_index :openreceive_payments, [:status, :created_at]"
    assert_includes rendered, "t.json :checkout_data, null: false"
    assert_includes rendered, "t.string :client_ip"
    # The limiter windows on the immutable insert stamp, never the
    # wallet-reported created_at or the moving updated_at.
    assert_includes rendered, "t.datetime :inserted_at, null: false"
    assert_includes rendered, "add_index :openreceive_payments, [:client_ip, :inserted_at]"
    refute_includes rendered, "[:reference], unique: true"
    refute_includes rendered, "add_foreign_key"
    refute_includes rendered, "REFERENCES"
    RubyVM::InstructionSequence.compile(rendered)
  end

  def test_migration_backstops_the_engine_invariants_in_the_database
    rendered = @context.render(File.join(TEMPLATE_ROOT, "migration.rb"))
    assert_includes rendered, "status IN ('pending', 'settled', 'expired', 'failed', 'attention')"
    assert_includes rendered, "openreceive_payments_payment_hash_check"
    # The adapter branch is hoisted to a local, so the constraint call reads as
    # one argument list rather than an if/else spliced into the middle of one.
    assert_includes rendered, "    hash_check =\n      \"payment_hash"
    assert_includes rendered, "    add_check_constraint :openreceive_payments, hash_check,"
    assert_includes rendered, "INSERT INTO openreceive_meta (key, value, rev)"
    assert_includes rendered, "'schema_version', '#{OpenReceive::Server::PAYMENTS_SCHEMA_VERSION}'"
    # Liveness is time-dependent (a superseded row stays pending with a future
    # expires_at), so no uniqueness over live attempts may be added here.
    refute_includes rendered, "unique: true, where:"
    RubyVM::InstructionSequence.compile(rendered)
  end

  def test_migration_creates_both_engine_tables_in_one_file
    rendered = @context.render(File.join(TEMPLATE_ROOT, "migration.rb"))
    assert_includes rendered, "class CreateOpenReceiveTables < ActiveRecord::Migration[7.1]"
    assert_includes rendered, "create_table :openreceive_payments"
    assert_includes rendered, "create_table :openreceive_meta, id: false"
    assert_includes rendered, "t.string :key, null: false, primary_key: true"
    assert_includes rendered, "t.bigint :rev, null: false, default: 0"
  end

  def test_initializer_uses_the_simple_host_contract_and_mentions_reconciliation
    rendered = @context.render(File.join(TEMPLATE_ROOT, "initializer.rb"))
    assert_includes rendered, "config.authorize"
    assert_includes rendered, "config.amount_for"
    refute_includes rendered, "load_order"
    assert_includes rendered, "config.on_paid"
    assert_includes rendered, "OpenReceive::ReconcileJob"
    assert_includes rendered, "openreceive:reconcile"
    refute_includes rendered, "resolve_checkout"
    refute_includes rendered, "on_checkout_created"
    refute_match(/after_initialize\s+do/, rendered)
    assert_includes rendered, 'config.parent_controller = "ApplicationController"'
    RubyVM::InstructionSequence.compile(rendered)
  end

  def test_engine_boots_fail_closed_and_warns_on_the_logging_placeholder
    source = File.read(File.expand_path("../lib/openreceive/engine.rb", __dir__))
    assert_includes source, "config.after_initialize"
    assert_includes source, "if ::Rails.env.production?"
    assert_includes source, "OpenReceive.preflight_skip_reason"
    assert_includes source, "OpenReceive.config.service"
    assert_includes source, "LOGGING_ON_PAID"

    rendered = @context.render(File.join(TEMPLATE_ROOT, "initializer.rb"))
    assert_includes rendered, "config.on_paid = OpenReceive::LOGGING_ON_PAID"
  end

  # The same treatment for the OTHER generated placeholder. An allow-all
  # `authorize` lets anyone holding an order id mint invoices, poll status and
  # request refunds for it — safe only while references are unguessable — and
  # docs/guides/authorization.md is emphatic about it. Making it a named
  # constant is what lets the engine notice it is still in place and say so.
  def test_engine_warns_on_the_generated_allow_all_authorize_placeholder
    configuration = File.read(
      File.expand_path("../lib/openreceive/configuration.rb", __dir__)
    )
    assert_includes configuration, "ALLOW_ALL_AUTHORIZE = ->(_context) { true }"
    assert_equal true, OpenReceive::ALLOW_ALL_AUTHORIZE.call({ action: "checkout.create" })

    source = File.read(File.expand_path("../lib/openreceive/engine.rb", __dir__))
    assert_includes source, "OpenReceive.config.authorize.equal?(OpenReceive::ALLOW_ALL_AUTHORIZE)"

    rendered = @context.render(File.join(TEMPLATE_ROOT, "initializer.rb"))
    assert_includes rendered, "config.authorize = OpenReceive::ALLOW_ALL_AUTHORIZE"
    # The literal lambda is what the engine could not detect.
    refute_includes rendered, "config.authorize = ->(_context) { true }"
  end

  # The host's protect_from_forgery applies to the engine's routes unchanged
  # (the browser client sends X-CSRF-Token from csrf_meta_tags); a failed check
  # answers with the shared 403 contract, not the StandardError 500.
  def test_engine_application_controller_inherits_forgery_protection
    source = File.read(
      File.expand_path("../app/controllers/openreceive/application_controller.rb", __dir__)
    )
    refute_includes source, "skip_forgery_protection"
    assert_includes source, "rescue_from ActionController::InvalidAuthenticityToken"
    assert_includes source, "eager-loads this class before after_initialize"
  end

  def test_generator_exposes_skip_options_only
    source = File.read(
      File.expand_path(
        "../lib/generators/openreceive/install/install_generator.rb",
        __dir__
      )
    )
    assert_includes source, "migration_template"
    assert_includes source, "skip_migration"
    assert_includes source, "db/migrate/create_openreceive_tables.rb"
    refute_includes source, "skip_payment_model"
    refute_includes source, "payment.rb"
    refute_includes source, "order_model"
  end
end

class OpportunisticReconcileTest < Minitest::Test
  include OpenReceivePaymentTestHelpers

  def setup
    reset_tables!
    @wallet = FakeWallet.new
    @fulfilled = []
    fulfilled = @fulfilled
    OpenReceive.configure do |config|
      config.authorize = ->(_context) { true }
      config.nwc_client = @wallet
      config.amount_for = ->(reference) { Order.exists?(reference) ? { "sats" => 100 } : nil }
      config.on_paid = ->(settlement) { fulfilled << settlement }
    end
  end

  def teardown
    OpenReceive.reset_config!
  end

  def pending_attempt(expires_at:)
    order = create_order
    hash = unique_hash
    commit!(order, hash, expires_at: expires_at)
    [order, hash]
  end

  def count_wallet_scans!
    scans = { count: 0 }
    original = @wallet.method(:list_transactions)
    @wallet.define_singleton_method(:list_transactions) do |request|
      scans[:count] += 1
      original.call(request)
    end
    scans
  end

  def test_gate_two_workers_share_one_scan_per_interval
    now = Time.now.to_i
    assert OpenReceiveMeta.claim_reconcile_gate(now: now, interval_seconds: 2)
    # A second Puma worker at the same instant loses (gate_busy) — every worker
    # shares the one durable openreceive_meta row.
    refute OpenReceiveMeta.claim_reconcile_gate(now: now, interval_seconds: 2)
    refute OpenReceiveMeta.claim_reconcile_gate(now: now + 1, interval_seconds: 2)
    refute OpenReceiveMeta.claim_reconcile_gate(now: now + 2, interval_seconds: 2)
    assert OpenReceiveMeta.claim_reconcile_gate(now: now + 10, interval_seconds: 2)
  end

  def test_gate_interval_runs_from_the_end_of_a_slow_pass
    now = Time.now.to_i
    claim = OpenReceiveMeta.claim_reconcile_gate(now: now, interval_seconds: 3)
    # A slow relay: the pass releases five seconds after its claim, past the interval.
    assert OpenReceiveMeta.checkpoint_reconcile_gate(claim, claim.fetch("scheduler"), now: now + 5, release: true)
    refute OpenReceiveMeta.claim_reconcile_gate(now: now + 6, interval_seconds: 3)
    assert OpenReceiveMeta.claim_reconcile_gate(now: now + 8, interval_seconds: 3)
  end

  def test_gate_treats_a_far_future_claim_as_stale
    now = Time.now.to_i
    assert OpenReceiveMeta.claim_reconcile_gate(now: now + 3600, interval_seconds: 2)
    # A rolled-back clock reads a claim stamped far in the future. Beyond the
    # skew tolerance it is a backwards clock step, not a fresh claim — the gate
    # must not park busy until wall-clock time catches up.
    assert OpenReceiveMeta.claim_reconcile_gate(now: now, interval_seconds: 2)
  end

  def test_gate_honors_a_slightly_future_claim_within_the_skew_tolerance
    now = Time.now.to_i
    assert OpenReceiveMeta.claim_reconcile_gate(now: now + 30, interval_seconds: 2)
    refute OpenReceiveMeta.claim_reconcile_gate(now: now, interval_seconds: 2)
  end

  def test_maybe_reconcile_skips_without_pending_and_without_a_wallet_call
    scans = count_wallet_scans!
    assert_equal({ "reason" => "no_pending" }, OpenReceive.maybe_reconcile!)
    assert_equal 0, scans[:count]
  end

  def test_maybe_reconcile_runs_one_gated_pass_then_gate_busy
    now = Time.now.to_i
    _order, hash = pending_attempt(expires_at: now + 600)
    @wallet.add_transaction(hash, state: "settled", settled_at: now - 5)
    scans = count_wallet_scans!

    result = OpenReceive.maybe_reconcile!(now: now)
    assert_equal "ran", result.fetch("reason")
    checked = result.fetch("checks").find { |check| check["payment_hash"] == hash }
    assert_equal ["settled", now - 5], [checked["status"], checked["paid_at"]]
    assert_equal 1, @fulfilled.length
    scans_after_pass = scans[:count]
    assert scans_after_pass >= 1

    # A rapid second call inside the 3s interval never touches the wallet.
    _other_order, _other_hash = pending_attempt(expires_at: now + 600)
    assert_equal({ "reason" => "gate_busy" }, OpenReceive.maybe_reconcile!(now: now))
    assert_equal scans_after_pass, scans[:count]
  end

  def test_maybe_reconcile_never_raises_and_leaves_the_gate_claimed
    now = Time.now.to_i
    pending_attempt(expires_at: now + 600)
    @wallet.define_singleton_method(:list_transactions) { |_request| raise "relay down" }

    quiet do
      assert_equal({ "reason" => "scan_failed" }, OpenReceive.maybe_reconcile!(now: now))
    end
    # claimed_at stays: a broken wallet cannot stampede scans.
    refute OpenReceiveMeta.claim_reconcile_gate(now: now, interval_seconds: 2)
  end

  def test_maybe_reconcile_disabled_by_configuration
    OpenReceive.config.opportunistic_reconcile = false
    pending_attempt(expires_at: Time.now.to_i + 600)
    scans = count_wallet_scans!
    assert_equal({ "reason" => "disabled" }, OpenReceive.maybe_reconcile!)
    assert_equal 0, scans[:count]
  end

  def test_check_payment_serves_the_requested_hash_from_the_pass
    now = Time.now.to_i
    order, hash = pending_attempt(expires_at: now + 600)
    @wallet.add_transaction(hash, state: "settled", settled_at: now - 5)
    reconcile_pass = OpenReceive.maybe_reconcile!(now: now)
    assert_equal "ran", reconcile_pass.fetch("reason")

    scans = count_wallet_scans!
    status, _headers, body = OpenReceive.config.request_handler.check_payment(
      raw_body: JSON.generate("reference" => order.id, "payment_hash" => hash),
      request: JSON_REQUEST, request_id: "req-pass",
      reconcile_pass: reconcile_pass,
      attempt_status: ->(_hash) { flunk "the pass winner must not fall back to the row" }
    )
    assert_equal 200, status
    assert_equal "settled", body.fetch("status")
    assert_equal now - 5, body.fetch("paid_at")
    refute_nil body["details"], "the gate winner serves details from the pass"
    # The route consumed the dispatch-level pass: no extra per-invoice wallet walk.
    assert_equal 0, scans[:count]
  end

  # spec/openapi: PaymentCheck and everything under it is closed
  # (additionalProperties: false). Whatever serves the answer (the pass that
  # found the invoice settled, the pass that saw it still unpaid, the pass that
  # did not see it, the row while the gate is busy), the body carries only what
  # the schema declares, in the types it declares.
  def test_every_payments_check_answer_fits_the_openapi_schema
    now = Time.now.to_i
    attempt_status = lambda do |requested|
      payment = OpenReceivePayment.find_by(payment_hash: requested.to_s.downcase)
      payment.nil? ? nil : { "status" => payment.status, "paid_at" => payment.paid_at&.to_i }.compact
    end
    check = lambda do |order, hash, pass|
      status, _headers, body = OpenReceive.config.request_handler.check_payment(
        raw_body: JSON.generate("reference" => order.id, "payment_hash" => hash),
        request: JSON_REQUEST, request_id: "req-schema", reconcile_pass: pass, attempt_status: attempt_status
      )
      assert_equal 200, status
      # As it goes on the wire.
      JSON.parse(JSON.generate(body))
    end
    spec = YAML.safe_load(File.read(OpenReceiveRailsRouteContractTest::OPENAPI_PATH))
    schema = spec.dig("components", "schemas", "PaymentCheck")

    seen_unpaid_order, seen_unpaid = pending_attempt(expires_at: now + 600)
    @wallet.add_transaction(seen_unpaid, state: "pending")
    unseen_order, unseen = pending_attempt(expires_at: now + 600)
    pass = OpenReceive.maybe_reconcile!(now: now)
    assert_equal "ran", pass.fetch("reason")
    assert_equal [seen_unpaid, unseen].sort, pass.fetch("checks").map { |checked| checked.fetch("payment_hash") }.sort
    pass.fetch("checks").each { |checked| assert_empty checked.keys.grep(/\A_|coverage/) }

    seen_unpaid_body = check.call(seen_unpaid_order, seen_unpaid, pass)
    assert_equal "pending", seen_unpaid_body.fetch("status")
    assert_equal now, seen_unpaid_body.fetch("details").fetch("observed_at")
    assert_equal({ "payment_hash" => seen_unpaid, "transaction_state" => "pending" },
                 seen_unpaid_body.fetch("details").fetch("transaction"))
    unseen_body = check.call(unseen_order, unseen, pass)
    assert_equal "pending", unseen_body.fetch("status")
    busy_body = check.call(unseen_order, unseen, { "reason" => "gate_busy" })

    @wallet.settle!(seen_unpaid, at: now - 5)
    settled_pass = OpenReceive.maybe_reconcile!(now: now + 30)
    assert_equal "ran", settled_pass.fetch("reason")
    settled_body = check.call(seen_unpaid_order, seen_unpaid, settled_pass)
    assert_equal ["settled", now - 5], settled_body.values_at("status", "paid_at")
    assert_equal seen_unpaid, settled_body.fetch("paid").fetch("payment_hash")
    paid_row_body = check.call(seen_unpaid_order, seen_unpaid, { "reason" => "gate_busy" })

    { "seen unpaid by the pass" => seen_unpaid_body, "not seen by the pass" => unseen_body,
      "row, gate busy" => busy_body, "settled by the pass" => settled_body,
      "settled row, gate busy" => paid_row_body }.each do |name, body|
      assert_empty openapi_violations(spec, schema, body), "payments/check (#{name}): #{JSON.generate(body)}"
    end
  end

  # What in `value` the OpenAPI `schema` does not allow: an undeclared field of
  # a closed object, a missing required one, a wrong type, enum or pattern.
  def openapi_violations(spec, schema, value, path = "$")
    schema = spec.dig("components", "schemas", schema.fetch("$ref").split("/").last) if schema.key?("$ref")
    type = schema["type"]
    fits = case type
           when "object" then value.is_a?(Hash)
           when "array" then value.is_a?(Array)
           when "string" then value.is_a?(String)
           when "integer" then value.is_a?(Integer)
           when "boolean" then [true, false].include?(value)
           else true
           end
    return ["#{path} is not #{type}: #{value.inspect}"] unless fits

    problems = []
    problems << "#{path} is not one of #{schema['enum']}" if schema.key?("enum") && !schema["enum"].include?(value)
    problems << "#{path} does not match #{schema['pattern']}" if schema.key?("pattern") && !Regexp.new(schema["pattern"]).match?(value)
    if value.is_a?(Hash)
      properties = schema.fetch("properties", {})
      problems.concat((schema.fetch("required", []) - value.keys).map { |key| "#{path}.#{key} is missing" })
      value.each do |key, item|
        if properties.key?(key)
          problems.concat(openapi_violations(spec, properties.fetch(key), item, "#{path}.#{key}"))
        elsif schema["additionalProperties"] == false
          problems << "#{path}.#{key} is not in the schema"
        end
      end
    elsif value.is_a?(Array) && schema.key?("items")
      value.each_with_index do |item, index|
        problems.concat(openapi_violations(spec, schema.fetch("items"), item, "#{path}[#{index}]"))
      end
    end
    problems
  end

  def test_check_payment_gate_busy_serves_the_row_and_attention_reads_pending
    now = Time.now.to_i
    order, hash = pending_attempt(expires_at: now + 600)
    OpenReceivePayment.find_by(payment_hash: hash).update!(status: "attention")
    attempt_status = lambda do |requested|
      payment = OpenReceivePayment.find_by(payment_hash: requested.to_s.downcase)
      next nil if payment.nil?

      { "status" => payment.status, "paid_at" => payment.paid_at&.to_i }.compact
    end

    scans = count_wallet_scans!
    status, _headers, body = OpenReceive.config.request_handler.check_payment(
      raw_body: JSON.generate("reference" => order.id, "payment_hash" => hash),
      request: JSON_REQUEST, request_id: "req-busy",
      reconcile_pass: { "reason" => "gate_busy" },
      attempt_status: attempt_status
    )
    assert_equal 200, status
    # Row `attention` is operator state, not payer information.
    assert_equal "pending", body.fetch("status")
    assert_nil body["details"]
    assert_nil body["paid_at"]
    assert_equal 0, scans[:count]

    OpenReceivePayment.find_by(payment_hash: hash).update!(status: "settled", paid_at: Time.at(now - 5).utc)
    _status, _headers, settled_body = OpenReceive.config.request_handler.check_payment(
      raw_body: JSON.generate("reference" => order.id, "payment_hash" => hash),
      request: JSON_REQUEST, request_id: "req-busy-settled",
      reconcile_pass: { "reason" => "gate_busy" },
      attempt_status: attempt_status
    )
    assert_equal ["settled", now - 5], [settled_body.fetch("status"), settled_body.fetch("paid_at")]
    assert_nil settled_body["details"]
    assert_equal 0, scans[:count]
  end

  private

  # Silence the maybe_reconcile! warning without hiding real test output.
  def quiet
    original = $stderr
    $stderr = StringIO.new
    yield
  ensure
    $stderr = original
  end
end

# Runs the actual generator (Thor option parsing, migration numbering, the
# route injection) into a throwaway destination — the template-render tests
# above cover content invariants; this covers the generator machinery itself,
# which previously only the deleted examples/hello-fruit-rails app exercised.
require "rails/generators"
require "rails/generators/test_case"
require "tmpdir"
require "fileutils"
require_relative "../lib/generators/openreceive/install/install_generator"

class OpenReceiveInstallGeneratorRunTest < Rails::Generators::TestCase
  tests OpenReceive::Generators::InstallGenerator
  destination File.join(Dir.tmpdir, "openreceive-install-generator-test")
  setup :prepare_destination

  setup do
    # The route action injects into an existing routes file, as in a real app.
    FileUtils.mkdir_p(File.join(destination_root, "config"))
    File.write(
      File.join(destination_root, "config/routes.rb"),
      "Rails.application.routes.draw do\nend\n"
    )
  end

  teardown do
    FileUtils.rm_rf(destination_root)
  end

  def test_default_run_emits_migration_initializer_and_route
    run_generator

    assert_migration "db/migrate/create_openreceive_tables.rb" do |content|
      refute_includes content, "<%"
      assert_includes content, "t.string :reference, null: false"
      assert_includes content, "t.datetime :inserted_at, null: false"
      assert_includes content, "add_index :openreceive_payments, [:client_ip, :inserted_at]"
      refute_includes content, "add_foreign_key"
      assert_includes content, "status IN ('pending', 'settled', 'expired', 'failed', 'attention')"
      assert_includes content, "openreceive_payments_payment_hash_check"
      assert_includes content, "'schema_version', '#{OpenReceive::Server::PAYMENTS_SCHEMA_VERSION}'"
      assert_includes content, "ON CONFLICT (key) DO NOTHING"
      refute_includes content, "INSERT IGNORE"
      RubyVM::InstructionSequence.compile(content)
    end

    assert_file "config/initializers/openreceive.rb" do |content|
      refute_includes content, "<%"
      assert_includes content, "config.amount_for"
      refute_includes content, "load_order"
      # The fulfillment note and the guarded transition it describes.
      assert_includes content, "WHAT YOU MUST GUARANTEE"
      assert_includes content, "AND state = 'awaiting_payment'"
      assert_includes content, 'state: "awaiting_payment"'
      assert_includes content, "next if claimed.zero?"
      RubyVM::InstructionSequence.compile(content)
    end

    assert_file "config/routes.rb" do |content|
      assert_includes content, %(mount OpenReceive::Engine => "/openreceive")
    end
  end

  def test_mysql_adapter_run_renders_mysql_compatible_ddl
    fake_db_config = Struct.new(:adapter).new("mysql2")
    # Object#stub is gone: minitest 6 moved mocking out to a separate gem, and
    # every other fake in this suite is a hand-written define_singleton_method
    # anyway. connection_db_config is owned by ActiveRecord::ConnectionHandling
    # rather than defined on the singleton, so defining it here shadows the
    # inherited method and remove_method restores it exactly.
    ActiveRecord::Base.define_singleton_method(:connection_db_config) { fake_db_config }
    begin
      run_generator
    ensure
      ActiveRecord::Base.singleton_class.remove_method(:connection_db_config)
    end

    assert_migration "db/migrate/create_openreceive_tables.rb" do |content|
      refute_includes content, "<%"
      # MySQL has no ON CONFLICT; the seed is INSERT IGNORE, with the reserved
      # word `key` quoted.
      assert_includes content, "INSERT IGNORE INTO openreceive_meta (`key`, value, rev)"
      assert_includes content, "'schema_version', '#{OpenReceive::Server::PAYMENTS_SCHEMA_VERSION}'"
      refute_includes content, "ON CONFLICT"
      # Neither postgres `~` nor sqlite GLOB parse on MySQL. The check is the
      # expression the JS and Go engines write: MySQL 8 and MariaDB both read
      # it, and `(?-i)` keeps it case-sensitive under any collation. MariaDB
      # has no REGEXP_LIKE.
      assert_includes content, %q{t.check_constraint "payment_hash REGEXP '(?-i)^[0-9a-f]{64}$'",}
      refute_includes content, "REGEXP_LIKE"
      refute_includes content, "GLOB"
      assert_includes content, "status IN ('pending', 'settled', 'expired', 'failed', 'attention')"
      # Both tables compare text byte for byte, as the JS and Go schemas do:
      # the server default ignores case, and "ab3X" and "AB3x" are two orders.
      assert_includes content,
                      'create_table :openreceive_payments, charset: "utf8mb4", collation: "utf8mb4_bin" do |t|'
      assert_includes content,
                      'create_table :openreceive_meta, id: false, charset: "utf8mb4", collation: "utf8mb4_bin" do |t|'
      # MySQL and MariaDB do not roll DDL back, so nothing is added to a table
      # after the statement that creates it.
      assert_includes content, "t.index :payment_hash, unique: true"
      assert_includes content, "t.index [:reference, :created_at]"
      refute_includes content, "add_index"
      refute_includes content, "add_check_constraint"
      RubyVM::InstructionSequence.compile(content)
    end
  end

  def test_option_run_respects_skip_flags
    run_generator %w[
      --skip-initializer
      --skip-route
    ]

    assert_migration "db/migrate/create_openreceive_tables.rb" do |content|
      assert_includes content, "t.string :reference, null: false"
      refute_includes content, "add_foreign_key"
      RubyVM::InstructionSequence.compile(content)
    end

    assert_no_file "config/initializers/openreceive.rb"
    assert_file "config/routes.rb" do |content|
      refute_includes content, "OpenReceive::Engine"
    end
  end
end

class PaymentSafetyProgressTest < Minitest::Test
  include OpenReceivePaymentTestHelpers
  include ActiveSupport::Testing::TimeHelpers
  PROGRESS = JSON.parse(File.read(File.expand_path("../../../../spec/test-vectors/reconcile-progress.json", __dir__)))

  def setup
    reset_tables!
    @wallet = FakeWallet.new
    @paid = []
    configure_engine!
  end

  # Also a new process over the same database and wallet: reset_config! drops
  # what a process remembers.
  def configure_engine!
    OpenReceive.reset_config!
    paid = @paid
    OpenReceive.configure do |config|
      config.authorize = ->(_) { true }
      config.nwc_client = @wallet
      config.amount_for = ->(_) { { "sats" => 1 } }
      config.on_paid = ->(event) { paid << event }
    end
  end

  def teardown
    travel_back
    OpenReceive.reset_config!
  end

  def store(hash, reference, now, swap_data: nil, wallet_expiry: now + 600)
    OpenReceivePayment.commit_attempt!(reference: reference, payment_hash: hash,
      checkout: build_checkout(reference: reference, hash: hash, created_at: now, expires_at: wallet_expiry), swap_data: swap_data)
  end

  # A wallet-timed attempt unless source is nil (a legacy row) or "host".
  def store_timed(hash, reference, created_at, source, expires_at: created_at + 600)
    checkout = build_checkout(reference: reference, hash: hash, created_at: created_at, expires_at: expires_at)
    checkout["created_at_source"] = source unless source.nil?
    OpenReceivePayment.commit_attempt!(reference: reference, payment_hash: hash, checkout: checkout)
  end

  # A fresh repository: empty tables, and a process that has not looked at them yet.
  def fresh_repository!
    OpenReceivePayment.delete_all
    OpenReceiveMeta.delete_all
    @paid.clear
    configure_engine!
  end

  # Runs the block with the engine's log captured; returns the lines.
  def capture_log
    previous = ::Rails.logger
    log = StringIO.new
    ::Rails.logger = Logger.new(log)
    yield
    log.string.lines
  ensure
    ::Rails.logger = previous
  end

  # Closes an attempt the way a pre-0.6.10 pass did when its window left the payment out.
  def close_as_not_found(name, created_at, source: "wallet", reason: "not_found_after_expiry")
    hash = Digest::SHA256.hexdigest(name)
    store_timed(hash, name, created_at, source)
    OpenReceivePayment.record_reconciliation!(payment_hash: hash, status: "expired", observed_at: created_at + 1_600, reason: reason)
    hash
  end

  def status_and_reason(hash)
    OpenReceivePayment.find_by!(payment_hash: hash).attributes.values_at("status", "status_reason")
  end

  # Replaces class methods of OpenReceivePayment for the block. A replacement
  # is called with the original method, then the call's own arguments.
  def with_payment_methods(replacements)
    originals = replacements.to_h { |name, _| [name, OpenReceivePayment.method(name)] }
    replacements.each do |name, replacement|
      original = originals.fetch(name)
      OpenReceivePayment.define_singleton_method(name) do |*args, **options, &block|
        replacement.call(original, *args, **options, &block)
      end
    end
    yield
  ensure
    originals&.each { |name, original| OpenReceivePayment.define_singleton_method(name, original) }
  end

  # A short scan deadline, so a page cut by it costs the test a fraction of a second.
  def with_scan_timeout(seconds)
    original = OpenReceive::RECONCILE_SCAN_TIMEOUT_SECONDS
    OpenReceive.send(:remove_const, :RECONCILE_SCAN_TIMEOUT_SECONDS)
    OpenReceive.const_set(:RECONCILE_SCAN_TIMEOUT_SECONDS, seconds)
    yield
  ensure
    OpenReceive.send(:remove_const, :RECONCILE_SCAN_TIMEOUT_SECONDS)
    OpenReceive.const_set(:RECONCILE_SCAN_TIMEOUT_SECONDS, original)
  end

  def run_deadline_cut_vector(vector, source)
    now = Time.now.to_i
    paid_hash = format("%064x", 1)
    store_timed(paid_hash, "deadline-cut", now, source)
    rows = Array.new(vector.fetch("history_rows")) { |i| { "payment_hash" => format("%064x", 10_000 + i), "created_at" => now, "settled_at" => now + 1 } }
    rows[vector.fetch("paid_index")]["payment_hash"] = paid_hash
    page_size = vector.fetch("page_size")
    answered = vector.fetch("pages_before_deadline")
    calls = 0
    @wallet.define_singleton_method(:list_transactions) do |request|
      calls += 1
      if calls > answered
        # What NwcRubyReceiveClient does: the page is still in flight when the
        # slice deadline passes, and Timeout cuts it there.
        remaining = request.fetch("_deadline") - Process.clock_gettime(Process::CLOCK_MONOTONIC)
        sleep(remaining) if remaining.positive?
        raise Timeout::Error, "execution expired"
      end
      { "transactions" => rows.slice(request.fetch("offset", 0), page_size) || [] }
    end
    observed = now + 1600
    with_scan_timeout(0.3) do
      vector.fetch("max_passes").times do
        calls = 0
        OpenReceive.reconcile!(now: observed)
        assert_operator calls, :<=, answered + 1
        observed += 12
      end
    end
    assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: paid_hash).status
    assert_equal 1, @paid.length
  end

  def run_host_clock_cohort_vector(vector)
    host_hash = format("%064x", 1)
    paid_hash = format("%064x", 2)
    wallet_created_at = vector.fetch("wallet_created_at")
    store_timed(host_hash, "legacy", vector.fetch("host_created_at"), nil)
    store_timed(paid_hash, "recent", wallet_created_at, "wallet", expires_at: vector.fetch("wallet_expires_at"))
    rows = [{ "payment_hash" => paid_hash, "created_at" => wallet_created_at, "settled_at" => wallet_created_at + 1 }]
    calls = []
    @wallet.define_singleton_method(:list_transactions) do |request|
      calls << request.reject { |key, _| key == "_deadline" }
      seen = rows.select do |row|
        row.fetch("created_at") >= request.fetch("from", 0) &&
          (request["until"].nil? || row.fetch("created_at") <= request["until"])
      end
      { "transactions" => seen.slice(request.fetch("offset", 0), 20) || [] }
    end
    observed = wallet_created_at + 1000
    overlap = vector.fetch("overlap")
    vector.fetch("max_passes").times do |pass|
      OpenReceive.reconcile!(now: observed, overlap_seconds: overlap)
      if pass.zero?
        assert_equal [wallet_created_at - overlap, vector.fetch("wallet_expires_at") + vector.fetch("grace")],
          calls.first.values_at("from", "until")
        assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: paid_hash).status
      end
      observed += 12
    end
    assert(calls.any? { |call| call.fetch("from").zero? && !call.key?("until") }, "the host-clock attempt still walks full history")
    assert_equal 1, @paid.length
  end

  # Issue #210: Alby Hub applies from/until to the time a row last changed, so
  # it lists a paid invoice at the time it was paid.
  def run_listed_by_vector(vector)
    created_at = vector.fetch("created_at")
    expires_at = vector.fetch("expires_at")
    overlap = vector.fetch("overlap")
    (vector.fetch("paid_at") + [nil]).each_with_index do |paid_at, index|
      label = "#{vector.fetch('name')}: #{paid_at || 'unpaid'}"
      fresh_repository!
      hash = format("%064x", index + 1)
      store_timed(hash, "order-210", created_at, "wallet", expires_at: expires_at)
      row = paid_at.nil? ? nil : { "payment_hash" => hash, "created_at" => created_at, "settled_at" => paid_at }
      requests = []
      @wallet.define_singleton_method(:list_transactions) do |request|
        requests << request
        inside = !row.nil? && request.fetch("from") <= paid_at && (request["until"].nil? || paid_at <= request["until"])
        { "transactions" => (inside ? [row] : []).slice(request.fetch("offset", 0), 20) || [] }
      end
      result = OpenReceive.gated_reconcile!(now: vector.fetch("scan_at"), overlap_seconds: overlap)
      assert_equal "ran", result.fetch("reason"), label
      assert_equal [created_at - overlap, expires_at + vector.fetch("grace")], requests.first.values_at("from", "until"), label
      stored = OpenReceivePayment.find_by!(payment_hash: hash)
      if paid_at.nil?
        assert_equal ["expired", "not_found_after_expiry", 0], [stored.status, stored.status_reason, @paid.length], label
      else
        assert_equal ["settled", paid_at, 1], [stored.status, stored.paid_at.to_i, @paid.length], label
      end
    end
  end

  def run_mixed_clock_sources_vector(vector)
    start = vector.fetch("created_at_start")
    count = vector.fetch("pending_count")
    rows = Array.new(count) do |i|
      hash = format("%064x", i + 1)
      created = start + i
      checkout = build_checkout(reference: "mixed-#{i}", hash: hash, created_at: created, expires_at: created + 100_000)
      checkout["created_at_source"] = i.even? ? "wallet" : "host"
      OpenReceivePayment.commit_attempt!(reference: "mixed-#{i}", payment_hash: hash, checkout: checkout)
      row = { "payment_hash" => hash, "created_at" => created }
      row["settled_at"] = vector.fetch("settled_at") if i == vector.fetch("paid_index")
      row
    end
    page_size = vector.fetch("page_size")
    calls = 0
    @wallet.define_singleton_method(:list_transactions) do |request|
      calls += 1
      visible = rows.select do |row|
        (request["unpaid"] || row.key?("settled_at")) && row.fetch("created_at") >= request.fetch("from", 0) &&
          (request["until"].nil? || row.fetch("created_at") <= request["until"])
      end
      { "transactions" => visible.slice(request.fetch("offset", 0), page_size) || [] }
    end
    observed = start + count + 1000
    vector.fetch("max_passes").times do
      before = calls
      OpenReceive.reconcile!(now: observed)
      assert_operator calls - before, :<=, PROGRESS.fetch("max_pages")
      gate = OpenReceiveMeta.find_by!(key: OpenReceiveMeta::RECONCILE_GATE_KEY).value
      assert_operator gate.bytesize, :<=, PROGRESS.fetch("max_checkpoint_bytes")
      assert_operator JSON.parse(gate).fetch("scheduler").fetch("windows").length, :<=, PROGRESS.fetch("max_windows")
      observed += vector.fetch("pass_seconds")
    end
    paid_hash = format("%064x", vector.fetch("paid_index") + 1)
    assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: paid_hash).status
    assert_equal [paid_hash], @paid.map(&:payment_hash)
    assert_equal count - 1, OpenReceivePayment.where(status: "pending").count
  end

  def run_seen_pending_vector(vector)
    hash = format("%064x", 1)
    checkout = build_checkout(reference: "seen-pending", hash: hash, created_at: vector.fetch("created_at"), expires_at: vector.fetch("expires_at"))
    checkout["created_at_source"] = "wallet"
    OpenReceivePayment.commit_attempt!(reference: "seen-pending", payment_hash: hash, checkout: checkout)
    row = { "type" => "incoming", "payment_hash" => hash, "created_at" => vector.fetch("created_at"), "transaction_state" => "pending" }
    calls = []
    @wallet.define_singleton_method(:list_transactions) do |request|
      calls << request
      visible = request["unpaid"] ? [row] : []
      { "transactions" => visible.slice(request.fetch("offset", 0), 20) || [] }
    end
    [[vector.fetch("first_scan_at"), "pending"], [vector.fetch("last_scan_at"), vector.fetch("status_after_grace")]].each do |at, status|
      calls.clear
      OpenReceive.reconcile!(now: at)
      # The settled view, then the unpaid page, and no page after it.
      assert_equal vector.fetch("calls_per_pass"), calls.length
      assert_equal [false, true], calls.map { |call| call["unpaid"] == true }
      assert_equal status, OpenReceivePayment.find_by!(payment_hash: hash).status
    end
    assert_empty @paid
  end

  def test_first_page_cut_by_the_deadline_still_fails_the_pass
    now = Time.now.to_i
    hash = format("%064x", 1)
    store_timed(hash, "silent-wallet", now, "wallet")
    @wallet.define_singleton_method(:list_transactions) do |request|
      remaining = request.fetch("_deadline") - Process.clock_gettime(Process::CLOCK_MONOTONIC)
      sleep(remaining) if remaining.positive?
      raise Timeout::Error, "execution expired"
    end
    with_scan_timeout(0.2) do
      assert_equal({ "reason" => "scan_failed" }, OpenReceive.maybe_reconcile!(now: now + 1600))
    end
    assert_equal "pending", OpenReceivePayment.find_by!(payment_hash: hash).status
  end

  PROGRESS.fetch("vectors").each_with_index do |vector, index|
    if vector.key?("pages_before_deadline")
      vector.fetch("created_at_sources", ["wallet"]).each do |source|
        define_method("test_progress_vector_#{index}_#{source}_timed") { run_deadline_cut_vector(vector, source) }
      end
      next
    end
    define_method("test_progress_vector_#{index}") do
      next run_host_clock_cohort_vector(vector) if vector.key?("host_created_at")
      next run_mixed_clock_sources_vector(vector) if vector.key?("mixed_clock_sources")
      next run_seen_pending_vector(vector) if vector.key?("seen_pending")
      next run_listed_by_vector(vector) if vector.key?("listed_by")

      now = Time.now.to_i
      if vector.key?("lease_seconds")
        old = OpenReceiveMeta.claim_reconcile_gate(now: now, interval_seconds: 2, lease_seconds: vector.fetch("lease_seconds"))
        newer = OpenReceiveMeta.claim_reconcile_gate(now: now + vector.fetch("new_claim_at"), interval_seconds: 2)
        refute_nil newer
        assert_equal vector.fetch("expected_old_checkpoint"), OpenReceiveMeta.checkpoint_reconcile_gate(old, old.fetch("scheduler"), now: now + vector.fetch("new_claim_at"))
        next
      end
      if vector.key?("coverage_started_at")
        hash = "a" * 64
        store(hash, "coverage", vector.fetch("created_at"), wallet_expiry: vector.fetch("expires_at"))
        travel_to(Time.at(vector.fetch("coverage_started_at")))
        clock = self
        @wallet.define_singleton_method(:list_transactions) do |_request|
          clock.travel_to(Time.at([Time.now.to_i, vector.fetch("completed_at")].max))
          { "transactions" => [] }
        end
        OpenReceive.reconcile!
        assert_equal "pending", OpenReceivePayment.find_by!(payment_hash: hash).status
        travel_to(Time.at(vector.fetch("next_scan_at")))
        OpenReceive.reconcile!
        assert_equal "expired", OpenReceivePayment.find_by!(payment_hash: hash).status
        next
      end
      count = vector.fetch("pending_count", 1)
      count.times do |i|
        hash = format("%064x", i + 1)
        created = now + i * vector.fetch("creation_stride", 0)
        checkout = build_checkout(reference: "progress-#{i}", hash: hash, created_at: created, expires_at: created + 600)
        checkout["created_at_source"] = "wallet"
        OpenReceivePayment.commit_attempt!(reference: "progress-#{i}", payment_hash: hash, checkout: checkout)
      end
      paid_hash = format("%064x", count)
      rows = Array.new(vector.fetch("history_rows", 1)) { |i| { "payment_hash" => format("%064x", 10_000 + i), "created_at" => now, "settled_at" => now + 1 } }
      rows[vector.key?("history_rows") ? vector.fetch("paid_index", 0) : 0]["payment_hash"] = paid_hash unless vector.key?("expected_closed")
      page_size = vector.fetch("page_size", 20)
      calls = []
      @wallet.define_singleton_method(:list_transactions) do |request|
        calls << request.dup
        if vector.key?("failed_cohorts") && request.fetch("from") < now + vector.fetch("paid_index") * vector.fetch("creation_stride") - 60
          raise "historical cohort unavailable"
        end
        { "transactions" => rows.slice(request.fetch("offset", 0), page_size) || [] }
      end
      observed = now + 1600
      failures = vector.fetch("failed_fulfillments", 0)
      paid = @paid
      OpenReceive.config.on_paid = lambda do |event|
        if failures > 0
          failures -= 1
          raise "host rollback"
        end
        paid << event
      end
      vector.fetch("max_passes", 3).times do |pass|
        vector.fetch("arrivals_per_pass", 0).times do |arrival|
          store_timed(format("%064x", 50000 + pass * vector.fetch("arrivals_per_pass") + arrival), "arrival-#{pass}-#{arrival}", observed, "wallet")
        end
        before = calls.length
        OpenReceive.reconcile!(now: observed)
        assert_operator calls.length - before, :<=, PROGRESS.fetch("max_pages")
        observed += 12
      end
      assert_equal vector.key?("expected_closed") ? "pending" : "settled", OpenReceivePayment.find_by!(payment_hash: paid_hash).status
      assert_equal 1, @paid.length unless vector.key?("expected_closed")
      assert_operator OpenReceiveMeta.find_by!(key: OpenReceiveMeta::RECONCILE_GATE_KEY).value.bytesize, :<=, PROGRESS.fetch("max_checkpoint_bytes")
    end
  end

  # Issue #210: an attempt closed as not found while its payment sat in the
  # wallet is asked about again, once per database, when the engine upgrades.
  def test_attempts_closed_as_not_found_are_rescanned_once
    now = 10_000_000
    recent = now - 86_400
    paid = close_as_not_found("paid-late", recent)
    unpaid = close_as_not_found("never-paid", recent + 5)
    host_timed = close_as_not_found("host-timed", recent + 10, source: "host")
    wallet_said_expired = close_as_not_found("wallet-said-expired", recent + 15, reason: "wallet_reported_expired")
    too_old_at = now - OpenReceivePayment::ABSENCE_REQUEUE_LOOKBACK_SECONDS - 1
    too_old = close_as_not_found("too-old", too_old_at)
    refute OpenReceivePayment.absence_closures_requeued?

    calls = 0
    # The payment landed 75 seconds after the invoice was made; the wallet lists it by that time.
    row = { "payment_hash" => paid, "created_at" => recent, "settled_at" => recent + 75 }
    @wallet.define_singleton_method(:list_transactions) do |request|
      calls += 1
      inside = !request["unpaid"] && request.fetch("from") <= row.fetch("settled_at") &&
        (request["until"].nil? || row.fetch("settled_at") <= request["until"])
      { "transactions" => (inside ? [row] : []).slice(request.fetch("offset", 0), 20) || [] }
    end
    lines = capture_log { OpenReceive.reconcile!(now: now) }

    assert OpenReceivePayment.absence_closures_requeued?
    assert_equal 1, @paid.length, "the late payment is fulfilled once"
    stored = OpenReceivePayment.find_by!(payment_hash: paid)
    assert_equal ["settled", recent + 75], [stored.status, stored.paid_at.to_i]
    assert_equal %w[expired not_found_after_expiry], status_and_reason(unpaid), "an unpaid attempt closes again"
    {
      host_timed => ["not_found_after_expiry", recent + 10],
      wallet_said_expired => ["wallet_reported_expired", recent + 15],
      too_old => ["not_found_after_expiry", too_old_at]
    }.each do |hash, (reason, created_at)|
      assert_equal ["expired", reason], status_and_reason(hash), "left as it was"
      assert_equal created_at + 1_600, OpenReceivePayment.find_by!(payment_hash: hash).updated_at.to_i, "never requeued"
    end
    assert_equal 1, lines.count { |line| line.include?("payment.reconcile.requeued: 2 attempts") }, lines.join

    # Once per database: nothing is pending, so later passes ask the wallet nothing.
    before = calls
    now += 60
    configure_engine!
    assert_equal({ "reason" => "no_pending" }, OpenReceive.gated_reconcile!(now: now))
    assert_equal 0, OpenReceivePayment.requeue_absence_closures!(now: now)
    assert_equal before, calls
    assert_equal "expired", OpenReceivePayment.find_by!(payment_hash: unpaid).status
    assert_equal 1, @paid.length
  end

  def test_rescan_repair_takes_the_newest_attempts_and_marks_an_empty_ledger_done
    now = 10_000_000
    asked = 0
    @wallet.define_singleton_method(:list_transactions) do |_request|
      asked += 1
      { "transactions" => [] }
    end
    assert_equal({ "reason" => "no_pending" }, OpenReceive.gated_reconcile!(now: now))
    assert OpenReceivePayment.absence_closures_requeued?, "a ledger with nothing to repair is marked done by its first pass"
    assert_equal 0, asked
    refute_nil OpenReceiveMeta.claim_reconcile_gate(now: now, interval_seconds: 60), "the repair leaves the scan gate alone"

    fresh_repository!
    limit = OpenReceivePayment::ABSENCE_REQUEUE_LIMIT
    hashes = Array.new(limit + 2) { |i| close_as_not_found("closed-#{i}", now - 86_400 + i) }
    assert_equal limit, OpenReceivePayment.requeue_absence_closures!(now: now)
    statuses = hashes.map { |hash| OpenReceivePayment.find_by!(payment_hash: hash).status }
    assert_equal %w[expired expired] + ["pending"] * limit, statuses, "the newest are taken"
    assert_equal %w[pending requeued_for_rescan], status_and_reason(hashes[2])
    assert_equal 0, OpenReceivePayment.requeue_absence_closures!(now: now), "never twice"
  end

  # Only a row whose checkout data cannot be read is passed over. Any other
  # error ends the run before it is marked done, so a later pass runs it again.
  def test_rescan_repair_skips_only_an_unreadable_row
    now = 10_000_000
    recent = now - 86_400
    unreadable = close_as_not_found("unreadable", recent + 5)
    readable = close_as_not_found("readable", recent)
    OpenReceivePayment.where(payment_hash: unreadable).update_all("checkout_data = 'not json'")
    assert_equal 1, OpenReceivePayment.requeue_absence_closures!(now: now)
    assert OpenReceivePayment.absence_closures_requeued?
    assert_equal %w[expired not_found_after_expiry], status_and_reason(unreadable)
    assert_equal %w[pending requeued_for_rescan], status_and_reason(readable)

    fresh_repository!
    newer = close_as_not_found("newer", recent + 5)
    older = close_as_not_found("older", recent)
    busy = lambda do |original, reference, &block|
      raise OpenReceivePayment::LockTimeout, "Timed out taking the OpenReceive lock for this reference." if reference == "older"

      original.call(reference, &block)
    end
    with_payment_methods(with_reference_lock: busy) do
      assert_raises(OpenReceivePayment::LockTimeout) { OpenReceivePayment.requeue_absence_closures!(now: now) }
    end
    refute OpenReceivePayment.absence_closures_requeued?, "a run that failed is not marked done"
    assert_equal %w[pending requeued_for_rescan], status_and_reason(newer)
    assert_equal %w[expired not_found_after_expiry], status_and_reason(older)
    assert_equal 1, OpenReceivePayment.requeue_absence_closures!(now: now), "the next run takes what the failed one left"
    assert OpenReceivePayment.absence_closures_requeued?
    assert_equal %w[pending requeued_for_rescan], status_and_reason(older)
  end

  # A repair that fails is logged and leaves the pass to run. This process tries
  # it again after ABSENCE_REPAIR_RETRY_SECONDS, and never after it succeeded.
  def test_a_failed_rescan_repair_is_tried_again_after_the_retry_delay
    now = 10_000_000
    hash = "3" * 64
    store_timed(hash, "live", now, "wallet")
    @wallet.add_transaction(hash, state: "settled", settled_at: now + 5)
    runs = 0
    probes = 0
    failing_once = lambda do |original, now:|
      runs += 1
      raise "database went away" if runs == 1

      original.call(now: now)
    end
    counted = lambda do |original|
      probes += 1
      original.call
    end
    marker = -> { OpenReceiveMeta.has?(OpenReceivePayment::ABSENCE_REQUEUE_KEY) }
    lines = with_payment_methods(requeue_absence_closures!: failing_once, absence_closures_requeued?: counted) do
      capture_log do
        assert_equal "ran", OpenReceive.gated_reconcile!(now: now + 10).fetch("reason")
        assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: hash).status, "the pass still runs"
        assert_equal [1, false], [runs, marker.call]

        calls = [runs, probes]
        inside = now + 10 + OpenReceive::ABSENCE_REPAIR_RETRY_SECONDS - 1
        assert_equal({ "reason" => "no_pending" }, OpenReceive.gated_reconcile!(now: inside))
        assert_equal calls, [runs, probes], "not tried again inside the delay"

        assert_equal({ "reason" => "no_pending" }, OpenReceive.gated_reconcile!(now: inside + 1))
        assert_equal [2, true], [runs, marker.call]

        calls = [runs, probes]
        assert_equal({ "reason" => "no_pending" }, OpenReceive.gated_reconcile!(now: inside + 1_000))
        assert_equal calls, [runs, probes], "never called again after one success"
      end
    end
    assert_equal 1, lines.count { |line| line.include?("requeueing attempts closed as not found failed (will retry)") }, lines.join
  end

  # A window 0.6.9 queued but had not started is still in the gate checkpoint
  # after the upgrade, with the end 60 seconds after creation and still allowed
  # to prove absence. Its end is worked out from its attempts, never read back.
  def test_a_saved_window_is_scanned_to_its_attempts_expiry_plus_grace
    created_at = 5000
    expires_at = 5600
    grace = OpenReceive::Server::Reconciliation::EXPIRY_GRACE_SECONDS
    saved_at = expires_at + grace
    hash = "4" * 64
    store_timed(hash, "saved-window", created_at, "wallet", expires_at: expires_at)
    saved = OpenReceive::ReconcileScan.new_window(OpenReceivePayment.reconcilable_attempts, saved_at, 60)
      .merge("until" => created_at + 60)
    assert_equal [0, "default", true], saved.values_at("offset", "view", "absence_safe")
    claim = OpenReceiveMeta.claim_reconcile_gate(now: saved_at, interval_seconds: 3)
    assert OpenReceiveMeta.checkpoint_reconcile_gate(claim, { "cursor" => nil, "windows" => [saved] }, now: saved_at, release: true)

    # The payment landed 75 seconds after the invoice was made; the wallet lists it by that time.
    row = { "payment_hash" => hash, "created_at" => created_at, "settled_at" => created_at + 75 }
    requests = []
    @wallet.define_singleton_method(:list_transactions) do |request|
      requests << request
      inside = request.fetch("from") <= row.fetch("settled_at") &&
        (request["until"].nil? || row.fetch("settled_at") <= request["until"])
      { "transactions" => (inside ? [row] : []).slice(request.fetch("offset", 0), 20) || [] }
    end
    assert_equal "ran", OpenReceive.gated_reconcile!(now: saved_at + 100).fetch("reason")
    assert_equal [created_at - 60, expires_at + grace], requests.first.values_at("from", "until")
    stored = OpenReceivePayment.find_by!(payment_hash: hash)
    assert_equal ["settled", created_at + 75, 1], [stored.status, stored.paid_at.to_i, @paid.length]
  end

  def test_snapshot_deadline_vectors_read_persisted_checkout
    vectors = JSON.parse(File.read(File.expand_path("../../../../spec/test-vectors/attempt-reconciliation.json", __dir__)))
    vectors.fetch("snapshot_cases").each_with_index do |vector, i|
      hash = format("%064x", i + 1)
      store(hash, "snapshot-#{i}", vector.fetch("created_at"), wallet_expiry: vector.fetch("wallet_expires_at"),
        swap_data: build_swap_data(expires_at: vector.fetch("instruction_expires_at")))
      attempt = OpenReceivePayment.reconcilable_attempts.find { |a| a["payment_hash"] == hash }
      assert_equal vector.fetch("wallet_expires_at"), attempt.fetch("expires_at")
      assert_equal vector.fetch("wallet_expires_at"), OpenReceivePayment.find_pending_attempt(hash).fetch("expires_at")
      actual = OpenReceive::Server::Reconciliation.transition(expires_at: attempt.fetch("expires_at"), status: "not_found", observed_at: vector.fetch("observed_at"))
      vector["expected"].nil? ? assert_nil(actual) : assert_equal(vector.fetch("expected"), actual)
    end
  end

  def test_attention_is_recovered_only_after_explicit_review_and_preserves_audit
    now = Time.now.to_i
    hash = "1" * 64
    store(hash, "attention", now)
    OpenReceivePayment.record_reconciliation!(payment_hash: hash, status: "attention", observed_at: now + 1500, reason: "unsettled_after_expiry")
    @wallet.add_transaction(hash, state: "settled", settled_at: now + 1600)
    OpenReceive.reconcile!(now: now + 1700)
    assert_empty @paid
    report = OpenReceivePayment.maintenance_candidates.fetch("candidates")
    assert_equal "operator_attention", report.first.fetch("reason")
    assert OpenReceivePayment.requeue_reviewed_attempt!(report.first, decision_id: "review-1")
    refute OpenReceivePayment.requeue_reviewed_attempt!(report.first, decision_id: "review-1")
    OpenReceive.reconcile!(now: now + 1712)
    assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: hash).status
    assert_equal 1, @paid.length
    assert_equal 1, OpenReceiveMeta.where("key LIKE ?", "repair:%").count
  end

  def test_explicit_worker_runs_with_opportunistic_requests_disabled
    now = Time.now.to_i
    hash = "2" * 64
    store(hash, "offline", now)
    @wallet.add_transaction(hash, state: "settled", settled_at: now + 2)
    OpenReceive.config.opportunistic_reconcile = false
    assert_equal "disabled", OpenReceive.maybe_reconcile!(now: now + 3).fetch("reason")
    assert_empty @paid
    OpenReceive.reconcile!(now: now + 3)
    assert_equal 1, @paid.length
  end

  def test_failed_fulfillment_after_grace_does_not_hide_payment_or_block_other_hashes
    now = Time.now.to_i
    hashes = %w[a b c].map { |c| c * 64 }
    hashes.each { |hash| store(hash, "isolated-#{hash}", now) }
    hashes.first(2).each { |hash| @wallet.add_transaction(hash, state: "settled", settled_at: now + 10) }
    fail_first = true
    paid = @paid
    OpenReceive.config.on_paid = lambda do |event|
      raise "host rollback" if fail_first && event.payment_hash == hashes.first
      paid << event
    end
    OpenReceive.reconcile!(now: now + 2000)
    assert_equal %w[pending settled expired], hashes.map { |hash| OpenReceivePayment.find_by!(payment_hash: hash).status }
    assert_equal [hashes[1]], @paid.map(&:payment_hash)
    fail_first = false
    OpenReceive.reconcile!(now: now + 2012)
    OpenReceive.reconcile!(now: now + 2024)
    assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: hashes.first).status
    assert_equal [hashes[1], hashes.first], @paid.map(&:payment_hash)
  end

  def test_secret_redaction_shared_contract
    vectors = JSON.parse(File.read(File.expand_path("../../../../spec/test-vectors/secret-redaction.json", __dir__)))
    vectors.fetch("vectors").each do |vector|
      assert_equal vector.fetch("expected"), OpenReceive::Nwc.redact_secrets(vector.fetch("input"))
    end
  end
end

require "action_controller"
require_relative "../app/controllers/openreceive/application_controller"
require_relative "../app/controllers/openreceive/payments_controller"
require_relative "../app/controllers/openreceive/checkouts_controller"
require_relative "../app/controllers/openreceive/swaps_controller"

# Shared repository goldens run through real action dispatch, the built-in host
# hooks and actual database transactions, including a database INSERT failure.
class RepositoryHttpGoldenTest < Minitest::Test
  include ActiveSupport::Testing::TimeHelpers
  GOLDEN_DIR = File.expand_path("../../../../spec/test-vectors/http-golden", __dir__)
  RULES = JSON.parse(File.read(File.join(GOLDEN_DIR, "PLACEHOLDERS.json")))
  HASH = "7f" * 32
  # The older invoice 7f..7f supersedes in the paid-elsewhere vector.
  OLDER_HASH = "6e" * 32
  CHECKOUT = {
    "reference" => "order-golden-settled", "payment_hash" => HASH,
    "bolt11" => "lnbcgoldensettled", "amount_msats" => 1000,
    "created_at" => 900, "expires_at" => 1500, "fiat_quote" => nil
  }.freeze
  # Handlers whose request-level gated pass is preclaimed, so it is skipped.
  GATE_BUSY = %w[
    repository_gate_busy repository_paid_elsewhere repository_pending_gate_busy repository_unseen_payment
  ].freeze

  def setup
    OpenReceive.reset_config!
    OpenReceivePayment.delete_all
    OpenReceiveMeta.where.not(key: "schema_version").delete_all
    Order.delete_all
  end

  def teardown
    ActiveRecord::Base.connection.execute("DROP TRIGGER IF EXISTS fail_golden_attempt")
    OpenReceive.reset_config!
  end

  # Every vector whose handler is a real-repository one, by handler rather than
  # file name: 27-30 drive repository handlers without "repository" in theirs.
  # The server gem's Rack harness skips exactly these.
  Dir[File.join(GOLDEN_DIR, "*.json")].sort.each do |path|
    next if File.basename(path) == "PLACEHOLDERS.json"
    next unless JSON.parse(File.read(path)).fetch("handler", "").start_with?("repository_")

    define_method("test_#{File.basename(path, '.json').tr('-', '_')}") do
      vector = JSON.parse(File.read(path))
      travel_to(Time.at(1000).utc) { run_vector(vector) }
    end
  end

  def run_vector(vector)
    kind = vector.fetch("handler")
    provider_order = vector.dig("setup", "provider_order")
    provider = Object.new
    provider.define_singleton_method(:name) { "fixedfloat" }
    provider.instance_variable_set(:@state, "refund_required")
    provider.define_singleton_method(:get_status) do |order|
      raise "lost provider token" unless order.fetch("provider_token") == provider_order.fetch("provider_token")

      order.merge("state" => @state)
    end
    provider.define_singleton_method(:request_refund) do |order, _address|
      raise "lost provider token" unless order.fetch("provider_token") == provider_order.fetch("provider_token")

      @state = "refund_pending"
    end
    wallet = FakeWallet.new
    if kind == "repository_failed_settlement"
      wallet.add_transaction(HASH, state: "settled", settled_at: 950)
    end
    order = Order.create!(id: CHECKOUT.fetch("reference"))
    OpenReceive.configure do |config|
      config.nwc_client = wallet
      config.authorize = ->(_context) { true }
      config.amount_for = ->(_reference) { { "sats" => 1 } }
      config.swap_providers = provider_order ? [provider] : []
      config.on_paid = lambda do |payment|
        Order.find(payment.reference).mark_paid!
        raise "host rollback fixture" if kind == "repository_failed_settlement"
      end
    end
    OpenReceive.config.instance_variable_set(:@service, OpenReceive::Server::Service.new(
      nwc_client: wallet, clock: -> { 1000 }, swap_providers: provider_order ? [provider] : []
    ))
    if kind == "repository_paid_elsewhere"
      # 28: 6e..6e is an older invoice, too close to expiry to re-serve, so
      # committing 7f..7f supersedes it; it stays pending once 7f..7f is paid.
      older = CHECKOUT.merge(
        "payment_hash" => OLDER_HASH, "bolt11" => "lnbcgoldenolder", "created_at" => 870, "expires_at" => 1030
      )
      OpenReceivePayment.commit_attempt!(reference: CHECKOUT.fetch("reference"), payment_hash: OLDER_HASH, checkout: older)
    end
    # 30: an invoice too close to expiry to re-serve, so the create would mint.
    checkout = kind == "repository_unseen_payment" ? CHECKOUT.merge("expires_at" => 1030) : CHECKOUT
    OpenReceivePayment.commit_attempt!(
      reference: CHECKOUT.fetch("reference"), payment_hash: HASH, checkout: checkout,
      swap_data: provider_order ? { "version" => 1, "provider_order" => provider_order } : nil
    )
    if %w[repository_gate_busy repository_paid_elsewhere].include?(kind)
      OpenReceive.config.settlement_hook.call("payment_hash" => HASH, "paid_at" => 950)
    end
    if kind == "repository_gate_busy"
      extra = CHECKOUT.merge("reference" => "pending-gate", "payment_hash" => "8f" * 32)
      OpenReceivePayment.commit_attempt!(reference: "pending-gate", payment_hash: extra.fetch("payment_hash"), checkout: extra)
    end
    refute_nil OpenReceiveMeta.claim_reconcile_gate(now: 1000, interval_seconds: 2) if GATE_BUSY.include?(kind)
    if kind == "repository_unseen_payment"
      # The wallet holds the payment of 7f..7f, which no scan has recorded.
      wallet.add_transaction(HASH, state: "settled", settled_at: 950)
      wallet.define_singleton_method(:make_invoice) { |_request| raise "the unseen-payment handler mints nothing" }
    elsif GATE_BUSY.include?(kind)
      wallet.define_singleton_method(:list_transactions) { |_request| raise "gate loser scanned" }
    end
    if kind == "repository_failed_create"
      ActiveRecord::Base.connection.execute("CREATE TRIGGER fail_golden_attempt BEFORE INSERT ON openreceive_payments BEGIN SELECT RAISE(ABORT, 'storage fixture'); END")
    end
    request = vector.fetch("request")
    raw = JSON.generate(request.fetch("body"))
    controller, action = case request.fetch("path")
    when "/openreceive/payments/check" then [OpenReceive::PaymentsController, :check]
    when "/openreceive/checkouts/prepare" then [OpenReceive::CheckoutsController, :prepare]
    when "/openreceive/checkouts" then [OpenReceive::CheckoutsController, :create]
    when "/openreceive/swaps/status" then [OpenReceive::SwapsController, :status]
    when "/openreceive/swaps/refunds" then [OpenReceive::SwapsController, :refund]
    else raise "golden route needs a controller consumer"
    end
    status, headers, body = controller.action(action).call(
      "REQUEST_METHOD" => request.fetch("method"), "PATH_INFO" => request.fetch("path"),
      "SCRIPT_NAME" => "", "QUERY_STRING" => "", "SERVER_NAME" => "example.org", "SERVER_PORT" => "80",
      "rack.url_scheme" => "http", "rack.input" => StringIO.new(raw), "rack.errors" => StringIO.new,
      "CONTENT_TYPE" => "application/json", "CONTENT_LENGTH" => raw.bytesize.to_s
    )
    payload = +""
    body.each { |part| payload << part }
    parsed = JSON.parse(payload)
    assert_equal vector.dig("expected", "status"), status, parsed.inspect
    vector.dig("expected", "headers").each do |header, value|
      assert_golden_value(headers.find { |key, _| key.downcase == header.downcase }&.last, value)
    end
    assert_golden_value(parsed, vector.dig("expected", "body"))
    if kind == "repository_failed_settlement"
      assert_equal "pending", OpenReceivePayment.find_by!(payment_hash: HASH).status
      assert_equal "pending_payment", order.reload.status
    end
    if kind == "repository_unseen_payment"
      # The check before the mint recorded the settlement and fulfilled the
      # order once; nothing was minted.
      assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: HASH).status
      assert_equal 950, OpenReceivePayment.find_by!(payment_hash: HASH).paid_at.to_i
      assert_equal 1, OpenReceivePayment.where(reference: CHECKOUT.fetch("reference")).count
      assert_equal "paid", order.reload.status
    end
    if provider_order
      saved = OpenReceivePayment.find_by!(payment_hash: HASH).swap_data
      assert_equal provider_order.fetch("provider_token"), saved.dig("provider_order", "provider_token")
      refute_includes payload, provider_order.fetch("provider_token")
    end
  end

  def assert_golden_value(actual, expected)
    if expected.is_a?(String) && RULES.key?(expected)
      rule = RULES.fetch(expected)
      if rule.fetch("type") == "integer"
        assert actual.is_a?(Integer) && actual >= rule.fetch("minimum")
      elsif rule.key?("prefix")
        assert actual.is_a?(String) && actual.start_with?(rule.fetch("prefix"))
      else
        assert_match Regexp.new(rule.fetch("pattern")), actual
      end
    elsif expected.is_a?(Hash)
      assert_equal expected.keys.sort, actual.keys.sort
      expected.each { |key, value| assert_golden_value(actual[key], value) }
    elsif expected.nil?
      assert_nil actual
    else
      assert_equal expected, actual
    end
  end
end

# A create that mints checks the reference's earlier unpaid attempts against
# the wallet first (OpenReceive.check_earlier_attempts!). Golden vector 30
# covers the refusal on the Lightning route; these cover the retryable
# refusal, the swap route, and which attempts are checked at all.
class EarlierAttemptCheckTest < Minitest::Test
  include ActiveSupport::Testing::TimeHelpers

  REFERENCE = "order-earlier"
  HASH = "7f" * 32

  def setup
    OpenReceive.reset_config!
    OpenReceivePayment.delete_all
    OpenReceiveMeta.where.not(key: "schema_version").delete_all
    Order.delete_all
    travel_to(Time.at(1000).utc)
    @previous_logger = ::Rails.logger
    @log = StringIO.new
    ::Rails.logger = Logger.new(@log)
    @wallet = FakeWallet.new
    @order = Order.create!(id: REFERENCE)
    OpenReceive.configure do |config|
      config.nwc_client = @wallet
      config.authorize = ->(_context) { true }
      config.amount_for = ->(_reference) { { "sats" => 1 } }
      config.swap_providers = []
      config.on_paid = ->(payment) { Order.find(payment.reference).mark_paid! }
    end
    OpenReceive.config.instance_variable_set(:@service, OpenReceive::Server::Service.new(
      nwc_client: @wallet, clock: -> { 1000 }, swap_providers: []
    ))
    # Counts the ungated walks; the request-level gated pass never calls it.
    @walks = walks = []
    service = OpenReceive.config.service
    service.define_singleton_method(:reconcile_payments) do |input|
      walks << input.fetch("attempts").map { |attempt| attempt.fetch("payment_hash") }
      super(input)
    end
  end

  def teardown
    travel_back
    ::Rails.logger = @previous_logger
    OpenReceive.reset_config!
  end

  def commit_unpaid(hash, expires_at:)
    checkout = {
      "reference" => REFERENCE, "payment_hash" => hash, "bolt11" => "lnbc-earlier",
      "amount_msats" => 1000, "created_at" => 300, "expires_at" => expires_at
    }
    OpenReceivePayment.commit_attempt!(reference: REFERENCE, payment_hash: hash, checkout: checkout)
  end

  def close_gate!
    refute_nil OpenReceiveMeta.claim_reconcile_gate(now: 1000, interval_seconds: 2)
  end

  def post(controller, action, path, body)
    raw = JSON.generate(body)
    status, _headers, response = controller.action(action).call(
      "REQUEST_METHOD" => "POST", "PATH_INFO" => path,
      "SCRIPT_NAME" => "", "QUERY_STRING" => "", "SERVER_NAME" => "example.org", "SERVER_PORT" => "80",
      "rack.url_scheme" => "http", "rack.input" => StringIO.new(raw), "rack.errors" => StringIO.new,
      "CONTENT_TYPE" => "application/json", "CONTENT_LENGTH" => raw.bytesize.to_s
    )
    payload = +""
    response.each { |part| payload << part }
    [status, JSON.parse(payload)]
  end

  def create_checkout
    post(OpenReceive::CheckoutsController, :create, "/openreceive/checkouts", { "reference" => REFERENCE })
  end

  # A scan that cannot finish refuses the mint as retryable, says so in the
  # log, and mints nothing: a payer told to try again is better off than one
  # handed a second invoice for an order that may be paid.
  def test_a_check_that_cannot_finish_refuses_the_mint_as_retryable
    commit_unpaid(HASH, expires_at: 1030)
    close_gate!
    @wallet.define_singleton_method(:list_transactions) { |_request| raise "relay unreachable" }

    status, body = create_checkout

    assert_equal 503, status
    assert_equal "INTERNAL", body.fetch("code")
    assert_equal "Could not confirm this order's earlier payment attempt. Please try again in a moment.",
                 body.fetch("message")
    assert_equal true, body.fetch("retryable")
    assert_equal [[HASH]], @walks
    assert_equal 1, OpenReceivePayment.where(reference: REFERENCE).count
    assert_empty @wallet.transactions, "nothing may be minted"
    assert_includes @log.string, "payment.reconcile.before_mint.failed"
  end

  # The case the check exists for: the payer paid the invoice, reloaded
  # inside the scan gate's interval and picked a coin. No deposit address.
  def test_a_swap_create_is_refused_when_an_earlier_invoice_was_paid
    commit_unpaid(HASH, expires_at: 1030)
    close_gate!
    @wallet.add_transaction(HASH, state: "settled", settled_at: 990)

    status, body = post(OpenReceive::SwapsController, :create, "/openreceive/swaps",
      { "reference" => REFERENCE, "pay_in_asset" => "USDT_TRON" })

    assert_equal 409, status, body.inspect
    assert_equal "This reference is already paid.", body.fetch("message")
    assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: HASH).status
    assert_equal "paid", @order.reload.status
  end

  # Twin of the Go TestAPaidInvoiceIsFoundWhenTheWalletsClockRunsAhead. A
  # wallet whose clock runs three minutes ahead lists the payment after the
  # host's "now". The check before a new attempt ends by the wallet's clock
  # (its own expiry plus the grace), so it still finds the order paid; ending
  # at the host's time plus a minute, it handed out a deposit address.
  def test_a_paid_invoice_is_found_when_the_wallets_clock_runs_ahead
    made_at = 1000 + 180
    paid_at = made_at + 20
    OpenReceivePayment.commit_attempt!(
      reference: REFERENCE, payment_hash: HASH,
      checkout: {
        "reference" => REFERENCE, "payment_hash" => HASH, "bolt11" => "lnbc-ahead", "amount_msats" => 1000,
        "created_at" => made_at, "created_at_source" => "wallet", "expires_at" => made_at + 600
      }
    )
    close_gate!
    asked = []
    # The wallet lists a payment at the time it was paid, as Alby Hub does.
    @wallet.define_singleton_method(:list_transactions) do |request|
      asked << request
      listed = request.fetch("offset", 0).zero? && request.fetch("from", 0) <= paid_at &&
               (!request.key?("until") || paid_at <= request.fetch("until"))
      row = { "type" => "incoming", "payment_hash" => HASH, "amount_msats" => 1000,
              "created_at" => made_at, "settled_at" => paid_at, "transaction_state" => "settled" }
      { "transactions" => listed ? [row] : [] }
    end

    status, body = post(OpenReceive::SwapsController, :create, "/openreceive/swaps",
      { "reference" => REFERENCE, "pay_in_asset" => "USDT_TRON" })

    assert_equal 409, status, body.inspect
    assert_equal "This reference is already paid.", body.fetch("message")
    assert_equal [[HASH]], @walks
    assert_equal made_at - 60, asked.first.fetch("from")
    assert_equal made_at + 600 + OpenReceive::Server::Reconciliation::EXPIRY_GRACE_SECONDS, asked.first.fetch("until")
    assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: HASH).status
    assert_equal "paid", @order.reload.status
    assert_equal 1, OpenReceivePayment.where(reference: REFERENCE).count
  end

  # An attempt the request's own gated pass already checked is not walked a
  # second time: the create mints after one scan, not two.
  def test_attempts_the_gated_pass_checked_are_not_walked_again
    commit_unpaid(HASH, expires_at: 1030)

    status, body = create_checkout

    assert_equal 201, status, body.inspect
    assert_empty @walks
    assert_equal 2, OpenReceivePayment.where(reference: REFERENCE).count
  end

  # Re-serving a committed attempt mints nothing, so it checks nothing.
  def test_re_serving_an_attempt_checks_nothing
    commit_unpaid(HASH, expires_at: 1500)
    close_gate!
    @wallet.define_singleton_method(:list_transactions) { |_request| raise "re-serving scanned the wallet" }

    status, body = create_checkout

    assert_equal 201, status, body.inspect
    assert_equal HASH, body.dig("checkout", "payment_hash")
    assert_empty @walks
  end

  # Only invoices that expired less than ten minutes ago are checked; an
  # older one is left to the gated pass.
  def test_an_invoice_expired_past_the_lookback_is_not_checked
    commit_unpaid(HASH, expires_at: 1000 - OpenReceive::EARLIER_ATTEMPT_LOOKBACK_SECONDS)
    close_gate!
    @wallet.define_singleton_method(:list_transactions) { |_request| raise "an old invoice was scanned" }

    status, body = create_checkout

    assert_equal 201, status, body.inspect
    assert_empty @walks
  end
end

class PaymentSafetyProgressTest
  include ActiveSupport::Testing::TimeHelpers

  # Twin of the JS "a pass that ends inside its time bound keeps its result
  # when ten clock seconds have ticked". A pass may read the wallet for nine
  # seconds, and the gate counts whole seconds: claimed at 1100.9 it reads
  # 1100, and ending at 1110.3 it reads 1110. A lease of ten seconds was over
  # by then, so the pass lost its last checkpoint and with it its results.
  def test_a_pass_that_ends_inside_its_time_bound_keeps_its_result_when_ten_clock_seconds_have_ticked
    hash = unique_hash
    travel_to(Time.at(1100).utc)
    store(hash, "slow", 1090)
    test = self
    @wallet.define_singleton_method(:list_transactions) do |_request|
      test.travel_to(Time.at(1110).utc)
      { "transactions" => [] }
    end

    result = OpenReceive.gated_reconcile!

    assert_equal "ran", result.fetch("reason")
    assert_equal [hash], result.fetch("checks").map { |check| check.fetch("payment_hash") }
  end

  # A pass that died holds the gate for its lease and no longer.
  def test_a_pass_that_died_holds_the_gate_for_its_lease_and_no_longer
    now = 1100
    travel_to(Time.at(now).utc)
    store(unique_hash, "died", 1090)
    @wallet.define_singleton_method(:list_transactions) { |_request| raise "relay closed" }

    capture_log { assert_equal "scan_failed", OpenReceive.gated_reconcile!(now: now).fetch("reason") }

    assert_equal 12, OpenReceive::RECONCILE_GATE_LEASE_SECONDS
    assert_nil OpenReceiveMeta.claim_reconcile_gate(now: now + 11, interval_seconds: 3)
    refute_nil OpenReceiveMeta.claim_reconcile_gate(now: now + 12, interval_seconds: 3)
  end

  # One pending row whose saved invoice cannot be read stopped the whole pass
  # ("scan_failed", every time), so no other payment was found while it stayed
  # pending. It is passed over and logged, and the others are checked.
  def test_an_unreadable_pending_row_does_not_stop_the_pass_from_checking_the_others
    now = Time.now.to_i
    paid = unique_hash
    broken = unique_hash
    store(broken, "broken", now - 5)
    store(paid, "paid", now)
    OpenReceivePayment.find_by!(payment_hash: broken).update_columns(checkout_data: { "bolt11" => "lnbc-without-an-expiry" })
    @wallet.add_transaction(paid, state: "settled", settled_at: now)

    lines = capture_log { assert_equal "ran", OpenReceive.gated_reconcile!(now: now + 1).fetch("reason") }

    assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: paid).status
    assert_equal 1, @paid.length
    assert_equal "pending", OpenReceivePayment.find_by!(payment_hash: broken).status
    assert(lines.any? { |line| line.include?("payment.reconcile.unreadable_row") && line.include?(broken) })
  end

  def test_positive_finality_survives_a_later_invalid_page
    now = Time.now.to_i
    first, second = "1" * 64, "2" * 64
    store(first, "first", now)
    store(second, "second", now)
    rows = [{ "payment_hash" => first, "settled_at" => now + 500 }]
    rows.concat(Array.new(19) { |i| { "payment_hash" => format("%064x", 100 + i) } })
    @wallet.define_singleton_method(:list_transactions) do |request|
      { "transactions" => request.fetch("offset").zero? ? rows : [nil, "invalid"] }
    end
    assert_equal "scan_failed", OpenReceive.gated_reconcile!(now: now + 1600).fetch("reason")
    assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: first).status
    assert_equal "pending", OpenReceivePayment.find_by!(payment_hash: second).status
    assert_equal 1, @paid.length
  end

  [false, true].product([2600, 2900]).each do |notification, observed|
    define_method("test_late_swap_#{notification ? 'notification' : 'scan'}_at_#{observed}") do
      hash = "1" * 64
      travel_to(Time.at(1000).utc) do
        store(hash, "late", 1000, wallet_expiry: 2800, swap_data: build_swap_data(expires_at: 1600))
      end
      travel_to(Time.at(2500).utc) do
        OpenReceive.reconcile!
        assert_equal "pending", OpenReceivePayment.find_by!(payment_hash: hash).status
      end
      travel_to(Time.at(observed).utc) do
        @wallet.add_transaction(hash, state: "settled", settled_at: 2600)
        event = { "notification_type" => "payment_received", "notification" => @wallet.transactions.last }
        if notification
          assert OpenReceive.send(:settle_from_notification!, event)
        else
          OpenReceive.reconcile!
        end
        assert_equal "settled", OpenReceivePayment.find_by!(payment_hash: hash).status
        refute OpenReceive.send(:settle_from_notification!, event)
        OpenReceive.reconcile!(now: observed + 12)
        assert_equal 1, @paid.length
        refute_nil OpenReceivePayment.find_by!(payment_hash: hash).swap_data
      end
    end
  end
end
