# frozen_string_literal: true

require "minitest/autorun"
require "openreceive/server"
require "stringio"

class FailClosedPreflightTest < Minitest::Test
  class ReceiveOnlyWallet
    def make_invoice(_request) = {}
    def list_transactions(_request) = { "transactions" => [] }
  end

  class SpendCapableWallet < ReceiveOnlyWallet
    def initialize(methods_key: "methods", methods: %w[make_invoice list_transactions pay_invoice multi_pay_invoice])
      @info = { methods_key => methods }
    end

    def get_info
      @info
    end
  end

  class CamelCaseServiceInfoWallet < ReceiveOnlyWallet
    def getWalletServiceInfo # rubocop:disable Naming/MethodName
      { "result" => { "capabilities" => %w[makeInvoice listTransactions payInvoice] } }
    end
  end

  class UnreadableInfoWallet < ReceiveOnlyWallet
    def get_info
      raise "relay timeout"
    end
  end

  class UnsupportedEncryptionWallet < ReceiveOnlyWallet
    def get_info
      { "methods" => %w[make_invoice list_transactions], "encryption" => %w[nip99] }
    end
  end

  def build_service(wallet, **options)
    OpenReceive::Server::Service.new(nwc_client: wallet, clock: -> { 1000 }, **options)
  end

  def test_boot_refuses_a_spend_capable_connection
    error = assert_raises(OpenReceive::Server::SpendCapableWalletError) do
      build_service(SpendCapableWallet.new)
    end
    assert_match(/pay_invoice/, error.message)
    assert_match(/OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC/, error.message)
  end

  def test_boot_refuses_camel_case_capabilities
    assert_raises(OpenReceive::Server::SpendCapableWalletError) do
      build_service(CamelCaseServiceInfoWallet.new)
    end
  end

  def test_config_override_allows_a_spend_capable_connection
    assert build_service(SpendCapableWallet.new, allow_spend_capable_wallet: true)
  end

  def test_env_override_allows_a_spend_capable_connection
    ENV["OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC"] = "yes"
    assert build_service(SpendCapableWallet.new)
  ensure
    ENV.delete("OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC")
  end

  def test_non_truthy_env_value_still_refuses
    ENV["OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC"] = "0"
    assert_raises(OpenReceive::Server::SpendCapableWalletError) do
      build_service(SpendCapableWallet.new)
    end
  ensure
    ENV.delete("OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC")
  end

  def test_boot_fails_closed_when_capabilities_cannot_be_read
    error = assert_raises(OpenReceive::Server::WalletPreflightError) do
      build_service(UnreadableInfoWallet.new)
    end
    assert_match(/could not read wallet info/, error.message)
    assert_match(/relay timeout/, error.message)
  end

  def test_read_failure_fails_closed_even_with_the_spend_override
    assert_raises(OpenReceive::Server::WalletPreflightError) do
      build_service(UnreadableInfoWallet.new, allow_spend_capable_wallet: true)
    end
  end

  def test_boot_proceeds_when_the_client_has_no_info_method
    assert build_service(ReceiveOnlyWallet.new)
  end

  def test_boot_refuses_a_wallet_that_cannot_receive
    error = assert_raises(OpenReceive::Server::WalletPreflightError) do
      build_service(SpendCapableWallet.new(methods: %w[get_info get_balance]))
    end
    assert_match(/make_invoice and list_transactions/, error.message)
  end

  def test_receive_readiness_is_enforced_even_with_the_spend_override
    assert_raises(OpenReceive::Server::WalletPreflightError) do
      build_service(SpendCapableWallet.new(methods: %w[pay_invoice]), allow_spend_capable_wallet: true)
    end
  end

  def test_boot_refuses_an_unsupported_encryption_mode
    wallet = UnsupportedEncryptionWallet.new
    error = assert_raises(OpenReceive::Server::WalletPreflightError) do
      build_service(wallet)
    end
    assert_match(/encryption/, error.message)
  end

  def test_receive_only_capabilities_boot_normally
    assert build_service(SpendCapableWallet.new(methods: %w[make_invoice list_transactions get_info]))
  end
end

class StorageFreeServerTest < Minitest::Test
  # A bare handler call is the contract type; the content-type gate is tested explicitly below.
  JSON_REQUEST = { "CONTENT_TYPE" => "application/json" }.freeze

  SPEC_DIR = File.expand_path("../../../../spec", __dir__)

  class Wallet
    attr_reader :transactions, :requests

    def initialize
      @counter = 0
      @transactions = []
      @requests = []
    end

    def make_invoice(request)
      @requests << request
      @counter += 1
      hash = @counter.to_s(16).rjust(64, "0")
      @transactions << {
        "type" => "incoming", "payment_hash" => hash, "invoice" => "ln-test-#{@counter}",
        "amount_msats" => request.fetch("amount_msats"), "transaction_state" => "pending",
        "created_at" => 1000
      }
      { "invoice" => "ln-test-#{@counter}", "payment_hash" => hash,
        "amount_msats" => request.fetch("amount_msats"), "created_at" => 1000, "expires_at" => 1600 }
    end

    def list_transactions(request)
      rows = @transactions.slice(request.fetch("offset", 0), request.fetch("limit", 20)) || []
      { "transactions" => rows }
    end
  end

  class SwapProvider
    attr_reader :order

    def name
      "test-swap"
    end

    def supported_pay_in_assets
      ["USDT_TRON"]
    end

    def invoice_expiry_seconds(pay_in_asset:)
      600
    end

    def create_swap(_input)
      @order = {
        "provider" => name,
        "provider_order_id" => "ruby-swap-1",
        "pay_in_asset" => "USDT_TRON",
        "deposit_address" => "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb",
        "deposit_amount" => "1.05",
        "state" => "awaiting_deposit",
        "expires_at" => 1500
      }
    end

    def get_status(_stored_order)
      @order.dup
    end

    def request_refund(_current_order, _address)
      @order["state"] = "refund_pending"
    end

    def force_refund_required
      @order["state"] = "refund_required"
    end
  end

  def setup
    @wallet = Wallet.new
    @service = OpenReceive::Server::Service.new(
      nwc_client: @wallet,
      price_provider: Struct.new(:unused) do
        def btc_fiat_price(_currency)
          "50000.00"
        end
      end.new,
      clock: -> { 1000 }
    )
  end

  # A host on the mounted routes writes no invoice code at all, so the display
  # string it returns beside the price is the only copy it can put in front of a
  # payer. Without the fallback every such host mints BOLT11s with an empty
  # description and the payer's wallet shows a blank line next to the amount.
  def described_app(description: "2 kg Ataulfo mangoes")
    OpenReceive::Server::RackApp.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: lambda do |**_context|
        amount = { "amount" => { "sats" => 1 } }
        description.nil? ? amount : amount.merge("description" => description)
      end,
      on_checkout_created: ->(**_payment) {},
      on_paid: ->(_payment) {}
    )
  end

  def post_checkout(app, body)
    app.call(
      "REQUEST_METHOD" => "POST",
      "PATH_INFO" => "/openreceive/checkouts",
      "QUERY_STRING" => "",
      "CONTENT_TYPE" => "application/json",
      "rack.input" => StringIO.new(JSON.generate(body))
    )
  end

  def test_host_description_is_the_invoice_memo_when_the_body_writes_none
    app = described_app
    status, = post_checkout(app, { "reference" => "order-described" })
    assert_equal 201, status
    assert_equal "2 kg Ataulfo mangoes", @wallet.requests.last["description"]

    # A blank memo is the same as none: whitespace must not silently blank the
    # description the checkout itself is showing.
    status, = post_checkout(app, { "reference" => "order-blank", "memo" => "   " })
    assert_equal 201, status
    assert_equal "2 kg Ataulfo mangoes", @wallet.requests.last["description"]
  end

  def test_explicit_body_memo_beats_the_host_description
    status, = post_checkout(described_app, { "reference" => "order-own", "memo" => "Table 4" })
    assert_equal 201, status
    assert_equal "Table 4", @wallet.requests.last["description"]
  end

  # `memo` is a string in the contract. A number, a list or an object in its
  # place is the same as none (the JS and Go handlers read it so): it must not
  # reach the wallet as the invoice's description.
  def test_a_memo_that_is_not_text_never_reaches_the_wallet
    [123, true, ["Table 4"], { "text" => "Table 4" }].each_with_index do |memo, index|
      status, = post_checkout(described_app, { "reference" => "order-odd-#{index}", "memo" => memo })
      assert_equal 201, status, memo.inspect
      assert_equal "2 kg Ataulfo mangoes", @wallet.requests.last["description"], memo.inspect

      status, = post_checkout(described_app(description: nil), { "reference" => "order-bare-#{index}", "memo" => memo })
      assert_equal 201, status, memo.inspect
      refute @wallet.requests.last.key?("description"), memo.inspect
    end
  end

  # `metadata` is an object in the contract. Anything else in its place is the
  # payer's mistake and a 400 with the JS handler's message, before any wallet
  # call: read as "none", null made an invoice and a string or a list a 500.
  def test_metadata_that_is_not_an_object_is_a_400_and_never_reaches_the_wallet
    [nil, "note", 7, true, ["a"], []].each_with_index do |metadata, index|
      status, _headers, chunks = post_checkout(described_app, { "reference" => "order-meta-#{index}", "metadata" => metadata })
      body = JSON.parse(chunks.join)
      assert_equal [400, "INVALID_REQUEST", "metadata must be an object."],
                   [status, body.fetch("code"), body.fetch("message")], metadata.inspect
    end
    assert_empty @wallet.requests

    # An object reaches the invoice beside the reference; left out, the
    # reference stands alone.
    status, = post_checkout(described_app, { "reference" => "order-meta-ok", "metadata" => { "table" => "4" } })
    assert_equal 201, status
    assert_equal({ "table" => "4", "reference" => "order-meta-ok" }, @wallet.requests.last.fetch("metadata"))
    status, = post_checkout(described_app, { "reference" => "order-meta-none" })
    assert_equal 201, status
    assert_equal({ "reference" => "order-meta-none" }, @wallet.requests.last.fetch("metadata"))
  end

  def test_host_without_description_mints_an_invoice_without_one
    status, = post_checkout(described_app(description: nil), { "reference" => "order-bare" })
    assert_equal 201, status
    refute @wallet.requests.last.key?("description")
  end

  def test_lsc_uri_shared_vectors
    vectors = JSON.parse(File.read(File.join(SPEC_DIR, "test-vectors/lsc-uri.json")))
    vectors.fetch("valid").each do |vector|
      assert_equal vector.fetch("expected"), OpenReceive::Server::LscUri.parse(vector.fetch("uri")), vector.fetch("name")
    end
    vectors.fetch("invalid").each do |vector|
      assert_raises(ArgumentError, vector.fetch("name")) do
        OpenReceive::Server::LscUri.parse(vector.fetch("uri"))
      end
    end
  end

  def test_config_reads_only_secret_environment_variables
    env = {
      "NWC_URI" => "nostr+walletconnect://example",
      "LSC_URI_PRIMARY" => "lightning+swapconnect://ff.example/?key=k&secret=s"
    }
    config = OpenReceive::Server::Config.load(env: env)
    assert_equal env.fetch("NWC_URI"), config.nwc
    assert_equal 1, config.lsc_connections.length
    refute_includes config.inspect, env.fetch("NWC_URI")
    refute_includes config.to_h.to_s, "secret=s"
  end

  def test_checkout_and_payment_check_are_storage_free
    checkout = @service.create_checkout("reference" => "ruby-1", "amount" => { "sats" => 1000 })
    refute_respond_to @service, :store
    assert_equal "pending", @service.reconcile_payments(
      "attempts" => [{
        "payment_hash" => checkout["payment_hash"],
        "created_at" => checkout["created_at"]
      }]
    ).first["status"]
    @wallet.transactions.first["transaction_state"] = "settled"
    @wallet.transactions.first["settled_at"] = 1010
    assert_equal 1010, @service.reconcile_payments(
      "attempts" => [{
        "payment_hash" => checkout["payment_hash"],
        "created_at" => checkout["created_at"]
      }]
    ).first["paid_at"]
  end

  # A wallet with its own expiry clamp must still be usable for plain checkouts:
  # the ledger row stores the wallet's expires_at, so reuse buffering,
  # reconciliation, and expiry+grace all stay consistent with the real invoice.
  def test_create_checkout_records_a_clamped_wallet_expiry_instead_of_refusing
    wallet = clamping_wallet(4600)
    logged = []
    logger = Object.new
    logger.define_singleton_method(:warn) { |message| logged << message }
    service = OpenReceive::Server::Service.new(nwc_client: wallet, clock: -> { 1000 }, logger: logger)

    checkout = service.create_checkout("reference" => "ruby-expiry", "amount" => { "sats" => 1000 })

    assert_equal 600, wallet.last_request.fetch("expiry")
    assert_equal 4600, checkout.fetch("expires_at")
    assert_equal 1, logged.length
    assert_match(/invoice_expiry.adjusted/, logged.first)
    assert_match(/requested 600s, got 3600s/, logged.first)
  end

  # The swap path is the one that REQUIRES a floor: its shadow invoice must
  # outlive the provider order, so an invoice the wallet cut short strands a
  # deposit the payer already sent.
  def test_create_checkout_fails_closed_when_wallet_undercuts_a_required_expiry
    wallet = clamping_wallet(1600)
    logged = []
    logger = Object.new
    logger.define_singleton_method(:error) { |message| logged << message }
    logger.define_singleton_method(:warn) { |message| logged << message }
    service = OpenReceive::Server::Service.new(nwc_client: wallet, clock: -> { 1000 }, logger: logger)

    error = assert_raises(OpenReceive::Server::WalletContractError) do
      service.create_checkout(
        "reference" => "ruby-expiry", "amount" => { "sats" => 1000 }, "expiry_seconds" => 1800
      )
    end

    assert_equal 1800, wallet.last_request.fetch("expiry")
    assert_equal 502, error.status
    assert_equal "UNSUPPORTED_METHOD", error.code
    # JS-parity wire copy: the short form goes on the wire, the detailed
    # diagnostic is logged only.
    assert_equal "Error with the backing NWC wallet: it did not honor the requested invoice expiry.",
                 error.message
    assert_equal 1, logged.length
    assert_match(/required 1800s, got 600s/, logged.first)
  end

  # The order is bound to the invoice's payment hash, so an invoice for
  # another amount (a relay replaying an older, smaller one, say) would settle
  # the order for that amount. It is refused before a payer sees it.
  def test_create_checkout_refuses_an_invoice_for_a_different_amount
    [1_000, 999_000, 1_001_000].each do |minted|
      wallet = clamping_wallet(1900)
      wallet.define_singleton_method(:make_invoice) { |request| super(request).merge("amount_msats" => minted) }
      logged = []
      logger = Object.new
      logger.define_singleton_method(:error) { |message| logged << message }
      service = OpenReceive::Server::Service.new(nwc_client: wallet, clock: -> { 1000 }, logger: logger)

      error = assert_raises(OpenReceive::Server::WalletContractError) do
        service.create_checkout("reference" => "ruby-amount", "amount" => { "sats" => 1000 })
      end

      assert_equal 502, error.status
      assert_equal "UNSUPPORTED_METHOD", error.code
      assert_equal "Error with the backing NWC wallet: it returned an invoice for a different amount.", error.message
      assert_equal 1, logged.length
      assert_match(/invoice_amount.rejected: .* for #{minted} msats when 1000000 were requested/, logged.first)
    end
  end

  # A wallet that mints LONGER than a required floor is fine: the shadow
  # invoice still outlives the provider order.
  def test_create_checkout_accepts_a_wallet_minting_longer_than_a_required_expiry
    service = OpenReceive::Server::Service.new(
      nwc_client: clamping_wallet(4600), clock: -> { 1000 }
    )
    checkout = service.create_checkout(
      "reference" => "ruby-expiry-long", "amount" => { "sats" => 1000 }, "expiry_seconds" => 1800
    )
    assert_equal 4600, checkout.fetch("expires_at")
  end

  # A wallet that mints its own expires_at regardless of the requested expiry.
  def clamping_wallet(expires_at)
    Class.new do
      attr_reader :last_request

      def initialize(expires_at)
        @expires_at = expires_at
      end

      def make_invoice(request)
        @last_request = request
        {
          "invoice" => "ln-clamped-expiry",
          "payment_hash" => "a" * 64,
          "amount_msats" => request.fetch("amount_msats"),
          "created_at" => 1000,
          "expires_at" => @expires_at
        }
      end

      def list_transactions(_request)
        { "transactions" => [] }
      end
    end.new(expires_at)
  end

  def test_handler_commits_before_returning_invoice
    committed = []
    handler = OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: ->(**_context) { { "amount" => { "sats" => 5 } } },
      on_checkout_created: ->(**payment) { committed << payment },
      on_paid: ->(_payment) {}
    )
    status, _headers, body = handler.create_checkout(
      raw_body: JSON.generate("reference" => "ruby-http"),
      request: JSON_REQUEST, request_id: "req-1"
    )
    assert_equal 201, status
    assert_equal body.dig("checkout", "payment_hash"), committed.first.fetch(:payment_hash)
    refute body.key?("order_access_token")
  end

  def test_handler_reuses_host_rows_live_payment_hash
    committed = nil
    handler = OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: lambda do |**_context|
        {
          "amount" => { "sats" => 5 },
          "payment_hash" => committed&.fetch(:payment_hash),
          "checkout" => committed&.fetch(:checkout)
        }.compact
      end,
      on_checkout_created: ->(**payment) { committed = payment },
      on_paid: ->(_payment) {}
    )
    request = { raw_body: JSON.generate("reference" => "ruby-retry"), request: JSON_REQUEST }
    first = handler.create_checkout(**request, request_id: "req-a")
    second = handler.create_checkout(**request, request_id: "req-b")
    assert_equal 201, first.first
    assert_equal 201, second.first
    assert_equal first.last.dig("checkout", "payment_hash"), second.last.dig("checkout", "payment_hash")
    assert_equal 1, @wallet.transactions.length
  end

  # A storage-aware caller hands create a check of the reference's earlier
  # unpaid attempts (the Rails engine's check_earlier_attempts!). It runs only
  # when the create would mint, after the rate limit; a settled check refuses
  # as already paid, a check that raises refuses as retryable, and neither
  # mints. Mirrors the JS assertEarlierAttemptsUnpaid.
  def test_create_checks_earlier_attempts_only_before_a_mint
    order = []
    outcome = nil
    committed = nil
    handler = OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: lambda do |**_context|
        { "amount" => { "sats" => 5 }, "payment_hash" => committed&.fetch(:payment_hash),
          "checkout" => committed&.fetch(:checkout) }.compact
      end,
      on_checkout_created: ->(**payment) { committed = payment },
      on_paid: ->(_payment) {},
      rate_limit: ->(_context) { order << :rate_limit }
    )
    check = lambda do |reference|
      order << [:check, reference]
      raise "relay unreachable" if outcome == :raise

      [{ "payment_hash" => "7f" * 32, "status" => outcome.to_s }]
    end
    create = lambda do |id|
      handler.create_checkout(raw_body: JSON.generate("reference" => "ruby-earlier"), request: JSON_REQUEST,
                              request_id: id, check_earlier_attempts: check)
    end

    outcome = :settled
    status, _headers, body = create.call("req-paid")
    assert_equal [409, "CONFLICT", "This reference is already paid."],
                 [status, body.fetch("code"), body.fetch("message")]
    assert_equal [:rate_limit, [:check, "ruby-earlier"]], order

    outcome = :raise
    raised = nil
    _out, err = capture_io { raised = create.call("req-raise") }
    status, _headers, body = raised
    assert_equal [503, "INTERNAL", true], [status, body.fetch("code"), body.fetch("retryable")]
    assert_match(/payment\.reconcile\.before_mint\.failed: .*relay unreachable/, err)
    assert_equal "Could not confirm this order's earlier payment attempt. Please try again in a moment.",
                 body.fetch("message")
    assert_empty @wallet.transactions, "a refused create mints nothing"

    outcome = :pending
    assert_equal 201, create.call("req-mint").first
    assert_equal 1, @wallet.transactions.length
    # Re-serving the committed attempt mints nothing and checks nothing.
    order.clear
    assert_equal 201, create.call("req-reuse").first
    assert_empty order
  end

  def test_handler_checks_the_exact_host_owned_payment_attempt
    checkout = @service.create_checkout("reference" => "ruby-check", "amount" => { "sats" => 5 })
    selected_hash = checkout.fetch("payment_hash")
    delivered = []
    handler = OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: ->(context) { context.dig(:resource, :payment_hash) == selected_hash },
      resolve_checkout: lambda do |input:, **|
        {
          "amount" => { "sats" => 5 },
          "payment_hash" => input.fetch("payment_hash"),
          "checkout" => checkout
        }
      end,
      on_checkout_created: ->(**_payment) {},
      on_paid: ->(payment) { delivered << payment }
    )
    @wallet.transactions.first["transaction_state"] = "settled"
    @wallet.transactions.first["settled_at"] = 1010
    status, _headers, body = handler.check_payment(
      raw_body: JSON.generate(
        "reference" => "ruby-check",
        "payment_hash" => selected_hash
      ),
      request: JSON_REQUEST,
      request_id: "req-check"
    )
    assert_equal 200, status
    assert_equal selected_hash, body.fetch("payment_hash")
    assert_equal selected_hash, delivered.first.fetch("payment_hash")
  end

  def test_select_provider_fails_over_only_when_primary_is_down
    down = Class.new do
      def name = "primary-down"
      def supported_pay_in_assets = raise "primary unavailable"
    end.new
    backup = SwapProvider.new
    service = OpenReceive::Server::Service.new(
      nwc_client: @wallet,
      price_provider: nil,
      swap_providers: [down, backup],
      clock: -> { 1000 }
    )
    swap = service.create_swap(
      "reference" => "ruby-failover",
      "amount" => { "sats" => 20_000 },
      "pay_in_asset" => "USDT_TRON"
    )
    assert_equal "test-swap", swap.fetch("provider")
  end

  def test_select_provider_does_not_use_backup_when_primary_omits_asset
    primary = Class.new do
      def name = "primary-ok"
      def supported_pay_in_assets = ["SOL_SOL"]
    end.new
    backup = SwapProvider.new
    service = OpenReceive::Server::Service.new(
      nwc_client: @wallet,
      price_provider: nil,
      swap_providers: [primary, backup],
      clock: -> { 1000 }
    )
    error = assert_raises(OpenReceive::Server::ServiceError) do
      service.create_swap(
        "reference" => "ruby-no-failover",
        "amount" => { "sats" => 20_000 },
        "pay_in_asset" => "USDT_TRON"
      )
    end
    # JS-parity wire mapping: 503 INTERNAL with the selectProvider message.
    assert_equal 503, error.status
    assert_equal "INTERNAL", error.code
    assert_equal "No configured swap provider supports USDT_TRON.", error.message
  end

  def test_host_serialized_swap_data_recovers_state_and_controls_refunds
    provider = SwapProvider.new
    service = OpenReceive::Server::Service.new(
      nwc_client: @wallet,
      price_provider: nil,
      swap_providers: [provider],
      clock: -> { 1000 }
    )
    swap = service.create_swap(
      "reference" => "ruby-swap",
      "amount" => { "sats" => 20_000 },
      "pay_in_asset" => "USDT_TRON"
    )
    stored = JSON.parse(JSON.generate(swap.fetch("swap_data")))
    refute stored.key?("payment_hash")
    refute stored.key?("reference")

    provider.force_refund_required
    assert_equal "refund_required", service.get_swap(
      reference: swap.fetch("reference"), payment_hash: swap.fetch("payment_hash"), swap_data: stored
    ).fetch("provider_state")
    refunded = service.refund_swap(
      reference: swap.fetch("reference"),
      payment_hash: swap.fetch("payment_hash"),
      swap_data: stored,
      refund_address: "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb"
    )
    assert_equal "refund_pending", refunded.fetch("provider_state")
    refute refunded.key?("swap_data")
  end

  # Serves fixed pages by offset (or the same page forever when the wallet
  # ignores offset) and counts calls, so scans can be proven bounded.
  class PagedWallet
    attr_reader :calls

    def initialize(pages, ignore_offset: false)
      @pages = pages
      @ignore_offset = ignore_offset
      @calls = 0
    end

    def list_transactions(request)
      @calls += 1
      offset = @ignore_offset ? 0 : Integer(request.fetch("offset", 0))
      @pages.each do |page|
        return { "transactions" => page.drop(offset) } if offset < page.length
        offset -= page.length
      end
      { "transactions" => [] }
    end
  end

  def filler_page(page)
    Array.new(20) do |index|
      {
        "type" => "incoming",
        "payment_hash" => ("e" * 56) + format("%08d", (page * 10_000) + index),
        "amount_msats" => 1000,
        "transaction_state" => "settled",
        "created_at" => 1000,
        "settled_at" => 1100
      }
    end
  end

  def paged_service(wallet)
    OpenReceive::Server::Service.new(nwc_client: wallet, clock: -> { 1000 })
  end

  # A page-capped walk that never saw an attempt must OMIT it from the results
  # (retried next pass), never report not_found — not_found past expiry+grace
  # closes the attempt as expired, and the payment could be sitting on the
  # page the cap cut off (mirrors the JS reconcilePaymentAttempts).
  def test_truncated_scan_omits_unmatched_attempts_instead_of_not_found
    settled_hash = "1" * 64
    first_page = filler_page(0)
    first_page[0] = first_page[0].merge("payment_hash" => settled_hash, "settled_at" => 1200)
    wallet = PagedWallet.new([first_page, filler_page(1), filler_page(2)])
    results = paged_service(wallet).reconcile_payments(
      "attempts" => [
        { "payment_hash" => settled_hash, "created_at" => 1000 },
        { "payment_hash" => "2" * 64, "created_at" => 1000 }
      ],
      "max_pages" => 2
    )
    assert_equal 1, results.length
    assert_equal settled_hash, results.first.fetch("payment_hash")
    assert_equal "settled", results.first.fetch("status")
  end

  # A wallet that ignores `offset` serves the same page forever: the walk must
  # stop on the repeated page instead of paging to the cap, and the scan stays
  # marked incomplete so the unmatched attempt is omitted, not closed.
  def test_offset_ignoring_wallet_breaks_on_the_repeated_page_and_stays_truncated
    wallet = PagedWallet.new([filler_page(0)], ignore_offset: true)
    results = paged_service(wallet).reconcile_payments(
      "attempts" => [{ "payment_hash" => "2" * 64, "created_at" => 1000 }]
    )
    assert_empty results
    assert_equal 4, wallet.calls, "each scan must stop after one repeated page"
  end

  # A deadline-cut walk counts as truncated exactly like a page-cap cut: the
  # unmatched attempt is omitted and no further pages are fetched.
  def test_deadline_hit_counts_as_truncated_and_omits_unmatched_attempts
    wallet = PagedWallet.new([filler_page(0), filler_page(1), filler_page(2)])
    results = paged_service(wallet).reconcile_payments(
      "attempts" => [{ "payment_hash" => "2" * 64, "created_at" => 1000 }],
      "deadline" => Process.clock_gettime(Process::CLOCK_MONOTONIC) - 1
    )
    assert_empty results
    assert_equal 2, wallet.calls, "each scan must fetch exactly one page past the deadline"
  end

  # A complete walk (the wallet ran out of rows) still proves absence and
  # reports not_found. The window's start is padded by overlap_seconds against
  # a wallet clock that lags. Its end is never this host's own time: an attempt
  # that carries no wallet-given expiry has no end at all.
  def test_complete_scan_reports_not_found_and_never_ends_at_the_hosts_time
    requests = []
    wallet = Object.new
    wallet.define_singleton_method(:list_transactions) do |request|
      requests << request
      { "transactions" => [] }
    end
    results = paged_service(wallet).reconcile_payments(
      "attempts" => [{ "payment_hash" => "3" * 64, "created_at" => 1000 }]
    )
    assert_equal [{ "payment_hash" => "3" * 64, "status" => "not_found" }], results
    assert_equal 940, requests.first.fetch("from")
    refute requests.first.key?("until")
    # A caller's own end is still sent as given.
    requests.clear
    paged_service(wallet).reconcile_payments(
      "attempts" => [{ "payment_hash" => "3" * 64, "created_at" => 1000 }], "until" => 5000
    )
    assert_equal 5000, requests.first.fetch("until")
  end

  # Twin of the Go TestWalkEndsByTheWalletsClock. The walk before a new invoice
  # or swap ends where a scheduled window does: at the wallet's own expiry plus
  # the grace, and never at this host's own time. A wallet whose clock runs
  # ahead lists a payment after the host's "now"; a walk that ended at the
  # host's time plus a minute took that paid order for unpaid.
  def test_the_walk_ends_by_the_wallets_clock
    hash = ("0" * 62) + "aa"
    created_at = 10_000 # by the wallet's clock, three minutes ahead of the host's
    paid_at = created_at + 20
    host_now = created_at - 180 + 30
    grace = OpenReceive::Server::Reconciliation::EXPIRY_GRACE_SECONDS
    asked = []
    # The wallet lists a payment at the time it was paid, as Alby Hub does.
    wallet = Object.new
    wallet.define_singleton_method(:list_transactions) do |request|
      asked << request
      listed = request.fetch("offset", 0).zero? && request.fetch("from", 0) <= paid_at &&
               (!request.key?("until") || paid_at <= request.fetch("until"))
      row = { "type" => "incoming", "payment_hash" => hash, "amount_msats" => 1000,
              "created_at" => created_at, "settled_at" => paid_at }
      { "transactions" => listed ? [row] : [] }
    end
    service = OpenReceive::Server::Service.new(nwc_client: wallet, clock: -> { host_now })

    timed = { "payment_hash" => hash, "created_at" => created_at, "expires_at" => created_at + 600,
              "created_at_source" => "wallet" }
    checks = service.reconcile_payments("attempts" => [timed])
    assert_equal ["settled"], checks.map { |check| check.fetch("status") }
    assert_equal created_at - 60, asked.first.fetch("from")
    assert_equal created_at + 600 + grace, asked.first.fetch("until")

    # An invoice the host timed has no end the wallet gave: the walk has none.
    asked.clear
    hosted = { "payment_hash" => hash, "created_at" => host_now - 30, "expires_at" => host_now + 570,
               "created_at_source" => "host" }
    checks = service.reconcile_payments("attempts" => [hosted])
    assert_equal ["settled"], checks.map { |check| check.fetch("status") }
    refute asked.first.key?("until")

    # One host-timed attempt among wallet-timed ones leaves the walk without an
    # end; all wallet-timed, it ends at the last one's expiry plus the grace.
    asked.clear
    later = timed.merge("payment_hash" => "b" * 64, "expires_at" => created_at + 900)
    service.reconcile_payments("attempts" => [timed, later])
    assert_equal created_at + 900 + grace, asked.first.fetch("until")
    asked.clear
    service.reconcile_payments("attempts" => [timed, hosted.merge("payment_hash" => "c" * 64)])
    refute asked.first.key?("until")
  end

  # A truncated list_transactions walk omits the hash rather than reporting
  # not_found, so a caller cannot close a paid attempt from an incomplete scan.
  def test_reconcile_payments_omits_a_hash_the_walk_cannot_prove
    wallet = PagedWallet.new([filler_page(0)], ignore_offset: true)
    results = paged_service(wallet).reconcile_payments(
      "attempts" => [{ "payment_hash" => "2" * 64, "created_at" => 1000 }]
    )
    assert_equal [], results
  end

  # A complete walk whose page dropped a row that could be the attempt (its
  # hash unreadable, or readable and expected) proves nothing absent: the
  # attempt is omitted, never not_found. A dropped row naming another invoice
  # is harmless, and absence still holds.
  def test_a_dropped_row_that_could_be_the_attempt_leaves_absence_unproven
    settled_hash = "1" * 64
    gone_hash = "3" * 64
    settled_row = filler_page(0).first.merge("payment_hash" => settled_hash, "settled_at" => 1200)
    attempts = [
      { "payment_hash" => settled_hash, "created_at" => 1000 },
      { "payment_hash" => gone_hash, "created_at" => 1000 }
    ]
    run = lambda do |dropped|
      paged_service(PagedWallet.new([[settled_row, dropped]])).reconcile_payments("attempts" => attempts)
        .to_h { |result| [result.fetch("payment_hash"), result.fetch("status")] }
    end

    assert_equal({ settled_hash => "settled" },
      run.call({ "type" => "incoming", "payment_hash" => gone_hash, "amount" => "garbage" }))
    assert_equal({ settled_hash => "settled" }, run.call({ "type" => "incoming", "payment_hash" => "not-hex" }))
    assert_equal({ settled_hash => "settled" }, run.call("scalar row"))
    assert_equal({ settled_hash => "settled", gone_hash => "not_found" },
      run.call({ "type" => "incoming", "payment_hash" => "e" * 64, "amount" => "garbage" }))
  end

  # The refund address is the last chance to recover a mis-sent deposit: it is
  # validated against the order's own pay-in network (length + checksum) with
  # the JS 400 contract BEFORE anything reaches the provider's emergency
  # endpoint.
  def test_refund_swap_rejects_an_invalid_refund_address_before_the_provider
    provider = SwapProvider.new
    service = OpenReceive::Server::Service.new(
      nwc_client: @wallet,
      price_provider: nil,
      swap_providers: [provider],
      clock: -> { 1000 }
    )
    swap = service.create_swap(
      "reference" => "ruby-refund-checksum",
      "amount" => { "sats" => 20_000 },
      "pay_in_asset" => "USDT_TRON"
    )
    provider.force_refund_required
    refund = lambda do |address|
      service.refund_swap(
        reference: swap.fetch("reference"),
        payment_hash: swap.fetch("payment_hash"),
        swap_data: swap.fetch("swap_data"),
        refund_address: address
      )
    end

    error = assert_raises(OpenReceive::Server::ValidationError) do
      refund.call("T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwa")
    end
    assert_equal "refundAddress is not a valid USDT_TRON address.", error.message
    error = assert_raises(OpenReceive::Server::ValidationError) { refund.call("x" * 301) }
    assert_equal "refundAddress is invalid.", error.message
    error = assert_raises(OpenReceive::Server::ValidationError) { refund.call("   ") }
    assert_equal "refundAddress is invalid.", error.message
    assert_equal "refund_required", provider.order.fetch("state"),
                 "no rejected address may reach the provider"

    assert_equal "refund_pending",
                 refund.call("T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb").fetch("provider_state")
  end

  # One spelling per input, matching the JS service, whose
  # normalizeCreateCheckoutRequest rejects aliases in either casing rather than
  # ignoring them. The Ruby service takes snake_case only: a camelCase key is
  # not a second accepted spelling, it is simply a missing field.
  def test_service_input_keys_are_snake_case_only
    service = OpenReceive::Server::Service.new(
      nwc_client: @wallet,
      price_provider: nil,
      swap_providers: [SwapProvider.new],
      clock: -> { 1000 }
    )
    error = assert_raises(OpenReceive::Server::ValidationError) do
      service.quote_swap("amount" => { "sats" => 20_000 }, "payInAsset" => "USDT_TRON")
    end
    assert_equal "payInAsset is not supported.", error.message

    # A payer-supplied "expirySeconds" no longer beats the checkout default:
    # only the snake_case key the swap path passes can set the invoice window.
    checkout = @service.create_checkout(
      "reference" => "ruby-camel-expiry", "amount" => { "sats" => 1000 }, "expirySeconds" => 60
    )
    assert_equal 1000 + 600, checkout.fetch("expires_at")
  end

  # Missing required inputs are payer errors: 400 INVALID_REQUEST, never a
  # bare KeyError surfacing as an opaque 500 (matches prepare_checkout).
  def test_missing_inputs_map_to_validation_errors
    service = OpenReceive::Server::Service.new(
      nwc_client: @wallet,
      price_provider: nil,
      swap_providers: [SwapProvider.new],
      clock: -> { 1000 }
    )
    assert_raises(OpenReceive::Server::ValidationError) do
      service.quote_swap("pay_in_asset" => "USDT_TRON")
    end
    assert_raises(OpenReceive::Server::ValidationError) do
      service.create_swap("reference" => "ruby-l90", "pay_in_asset" => "USDT_TRON")
    end
  end

  # A settled payments/check body must never leak wallet secrets: the raw
  # transaction's preimage, invoice, and any other non-whitelisted field stay
  # server-side (mirrors the JS publicPaymentDetails whitelist).
  def test_settled_payment_check_exposes_only_public_wallet_details
    checkout = @service.create_checkout("reference" => "ruby-public", "amount" => { "sats" => 5 })
    hash = checkout.fetch("payment_hash")
    handler = OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: lambda do |**_context|
        { "amount" => { "sats" => 5 }, "payment_hash" => hash, "checkout" => checkout }
      end,
      on_checkout_created: ->(**_payment) {},
      on_paid: ->(_payment) {}
    )
    row = @wallet.transactions.first
    row["transaction_state"] = "settled"
    row["settled_at"] = 1010
    row["preimage"] = "2" * 64
    status, _headers, body = handler.check_payment(
      raw_body: JSON.generate("reference" => "ruby-public", "payment_hash" => hash),
      request: JSON_REQUEST,
      request_id: "req-public"
    )
    assert_equal 200, status
    assert_equal "settled", body.fetch("status")
    details = body.fetch("details")
    transaction = details.fetch("transaction")
    refute transaction.key?("preimage"), "preimage must never reach the payer"
    refute transaction.key?("invoice"), "the raw invoice must never reach the payer"
    assert_empty transaction.keys -
                 %w[payment_hash transaction_state amount_msats fees_paid_msats created_at settled_at expires_at],
                 "only whitelisted transaction fields may appear"
    assert_equal hash, transaction.fetch("payment_hash")
    assert_equal 1010, transaction.fetch("settled_at")
    # The whitelist exists to expose the settled amount; the old key names
    # (`amount`, `fees_paid`) never existed on a normalized transaction.
    assert_equal 5000, transaction.fetch("amount_msats")
    assert_equal 1000, details.fetch("observed_at")
    assert_equal "settled_at", details.fetch("paid_at_source")
    assert_empty details.keys - %w[transaction observed_at paid_at_source]
    refute JSON.generate(body).include?("2" * 64)
  end

  # Payer input is shape-validated before any host hook runs: a malformed
  # payment_hash must be rejected 400 without invoking authorize, rate_limit,
  # or resolve_checkout (mirrors JS requiredPaymentHash placement).
  def test_malformed_payment_hash_is_rejected_before_host_hooks
    calls = []
    handler = OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: lambda do |_context|
        calls << :authorize
        true
      end,
      resolve_checkout: lambda do |**_context|
        calls << :resolve
        { "amount" => { "sats" => 5 } }
      end,
      on_checkout_created: ->(**_payment) {},
      on_paid: ->(_payment) {},
      rate_limit: lambda do |_context|
        calls << :rate_limit
        true
      end
    )
    raw = JSON.generate("reference" => "ruby-shape", "payment_hash" => "not-a-hash")
    [
      handler.check_payment(raw_body: raw, request: JSON_REQUEST, request_id: "req-shape-check"),
      handler.get_swap(raw_body: raw, request: JSON_REQUEST, request_id: "req-shape-read"),
      handler.refund_swap(raw_body: raw, request: JSON_REQUEST, request_id: "req-shape-refund")
    ].each do |status, _headers, body|
      assert_equal 400, status
      assert_equal "INVALID_REQUEST", body.fetch("code")
      assert_equal "payment_hash must be 64 hexadecimal characters.", body.fetch("message")
    end
    assert_empty calls, "host hooks must not run for a malformed payment_hash"
  end

  # A cross-site HTML form cannot set application/json, so its body is refused
  # on the content-type header alone, before authorize runs — the
  # CSRF-equivalent on cookie-authenticated mounts (mirrors the JS handler).
  def test_forged_form_body_is_refused_before_authorize
    authorized = 0
    handler = OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: lambda do |_context|
        authorized += 1
        true
      end,
      resolve_checkout: ->(**_context) { { "amount" => { "sats" => 1 } } },
      on_checkout_created: ->(**_payment) {},
      on_paid: ->(_payment) {}
    )
    # Field names/values crafted so the urlencoded concatenation parses as JSON
    # if the raw body were read without checking the declared content type.
    forged = 'reference={"x":"1"&amount_msats=1&pad="}'
    [
      "application/x-www-form-urlencoded",
      "text/plain",
      "multipart/form-data; boundary=x",
      nil
    ].each do |content_type|
      request = content_type.nil? ? {} : { "CONTENT_TYPE" => content_type }
      status, _headers, body = handler.create_checkout(
        raw_body: forged, request: request, request_id: "req-forged"
      )
      assert_equal 415, status, "content-type: #{content_type || '(absent)'}"
      assert_equal "Request content type must be application/json.", body.fetch("message")
    end
    assert_equal 0, authorized, "authorize must not run for a non-JSON content type"

    # A real checkout client sends the contract type (charset tolerated).
    status, = handler.create_checkout(
      raw_body: JSON.generate("reference" => "ruby-json"),
      request: { "CONTENT_TYPE" => "application/json; charset=utf-8" },
      request_id: "req-json"
    )
    assert_equal 201, status
    assert_equal 1, authorized
  end

  def build_rack_app
    OpenReceive::Server::RackApp.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: ->(**_context) { { "amount" => { "sats" => 1 } } },
      on_checkout_created: ->(**_payment) {},
      on_paid: ->(_payment) {}
    )
  end

  def rack_call(app, method, path)
    status, headers, body = app.call(
      "REQUEST_METHOD" => method,
      "PATH_INFO" => path,
      "QUERY_STRING" => "",
      "rack.input" => StringIO.new("")
    )
    [status, headers, JSON.parse(body.join)]
  end

  # rack.input double that records every read so tests can prove the body is
  # never slurped past the cap.
  class RecordingInput
    attr_reader :read_lengths

    def initialize(bytes)
      @io = StringIO.new(bytes)
      @read_lengths = []
    end

    def read(length = nil)
      @read_lengths << length
      @io.read(length)
    end

    def rewind
      @io.rewind
    end
  end

  MAX_BODY_BYTES = OpenReceive::Server::RequestHandler::MAX_BODY_BYTES

  # An over-declared Content-Length is rejected before a single byte is read
  # (mirrors the JS readJsonBody declared-length check).
  def test_rack_over_declared_content_length_is_rejected_before_reading
    input = RecordingInput.new(JSON.generate("reference" => "ruby-cap"))
    status, _headers, body = build_rack_app.call(
      "REQUEST_METHOD" => "POST",
      "PATH_INFO" => "/openreceive/checkouts",
      "QUERY_STRING" => "",
      "CONTENT_TYPE" => "application/json",
      "CONTENT_LENGTH" => (MAX_BODY_BYTES + 1).to_s,
      "rack.input" => input
    )
    parsed = JSON.parse(body.join)
    assert_equal 413, status
    assert_equal "INVALID_REQUEST", parsed.fetch("code")
    assert_equal "Request body is too large.", parsed.fetch("message")
    assert_empty input.read_lengths, "the body must not be read when the declared length is over the cap"
  end

  # A body with no declared length (chunked) is read at most one byte past the
  # cap, never slurped whole (mirrors the JS running-cap stream read).
  def test_rack_undeclared_oversized_body_is_read_at_most_one_byte_past_the_cap
    input = RecordingInput.new("x" * (MAX_BODY_BYTES * 3))
    status, _headers, body = build_rack_app.call(
      "REQUEST_METHOD" => "POST",
      "PATH_INFO" => "/openreceive/checkouts",
      "QUERY_STRING" => "",
      "CONTENT_TYPE" => "application/json",
      "rack.input" => input
    )
    parsed = JSON.parse(body.join)
    assert_equal 413, status
    assert_equal "INVALID_REQUEST", parsed.fetch("code")
    assert_equal "Request body is too large.", parsed.fetch("message")
    assert_equal [MAX_BODY_BYTES + 1], input.read_lengths, "reads must be capped, never unbounded"
  end

  # An oversized body to an unmatched path stays a 404 (route match precedes
  # the body read, mirroring the JS dispatch order).
  def test_rack_unknown_path_stays_404_even_with_an_oversized_body
    input = RecordingInput.new("x" * (MAX_BODY_BYTES * 2))
    status, _headers, body = build_rack_app.call(
      "REQUEST_METHOD" => "POST",
      "PATH_INFO" => "/openreceive/unknown",
      "QUERY_STRING" => "",
      "rack.input" => input
    )
    assert_equal 404, status
    assert_equal "NOT_FOUND", JSON.parse(body.join).fetch("code")
    assert_empty input.read_lengths
  end

  # A known path with the wrong method is 405 INVALID_REQUEST (no Allow
  # header), never 404 — mirrors the JS router.
  def test_known_path_with_wrong_method_is_405
    app = build_rack_app
    [["GET", "/openreceive/checkouts"], ["POST", "/openreceive/rates"],
     ["DELETE", "/openreceive/swaps/status"]].each do |method, path|
      status, headers, body = rack_call(app, method, path)
      assert_equal 405, status, "#{method} #{path}"
      assert_equal "INVALID_REQUEST", body.fetch("code")
      assert_equal "This OpenReceive route does not support that HTTP method.", body.fetch("message")
      refute headers.keys.any? { |key| key.downcase == "allow" }, "JS sets no Allow header"
    end

    status, _headers, body = rack_call(app, "GET", "/openreceive/unknown")
    assert_equal 404, status
    assert_equal "NOT_FOUND", body.fetch("code")
  end

  # Infrastructure failing to persist the attempt is a retryable 503 INTERNAL
  # (mirrors JS); meaningful repository refusals keep their own status/code.
  def test_hook_refusal_withholds_the_invoice_with_a_conflict
    handler = OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: ->(**_context) { { "amount" => { "sats" => 5 } } },
      on_checkout_created: ->(**_payment) { raise "database unavailable" },
      on_paid: ->(_payment) {}
    )
    status, _headers, body = handler.create_checkout(
      raw_body: JSON.generate("reference" => "ruby-persist"),
      request: JSON_REQUEST, request_id: "req-persist"
    )
    assert_equal 409, status
    assert_equal "CONFLICT", body.fetch("code")
    refute body.key?("retryable")
    refute body.key?("checkout"), "the invoice is withheld"
    assert_match(/did not accept this payment attempt/, body.fetch("message"))

    conflicting = OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: ->(**_context) { { "amount" => { "sats" => 5 } } },
      on_checkout_created: lambda do |**_payment|
        raise OpenReceive::Server::ConflictError,
              "An unpaid checkout for this payment method is already in progress for this reference."
      end,
      on_paid: ->(_payment) {}
    )
    status, _headers, body = conflicting.create_checkout(
      raw_body: JSON.generate("reference" => "ruby-conflict"),
      request: JSON_REQUEST, request_id: "req-conflict"
    )
    assert_equal 409, status
    assert_equal "CONFLICT", body.fetch("code")
    assert_match(/already in progress for this reference/, body.fetch("message"))
  end

  # A host order resolved without an amount is a host-integration bug: 500
  # INTERNAL with the JS handler's exact message (not a payer-facing 404).
  def test_missing_host_amount_is_a_500_internal
    handler = OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: ->(**_context) { {} },
      on_checkout_created: ->(**_payment) {},
      on_paid: ->(_payment) {}
    )
    %i[prepare_checkout create_checkout].each do |action|
      status, _headers, body = handler.public_send(
        action,
        raw_body: JSON.generate("reference" => "ruby-no-amount"),
        request: JSON_REQUEST, request_id: "req-no-amount"
      )
      assert_equal 500, status, action.to_s
      assert_equal "INTERNAL", body.fetch("code")
      assert_equal "The host resolved this order without an amount.", body.fetch("message")
    end
  end

  # Unexpected exceptions still redact to the generic 500 message.
  def test_unexpected_errors_stay_redacted
    handler = OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: ->(**_context) { raise "secret internal detail" },
      on_checkout_created: ->(**_payment) {},
      on_paid: ->(_payment) {}
    )
    status = nil
    body = nil
    capture_io do
      status, _headers, body = handler.create_checkout(
        raw_body: JSON.generate("reference" => "ruby-redacted"),
        request: JSON_REQUEST, request_id: "req-redacted"
      )
    end
    assert_equal 500, status
    assert_equal "Internal server error.", body.fetch("message")
  end

  def build_raising_handler(error)
    OpenReceive::Server::RequestHandler.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: ->(**_context) { raise error },
      on_checkout_created: ->(**_payment) {},
      on_paid: ->(_payment) {}
    )
  end

  def create_checkout_response(handler, request_id: "req-leak")
    handler.create_checkout(
      raw_body: JSON.generate("reference" => "ruby-leak"),
      request: JSON_REQUEST, request_id: request_id
    )
  end

  # Redaction keys on the canonical code enum, not on responding to #code: a
  # leaked library exception carrying its own code/status must never put its
  # internal message or non-contract code on the wire (mirrors the JS
  # errorResponse fallthrough).
  def test_leaked_errors_with_a_non_contract_code_are_redacted
    leaky = Class.new(StandardError) do
      def status = 404
      def code = "SOME_GEM_CODE"
    end
    [
      OpenReceive::NwcUriParseError.new(
        "invalid_uri", "unsupported scheme", "nostr+walletconnect://abc?secret=deadbeef"
      ),
      leaky.new("internal path /var/lib/secrets")
    ].each do |error|
      status = nil
      body = nil
      capture_io do
        status, _headers, body = create_checkout_response(build_raising_handler(error))
      end
      assert_equal 500, status, error.class.name
      assert_equal "INTERNAL", body.fetch("code")
      assert_equal "Internal server error.", body.fetch("message")
      wire = JSON.generate(body)
      refute_includes wire, "invalid_uri"
      refute_includes wire, "SOME_GEM_CODE"
      refute_includes wire, error.message
    end
  end

  # Errors carrying a code from the canonical contract enum keep their
  # status/code/message; a canonical code without a status maps like the JS
  # wallet shape (retryable 503, refusal 502), and like every failed wallet
  # call it tells the payer the fixed sentence for the code.
  def test_contract_coded_errors_keep_their_canonical_code
    status, _headers, body = create_checkout_response(
      build_raising_handler(OpenReceive::WalletUnavailableError.new)
    )
    assert_equal 503, status
    assert_equal "WALLET_UNAVAILABLE", body.fetch("code")
    assert_equal "NWC wallet service is unavailable.", body.fetch("message")

    status_only_code = Class.new(StandardError) do
      def code = "TIMEOUT"
    end
    response = nil
    _out, logged = capture_io do
      response = create_checkout_response(
        build_raising_handler(status_only_code.new("wss://relay.example/v1 timed out after 12s")),
        request_id: "req-timeout"
      )
    end
    status, _headers, body = response
    assert_equal 503, status
    assert_equal "TIMEOUT", body.fetch("code")
    assert_equal true, body.fetch("retryable")
    assert_equal "NWC wallet service request timed out.", body.fetch("message")
    assert_match(
      /http\.wallet\.failed: a wallet call failed \(TIMEOUT, request req-timeout\): .*relay\.example\/v1 timed out/, logged
    )
  end

  # A wallet call that fails says so in the wallet's or the relay's own words,
  # and those can name the relay or quote the wallet node: the payer reads the
  # fixed sentence for the code (the same ones as Node and Go), and the words go
  # to the log, redacted, with the request id.
  def test_a_failed_wallet_call_tells_the_payer_a_fixed_sentence_and_logs_the_wallets_words
    assert_equal OpenReceive::Nwc::ERROR_CODES.sort, OpenReceive::Nwc::ERROR_MESSAGES.keys.sort
    not_sent = Class.new(StandardError) { def self.name = "NwcRuby::NotSentError" }
    wallet_refusal = Class.new(StandardError) do
      def self.name = "NwcRuby::WalletServiceError"
      def code = "INTERNAL"
    end
    cases = [
      [not_sent.new("not sent: relay relay.example failed before the request was written (timed out)"),
       503, "WALLET_UNAVAILABLE", "NWC wallet service is unavailable."],
      [RuntimeError.new("Failed to connect to wss://relay.example/v1?token=relay-credential"),
       502, "OTHER", "NWC wallet service returned an unknown error."],
      [wallet_refusal.new("lnd: rpc error: code = Unknown desc = node 02abc at 10.0.0.7:9735 unreachable"),
       503, "INTERNAL", "NWC wallet service returned an internal error."]
    ]
    cases.each_with_index do |(failure, expected_status, code, sentence), index|
      wallet = Wallet.new
      wallet.define_singleton_method(:make_invoice) { |_request| raise failure }
      handler = OpenReceive::Server::RequestHandler.new(
        service: OpenReceive::Server::Service.new(nwc_client: wallet, price_provider: false, clock: -> { 1000 }),
        authorize: ->(_context) { true },
        resolve_checkout: ->(**_context) { { "amount" => { "sats" => 1 } } },
        on_checkout_created: ->(**_payment) { flunk "nothing was minted" },
        on_paid: ->(_payment) {}
      )
      response = nil
      _out, logged = capture_io { response = create_checkout_response(handler, request_id: "req-wallet-#{index}") }
      status, _headers, body = response

      assert_equal [expected_status, code, sentence], [status, body.fetch("code"), body.fetch("message")]
      wire = JSON.generate(body)
      %w[relay.example 10.0.0.7 lnd relay-credential].each { |word| refute_includes wire, word }
      assert_equal %w[code message request_id retryable], body.keys.sort
      assert_match(/http\.wallet\.failed: a wallet call failed \(#{code}, request req-wallet-#{index}\): /, logged)
      assert_includes logged, failure.message.sub("relay-credential", "[REDACTED]")
      refute_includes logged, "relay-credential"
    end
  end

  # Redacting an unexpected exception must not also swallow it: without a
  # Rails error reporter the engine emits a sanitized log line — class and
  # request id, never the message (which could quote bodies, NWC URIs, or
  # invoices).
  def test_unexpected_errors_are_logged_without_request_details
    handler = build_raising_handler(
      RuntimeError.new("boom nostr+walletconnect://leak?secret=deadbeef")
    )
    err = without_rails_constant do
      _out, captured = capture_io do
        status, _headers, _body = create_checkout_response(handler, request_id: "req-telemetry")
        assert_equal 500, status
      end
      captured
    end
    assert_includes err, "RuntimeError"
    assert_includes err, "req-telemetry"
    refute_includes err, "boom"
    refute_includes err, "secret=deadbeef"
  end

  def test_unexpected_errors_report_through_the_rails_error_reporter
    reports = []
    reporter = Object.new
    reporter.define_singleton_method(:report) { |error, **context| reports << [error, context] }
    fake_rails = Module.new
    fake_rails.define_singleton_method(:error) { reporter }
    error = RuntimeError.new("boom LSC:invalid-fixture?secret=test-private")
    status = nil
    body = nil
    logged = nil
    without_rails_constant do
      Object.const_set(:Rails, fake_rails)
      _out, logged = capture_io do
        status, _headers, body = create_checkout_response(build_raising_handler(error), request_id: "req-both")
      end
    ensure
      Object.send(:remove_const, :Rails) if Object.const_defined?(:Rails)
    end
    assert_equal 500, status
    assert_equal "Internal server error.", body.fetch("message")
    assert_equal 1, reports.length
    # A default Rails app subscribes nothing to Rails.error: the log line is
    # written as well, class and request id only.
    assert_includes logged, "[openreceive] unexpected RuntimeError (request_id=req-both)"
    refute_includes logged, "test-private"
    refute_same error, reports.first.first
    refute_includes reports.first.first.message, "test-private"
    assert_includes error.message, "test-private"
    assert_nil reports.first.first.cause
    assert_nil reports.first.first.backtrace
    assert_equal "openreceive", reports.first.last.fetch(:source)
    assert_equal true, reports.first.last.fetch(:handled)
  end

  # Railties' minitest plugin defines a partial Rails constant in this
  # process; hide it so the fallback / reporter branches are deterministic.
  def without_rails_constant
    had_rails = Object.const_defined?(:Rails)
    previous = had_rails ? Object.send(:remove_const, :Rails) : nil
    yield
  ensure
    Object.const_set(:Rails, previous) if had_rails
  end

  # Full-body golden comparison (schema_version 2). Placeholder strings in a
  # vector's expected body/headers assert "present and matching this pattern"
  # for values that legitimately differ per run; everything else — key set AND
  # values — must match exactly in both engines. Mirrored in
  # tests/http-boundaries.test.mjs; change both together.
  GOLDEN_PLACEHOLDERS = JSON.parse(File.read(File.join(SPEC_DIR, "test-vectors/http-golden/PLACEHOLDERS.json"))).transform_values do |rule|
    lambda do |value|
      if rule.fetch("type") == "integer"
        value.is_a?(Integer) && value >= rule.fetch("minimum")
      else
        value.is_a?(String) && (rule.key?("prefix") ? value.start_with?(rule.fetch("prefix")) : Regexp.new("\\A(?:#{rule.fetch('pattern')})\\z").match?(value))
      end
    end
  end.freeze

  def assert_golden_value(actual, expected, context)
    if expected.is_a?(String) && GOLDEN_PLACEHOLDERS.key?(expected)
      assert GOLDEN_PLACEHOLDERS.fetch(expected).call(actual),
             "#{context}: #{actual.inspect} does not satisfy #{expected}"
    elsif expected.is_a?(Array)
      assert_kind_of Array, actual, "#{context}: expected an array"
      assert_equal expected.length, actual.length, "#{context}: array length"
      expected.each_with_index do |item, index|
        assert_golden_value(actual[index], item, "#{context}[#{index}]")
      end
    elsif expected.is_a?(Hash)
      assert_kind_of Hash, actual, "#{context}: expected an object"
      assert_equal expected.keys.sort, actual.keys.sort, "#{context}: key set"
      expected.each { |key, item| assert_golden_value(actual[key], item, "#{context}.#{key}") }
    elsif expected.nil?
      assert_nil actual, "#{context}: value"
    else
      assert_equal expected, actual, "#{context}: value"
    end
  end

  def test_rack_handler_satisfies_http_golden_vectors
    build_app = lambda do |rate_limit|
      OpenReceive::Server::RackApp.new(
        service: @service,
        authorize: ->(_context) { true },
        resolve_checkout: ->(**_context) { { "amount" => { "sats" => 1 } } },
        on_checkout_created: ->(**_payment) {},
        on_paid: ->(_payment) {},
        rate_limit: rate_limit
      )
    end
    # Deterministic settled attempt behind the settled_check golden vector:
    # the wallet transaction deliberately carries the preimage and raw
    # invoice, and the vector's exact key-set assertion proves the engine
    # never leaks them into the payer-polled body. Mirrors the JS harness.
    settled_hash = "7f" * 32
    settled_row = {
      "type" => "incoming",
      "invoice" => "lnbcgoldensettled",
      "payment_hash" => settled_hash,
      "amount_msats" => 1000,
      "transaction_state" => "settled",
      "created_at" => 900,
      "expires_at" => 1500,
      "settled_at" => 950,
      "preimage" => "1" * 64
    }
    settled_wallet = Class.new do
      def initialize(row)
        @row = row
      end

      def make_invoice(_request)
        raise "the settled_check golden handler mints nothing"
      end

      def list_transactions(_request)
        { "transactions" => [@row] }
      end
    end.new(settled_row)
    settled_checkout = {
      "reference" => "order-golden-settled",
      "payment_hash" => settled_hash,
      "bolt11" => "lnbcgoldensettled",
      "amount_msats" => 1000,
      "created_at" => 900,
      "expires_at" => 1500,
      "fiat_quote" => nil
    }
    settled_app = OpenReceive::Server::RackApp.new(
      service: OpenReceive::Server::Service.new(nwc_client: settled_wallet, clock: -> { 1000 }),
      authorize: ->(_context) { true },
      resolve_checkout: lambda do |**_context|
        { "amount" => { "sats" => 1 }, "payment_hash" => settled_hash, "checkout" => settled_checkout }
      end,
      on_checkout_created: ->(**_payment) {},
      on_paid: ->(_payment) {}
    )
    # A repository refusing a second live attempt on the same rail. Both
    # engines answer with ONE agreed string; the vector is what keeps them
    # from drifting apart per-engine again.
    live_conflict_app = OpenReceive::Server::RackApp.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: ->(**_context) { { "amount" => { "sats" => 1 } } },
      on_checkout_created: lambda do |**_payment|
        raise OpenReceive::Server::ConflictError,
              "An unpaid checkout for this payment method is already in progress for this reference."
      end,
      on_paid: ->(_payment) {}
    )
    # The host returning a display string beside the price. `description` rides
    # the prepare and create responses and defaults the invoice memo; it is
    # never read from a request body, because the payer does not write the copy
    # next to the amount.
    described_app = OpenReceive::Server::RackApp.new(
      service: @service,
      authorize: ->(_context) { true },
      resolve_checkout: lambda do |**_context|
        { "amount" => { "sats" => 1 }, "description" => "2 kg Ataulfo mangoes" }
      end,
      on_checkout_created: ->(**_payment) {},
      on_paid: ->(_payment) {}
    )
    # Behind the swap_* vectors: a refused /create (the engine's own API error
    # of kind "api"), or a create the service-attached guard refuses on
    # FixedFloat after four creates in this window (4 x 50 = the 200 soft cap).
    failing_provider = Class.new do
      attr_reader :budget

      def initialize(failure)
        @failure = failure
      end

      def name = "fixedfloat"
      def limits = OpenReceive::Server::Swap::FIXEDFLOAT_SWAP_PROVIDER_LIMITS
      def supported_pay_in_assets = ["USDT_TRON"]
      def invoice_expiry_seconds(pay_in_asset: nil) = 600 # the stub Wallet mints 600 s invoices

      def attach_weight_budget(budget)
        @budget = budget
      end

      def create_swap(pay_in_asset:, bolt11:, invoice_amount_msats:)
        if @failure == "refused"
          raise OpenReceive::Server::Swap::FixedFloatApiError.new(
            path: "create", kind: "api", message: "Order could not be created",
            fixedfloat_code: 1, fixedfloat_message: "Order could not be created"
          )
        end
        @budget.reserve("create")
        raise "the spent weight budget must refuse this create"
      end
    end
    swap_failure_app = lambda do |failure|
      provider = failing_provider.new(failure)
      service = OpenReceive::Server::Service.new(
        nwc_client: Wallet.new, price_provider: false, swap_providers: [provider], clock: -> { 1000 }
      )
      4.times { provider.budget.reserve("create") } if failure == "weight_budget"
      OpenReceive::Server::RackApp.new(
        service: service, authorize: ->(_context) { true },
        resolve_checkout: ->(**_context) { { "amount" => { "sats" => 1 } } },
        on_checkout_created: ->(**_payment) {}, on_paid: ->(_payment) {}
      )
    end
    apps = {
      "swap_provider_refused" => swap_failure_app.call("refused"),
      "swap_weight_budget_exhausted" => swap_failure_app.call("weight_budget"),
      "hook_refused" => OpenReceive::Server::RackApp.new(
        service: @service, authorize: ->(_context) { true },
        resolve_checkout: ->(**_context) { { "amount" => { "sats" => 1 } } },
        on_checkout_created: ->(**_payment) { raise "host declined" }, on_paid: ->(_payment) {}
      ),
      "default" => build_app.call(nil),
      "rate_limited" => build_app.call(->(_context) { false }),
      # A hook that refuses with its own message, as the rate-limiting guide shows.
      "rate_limit_hook_message" => build_app.call(lambda do |context|
        return true unless context[:action] == "checkout.create"

        raise OpenReceive::Server::RateLimitedError,
              "You have several unpaid coin payments open. Pay one of them, or pay with Lightning."
      end),
      "settled_check" => settled_app,
      "live_attempt_conflict" => live_conflict_app,
      "described" => described_app
    }
    golden_paths = Dir[File.join(SPEC_DIR, "test-vectors/http-golden/*.json")].reject { |file| File.basename(file) == "PLACEHOLDERS.json" }.sort
    refute_empty golden_paths
    golden_paths.each do |path|
      vector = JSON.parse(File.read(path))
      # Repository vectors run through real Rails controller dispatch and models.
      next if vector.fetch("handler", "").start_with?("repository_")

      assert_equal 2, vector["schema_version"], "#{path}: schema_version"
      request = vector.fetch("request")
      app = apps.fetch(vector["handler"] || "default")
      # `path` is the wire path, so a vector may carry a query string.
      path, _, query_string = request.fetch("path").partition("?")
      status, headers, body = app.call(
        "REQUEST_METHOD" => request.fetch("method"),
        "PATH_INFO" => path,
        "QUERY_STRING" => query_string,
        # The content-type gate is the CSRF-equivalent on body-bearing routes;
        # vectors default to the contract type and opt out to test the refusal.
        "CONTENT_TYPE" => request.fetch("content_type", "application/json"),
        # `body_bytes` synthesizes an oversized raw body so the vector does not
        # have to inline 64KB of JSON.
        "rack.input" => StringIO.new(golden_request_body(request)),
        **golden_request_headers(request)
      )
      name = vector.fetch("name")
      assert_equal vector.dig("expected", "status"), status, name
      vector.dig("expected", "headers")&.each do |header, value|
        actual = headers.find { |key, _| key.downcase == header.downcase }&.last
        assert_golden_value(actual, value, "#{name}: header #{header}")
      end
      # The whole wire body, not a code sample: an extra or missing field in
      # either engine fails the run.
      assert_golden_value(JSON.parse(body.join), vector.fetch("expected").fetch("body"), "#{name}: body")
    end
  end

  # Extra request headers a vector declares, as Rack env keys.
  def golden_request_headers(request)
    request.fetch("headers", {}).to_h do |name, value|
      ["HTTP_#{name.upcase.tr('-', '_')}", value]
    end
  end

  def golden_request_body(request)
    return "x" * Integer(request.fetch("body_bytes")) if request.key?("body_bytes")
    request.key?("body") ? JSON.generate(request["body"]) : ""
  end
end

# Mirrors the JS clientIpBucket cases in
# tests/rate-limit.test.mjs; the same input must produce the same bucket
# string in both engines. Change both together.
class ClientIpBucketTest < Minitest::Test
  def bucket(ip)
    OpenReceive::Server::ClientIp.bucket(ip)
  end

  def test_bucket_collapses_v4_mapped_and_buckets_ipv6_by_64
    assert_equal "203.0.113.9", bucket("203.0.113.9")
    assert_equal "203.0.113.9", bucket("::ffff:203.0.113.9")
    assert_equal "2001:db8:1:2::/64", bucket("2001:db8:1:2:aaaa:bbbb:cccc:dddd")
    # Rotating privacy addresses inside one /64 share a single budget.
    assert_equal bucket("2001:db8:1:2:aaaa:bbbb:cccc:dddd"),
                 bucket("2001:db8:1:2:1111:2222:3333:4444")
    assert_equal "2001:db8:0:0::/64", bucket("2001:db8::1")
    # Idempotent: bucketing a bucket changes nothing.
    assert_equal "2001:db8:1:2::/64", bucket("2001:db8:1:2::/64")
    # Unparsable input passes through so the limit still gets a consistent key.
    assert_equal "not-an-ip:zz", bucket("not-an-ip:zz")
  end

  # Twin of "an IPv4-mapped address is the IPv4 address in every spelling" in
  # tests/rate-limit.test.mjs. Read as IPv6, such an address bucketed to the
  # all-zero /64, which is never counted, so the client had no limit at all.
  def test_an_ipv4_mapped_address_is_the_ipv4_address_in_every_spelling
    payer = ->(value) { OpenReceive::Server::ClientIp.payer_address?(value) }
    [
      "::ffff:203.0.113.9",
      "::FFFF:203.0.113.9",
      "::ffff:cb00:7109",
      "0:0:0:0:0:ffff:203.0.113.9",
      "0:0:0:0:0:ffff:cb00:7109",
      "0000:0000:0000:0000:0000:ffff:cb00:7109"
    ].each do |mapped|
      assert_equal "203.0.113.9", bucket(mapped), mapped
      assert payer.call(mapped), mapped
    end
    # The proxy's own address stays the proxy's own address.
    ["::ffff:7f00:1", "0:0:0:0:0:ffff:10.0.0.7", "::ffff:c0a8:101"].each do |mapped|
      refute payer.call(mapped), mapped
      refute payer.call(bucket(mapped)), mapped
    end
    assert_equal "127.0.0.1", bucket("::ffff:7f00:1")
    # Not mapped: an ordinary IPv6 address that only happens to hold ffff.
    assert_equal "2001:db8:0:0::/64", bucket("2001:db8::ffff:cb00:7109")
  end

  def test_attributed_fails_open_without_an_ip
    assert_nil OpenReceive::Server::ClientIp.attributed(nil)
    assert_nil OpenReceive::Server::ClientIp.attributed("")
    assert_nil OpenReceive::Server::ClientIp.attributed("   ")
    assert_equal "2001:db8:1:2::/64",
                 OpenReceive::Server::ClientIp.attributed("2001:DB8:1:2:AAAA:BBBB:CCCC:DDDD")
  end

  # Twin of "rate-limit-address: the per-IP limit never counts a proxy's or
  # the host's own address" in tests/crosslang.test.mjs.
  def test_rate_limit_address_vector_says_which_values_are_one_payer
    family = JSON.parse(
      File.read(File.expand_path("../../../../spec/test-vectors/rate-limit-address.json", __dir__))
    )
    cases = family.fetch("cases")
    assert_operator cases.length, :>, 30
    cases.each do |item|
      address = item.fetch("address")
      expected = item.dig("expected", "payer")
      assert_equal expected, OpenReceive::Server::ClientIp.payer_address?(address), item.fetch("name")
      # The limiter classifies the bucket it counts, so the two must agree.
      assert_equal expected, OpenReceive::Server::ClientIp.payer_address?(bucket(address)),
                   "#{item.fetch('name')} (bucketed)"
    end
  end

  def test_payer_address_reads_every_form_the_limiter_can_hold
    payer = ->(value) { OpenReceive::Server::ClientIp.payer_address?(value) }
    # What ClientIp.attributed stores for a loopback or private client.
    ["127.0.0.1", "::ffff:10.0.0.7", "172.18.0.3", "::1", "fd12:3456::9"].each do |proxy|
      refute payer.call(OpenReceive::Server::ClientIp.attributed(proxy)), proxy
    end
    assert payer.call(OpenReceive::Server::ClientIp.attributed("2001:DB8:1:2:AAAA:BBBB:CCCC:DDDD"))
    # The edges of each range.
    refute payer.call("100.64.0.0")
    assert payer.call("100.63.255.255")
    refute payer.call("fdff:ffff:ffff:ffff::/64")
    assert payer.call("fec0::1")
    # Not an IP at all: a host-supplied identifier is counted as given.
    assert payer.call("not-an-ip:zz")
  end
end

class StorageFreeServerTest
  def test_refund_requires_a_saved_supported_asset_before_provider_calls
    provider = SwapProvider.new
    provider.define_singleton_method(:get_status) { |_order| raise "provider must not be called" }
    provider.define_singleton_method(:request_refund) { |_order, _address| raise "provider must not be called" }
    service = OpenReceive::Server::Service.new(nwc_client: @wallet, swap_providers: [provider], clock: -> { 1000 })
    [nil, "UNKNOWN_NETWORK"].each do |asset|
      error = assert_raises(OpenReceive::Server::InternalHostError) do
        service.refund_swap(reference: "refund", payment_hash: "1" * 64,
          swap_data: { "version" => 1, "provider_order" => { "provider" => provider.name, "provider_order_id" => "fixture", "pay_in_asset" => asset } },
          refund_address: "fixture-nonempty-address")
      end
      assert_match(/asset\/network/, error.message)
    end
  end

  def test_public_canonical_error_projection_redacts_without_mutating_error
    error = OpenReceive::Server::WalletFailureError.new(
      "code" => "WALLET_UNAVAILABLE", "message" => "via NOSTR+WALLETCONNECT:invalid-fixture?secret=test-private", "retryable" => true,
      "details" => { "nested" => [{ "provider_token" => "test-private" }] }
    )
    handler = build_raising_handler(error)
    response = nil
    _out, logged = capture_io { response = handler.error_response(error, "req-fixture") }
    status, _headers, body = response
    assert_equal 503, status
    assert_equal "WALLET_UNAVAILABLE", body.fetch("code")
    assert_equal true, body.fetch("retryable")
    assert_equal "NWC wallet service is unavailable.", body.fetch("message")
    refute_includes JSON.generate(body), "test-private"
    assert_includes logged, "via [REDACTED_NWC]"
    refute_includes logged, "test-private"
    assert_includes error.message, "test-private"
  end
end
