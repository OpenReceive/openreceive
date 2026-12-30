# frozen_string_literal: true

require "minitest/autorun"
require "openreceive"

class OpenReceiveCoreTest < Minitest::Test
  def test_exact_fiat_math_and_settlement_authority
    assert_equal 20_000_000, OpenReceive.quote_fiat_to_msats(
      fiat_value: "10.00",
      btc_fiat_price: "50000.00"
    )
    refute OpenReceive.settled?("preimage" => "f" * 64, "transaction_state" => "pending")
    assert OpenReceive.settled?("transaction_state" => "settled")
  end

  def test_redaction_matches_percent_encoded_secret_keys
    # JS percent-decodes query keys before matching, so %73ecret must redact
    # exactly like a literal secret key.
    uri = "nostr+walletconnect://#{"a" * 64}?relay=wss%3A%2F%2Frelay.example.com&%73ecret=#{"b" * 64}"
    redacted = OpenReceive.redact_nwc_uri(uri)
    refute_includes redacted, "b" * 64
    assert_includes redacted, "%73ecret=[REDACTED]"
    assert_includes redacted, "relay=wss%3A%2F%2Frelay.example.com"
  end

  def test_parse_nwc_uri_accepts_the_opaque_form_without_slashes
    # Wallets also emit `nostr+walletconnect:<pubkey>?...` (no `//`); JS's
    # WHATWG URL parses it, so the Ruby engine must too. The shared
    # nwc-uri-parse vector pins the same form across both engines; this local
    # test keeps the Ruby-side failure message readable.
    wallet = "a" * 64
    secret = "b" * 64
    uri = "nostr+walletconnect:#{wallet}?relay=wss%3A%2F%2Frelay.example.com&secret=#{secret}&lud16=pay%40example.com"
    parsed = OpenReceive.parse_nwc_uri(uri)
    assert_equal wallet, parsed.fetch(:wallet_pubkey)
    assert_equal ["wss://relay.example.com"], parsed.fetch(:relays)
    assert_equal secret, parsed.fetch(:client_secret)
    assert_equal "pay@example.com", parsed.fetch(:lud16)
    refute_includes parsed.fetch(:redacted), secret

    error = assert_raises(OpenReceive::NwcUriParseError) do
      OpenReceive.parse_nwc_uri("nostr+walletconnect:#{wallet}")
    end
    assert_equal "missing_relay", error.code
    invalid = assert_raises(OpenReceive::NwcUriParseError) do
      OpenReceive.parse_nwc_uri("nostr+walletconnect:not-hex?relay=wss%3A%2F%2Fr.example&secret=#{secret}")
    end
    assert_equal "invalid_wallet_pubkey", invalid.code
  end

  def test_parse_nwc_uri_reads_a_wallet_pubkey_written_in_capitals_in_lower_case
    # Events carry a pubkey in lower case, so a code written in capitals must
    # hand every later comparison the lower-case key. The shared nwc-uri-parse
    # vector pins it; this keeps the Ruby-side failure readable, and covers
    # the form without slashes too.
    secret = "b" * 64
    query = "relay=wss%3A%2F%2Frelay.example.com&secret=#{secret}"
    ["nostr+walletconnect://#{"A" * 64}?#{query}", "nostr+walletconnect:#{"AbCd" * 16}?#{query}"].each do |uri|
      parsed = OpenReceive.parse_nwc_uri(uri)
      assert_match(/\A[0-9a-f]{64}\z/, parsed.fetch(:wallet_pubkey))
      assert_includes parsed.fetch(:redacted), parsed.fetch(:wallet_pubkey)
      refute_includes parsed.fetch(:redacted), secret
    end
  end

  def test_parse_nwc_uri_rejects_nil_and_empty_as_invalid_uri
    # Parity with JS parseNwcUri: nil/empty input is the invalid_uri parse
    # error, never a bare TypeError.
    [nil, "", "   "].each do |uri|
      error = assert_raises(OpenReceive::NwcUriParseError) { OpenReceive.parse_nwc_uri(uri) }
      assert_equal "invalid_uri", error.code
    end
  end

  def test_nwc_list_limit_maps_through_and_rejects_non_positive
    assert_equal 20, OpenReceive.list_transactions_nip47_request("limit" => 20)["limit"]
    # The mapper passes caller limits through (matches JS and the
    # nwc-request-response vectors); only non-positive limits are invalid.
    assert_equal 25, OpenReceive.list_transactions_nip47_request("limit" => 25)["limit"]
    assert_raises(ArgumentError) { OpenReceive.list_transactions_nip47_request("limit" => 0) }
  end

  def test_settlement_lowercases_raw_wallet_states
    # Parity with JS isTransactionState: raw states compare case-insensitively.
    assert OpenReceive.settled?("state" => "SETTLED")
    refute OpenReceive.settled?("state" => "PENDING")
    assert_equal "expired", OpenReceive::Settlement.status("transaction_state" => "Expired")
    assert_equal "failed", OpenReceive::Settlement.status("state" => "FAILED")
  end

  def test_normalize_transaction_ports_boolean_settlement_and_fees
    normalized = OpenReceive::Nwc.normalize_transaction(
      "type" => "incoming", "paymentHash" => "A" * 64, "amount" => 1000,
      "settled" => true, "feesPaid" => "21"
    )
    assert_equal "settled", normalized["transaction_state"]
    assert_equal 21, normalized["fees_paid_msats"]
    assert_equal "a" * 64, normalized["payment_hash"]
    assert OpenReceive.settled?(normalized)

    paid = OpenReceive::Nwc.normalize_transaction(
      "payment_hash" => "b" * 64, "state" => "confirmed", "paid" => true, "fees_paid" => 0
    )
    # An unrecognized raw state degrades to the boolean fallback, like JS.
    assert_equal "settled", paid["transaction_state"]
    assert_equal 0, paid["fees_paid_msats"]

    refute OpenReceive::Nwc.normalize_transaction("payment_hash" => "c" * 64).key?("fees_paid_msats")
    refute OpenReceive::Nwc.normalize_transaction("payment_hash" => "c" * 64, "settled" => false)
      .key?("transaction_state")
  end

  # A wallet client hands the walk rows it has already read (the bundled
  # nwc-ruby adapter does), and the walk reads them again. The second reading
  # must keep what the first found: the fee was dropped there, so no settlement
  # reached on_paid or payments/check with `fees_paid_msats`.
  def test_a_row_read_twice_keeps_its_fee
    once = OpenReceive::Nwc.normalize_transaction(
      "type" => "incoming", "payment_hash" => "d" * 64, "amount" => 1000, "state" => "settled",
      "settled_at" => 1_717_171_717, "fees_paid" => 21
    )
    assert_equal once, OpenReceive::Nwc.normalize_transaction(once)

    client = Object.new
    client.define_singleton_method(:list_transactions) do |_request|
      OpenReceive.normalize_list_transactions_response(
        "transactions" => [{
          "type" => "incoming", "payment_hash" => "d" * 64, "amount" => 1000, "state" => "settled",
          "settled_at" => 1_717_171_717, "fees_paid" => 21
        }]
      )
    end
    walked = OpenReceive.list_incoming_transactions(client: client, expected: ["d" * 64])
    assert_equal 21, walked.fetch(:rows).fetch("d" * 64)["fees_paid_msats"]
    # An amount with a fraction is refused on the second reading as on the first.
    assert_raises(ArgumentError) { OpenReceive::Nwc.normalize_transaction("amount_msats" => 1000, "fees_paid_msats" => 0.5) }
  end

  def test_a_wallet_time_with_a_fraction_is_its_whole_second_and_an_amount_with_one_is_refused
    # Shared vector "a timestamp with a fraction of a second is read as its
    # whole second": the row is read, and it settles.
    row = OpenReceive::Nwc.normalize_transaction(
      "type" => "incoming", "payment_hash" => "7a" * 32, "amount" => 150_000, "state" => "settled",
      "created_at" => 1_717_171_700.25, "expires_at" => 1_717_175_300.999, "settled_at" => 1_717_171_717.5
    )
    assert_equal [1_717_171_700, 1_717_175_300, 1_717_171_717], row.values_at("created_at", "expires_at", "settled_at")
    assert row.values_at("created_at", "expires_at", "settled_at").all?(Integer)
    assert OpenReceive.settled?(row)
    assert OpenReceive.settled?("settled_at" => 1_717_171_717.5)
    invoice = OpenReceive.normalize_make_invoice_response(
      "invoice" => "lnbc1", "payment_hash" => "a" * 64, "amount" => 150_000,
      "created_at" => 1_717_171_700.25, "expires_at" => 1_717_175_300.999
    )
    assert_equal [1_717_171_700, 1_717_175_300], invoice.values_at("created_at", "expires_at")

    # An amount is never rounded. JSON may write 150000 as 150000.0; that is
    # still the whole number.
    assert_equal 150_000, OpenReceive::Nwc.normalize_transaction("amount" => 150_000.0)["amount_msats"]
    assert_equal 150_000, OpenReceive::Nwc.normalize_transaction("amount_msats" => "150000")["amount_msats"]
    [150_000.5, Float::NAN, Float::INFINITY, "150000.5"].each do |amount|
      assert_raises(ArgumentError) { OpenReceive::Nwc.normalize_transaction("amount" => amount) }
      assert_raises(ArgumentError) do
        OpenReceive.normalize_make_invoice_response("invoice" => "lnbc1", "payment_hash" => "a" * 64, "amount" => amount)
      end
    end
    assert_raises(ArgumentError) { OpenReceive::Nwc.normalize_transaction("amount" => 1000, "fees_paid" => 0.5) }
    # In a wallet's history such a row is dropped and counted, with its hash,
    # so a scan that met it does not take the invoice for absent.
    page = OpenReceive.normalize_list_transactions_response(
      "transactions" => [
        { "payment_hash" => "b" * 64, "amount" => 150_000.5, "state" => "settled" },
        { "payment_hash" => "c" * 64, "amount" => 150_000, "state" => "settled" }
      ]
    )
    assert_equal ["c" * 64], page.fetch("transactions").map { |transaction| transaction["payment_hash"] }
    assert_equal 1, page.fetch("skipped_rows")
    assert_equal ["b" * 64], page.fetch("skipped_payment_hashes")
  end

  def test_unrecognized_list_transactions_shape_fails_the_scan
    # An empty-looking scan at/after expiry+grace closes pending attempts as
    # expired, so a non-empty reply in an unknown shape must raise rather than
    # read as an empty scan. A genuinely empty reply is an empty scan.
    assert_equal [], OpenReceive.normalize_list_transactions_response(nil).fetch("transactions")
    assert_equal [], OpenReceive.normalize_list_transactions_response({}).fetch("transactions")
    wrapped = OpenReceive.normalize_list_transactions_response("result" => { "transactions" => [] })
    assert_equal [], wrapped.fetch("transactions")
    assert_raises(ArgumentError) do
      OpenReceive.normalize_list_transactions_response("result" => { "rows" => [] })
    end
    assert_raises(ArgumentError) { OpenReceive.normalize_list_transactions_response("ok") }
  end

  def test_a_skipped_row_count_survives_normalizing_the_page_again
    # The adapter normalizes the wallet's page and the wallet walk normalizes it
    # again: the count must survive, or a full page with a dropped row reads as
    # the end of the wallet's history.
    once = OpenReceive.normalize_list_transactions_response(
      "transactions" => [
        { "payment_hash" => "not-hex" },
        { "payment_hash" => "a" * 64, "amount" => 1000, "state" => "settled" }
      ]
    )
    assert_equal 1, once.fetch("skipped_rows")
    assert_equal 1, OpenReceive.normalize_list_transactions_response(once).fetch("skipped_rows")
  end

  def test_a_skipped_row_keeps_its_readable_hash_for_the_absence_rule
    page = OpenReceive.normalize_list_transactions_response(
      "transactions" => [
        { "payment_hash" => "B" * 64, "amount" => "garbage" },
        { "payment_hash" => "a" * 64, "amount" => 1000, "state" => "settled" }
      ]
    )
    assert_equal ["b" * 64], page.fetch("skipped_payment_hashes")
    again = OpenReceive.normalize_list_transactions_response(page)
    assert_equal ["b" * 64], again.fetch("skipped_payment_hashes")
    refute OpenReceive::Nwc.skipped_rows_hide_expected?(again, ["c" * 64])
    assert OpenReceive::Nwc.skipped_rows_hide_expected?(again, ["b" * 64])
    # A row with no readable hash could be any invoice.
    unreadable = OpenReceive.normalize_list_transactions_response(
      "transactions" => ["scalar", { "payment_hash" => "a" * 64, "amount" => 1000 }]
    )
    assert OpenReceive::Nwc.skipped_rows_hide_expected?(unreadable, ["c" * 64])
  end
end

class OpenReceivePaymentsWalkTest < Minitest::Test
  class PagingClient
    attr_reader :requests

    def initialize(pages)
      @pages = pages
      @requests = []
    end

    def list_transactions(request)
      @requests << request
      page = @requests.length > @pages.length ? [] : @pages.fetch(@requests.length - 1)
      { "transactions" => page }
    end
  end

  def row(payment_hash, state: "settled")
    { "type" => "incoming", "payment_hash" => payment_hash, "state" => state, "amount" => 1000 }
  end

  def full_page(start)
    Array.new(OpenReceive::TRANSACTION_PAGE_LIMIT) { |index| row(format("%064x", start + index)) }
  end

  def test_a_short_page_ends_the_walk_untruncated
    client = PagingClient.new([[row("a" * 64), { "type" => "outgoing", "payment_hash" => "b" * 64 }, { "invoice" => "no-hash" }]])
    scan = OpenReceive.list_incoming_transactions(
      client: client, expected: ["A" * 64], from: 100, until_time: 200
    )
    refute scan.fetch(:truncated)
    assert_equal ["a" * 64], scan.fetch(:rows).keys
    assert_equal "settled", scan.fetch(:rows).fetch("a" * 64)["transaction_state"]
    assert_equal(
      [{ "type" => "incoming", "limit" => 20, "offset" => 0, "from" => 100, "until" => 200 }],
      client.requests
    )
  end

  def test_the_walk_stops_untruncated_once_every_expected_hash_is_seen
    target = format("%064x", 7)
    client = PagingClient.new([full_page(0), full_page(20)])
    scan = OpenReceive.list_incoming_transactions(client: client, expected: [target])
    refute scan.fetch(:truncated)
    assert_equal 1, client.requests.length
    assert scan.fetch(:rows).key?(target)
  end

  def test_hitting_the_page_cap_marks_the_scan_truncated
    client = PagingClient.new([full_page(0), full_page(20), full_page(40)])
    scan = OpenReceive.list_incoming_transactions(client: client, expected: ["f" * 64], max_pages: 2)
    assert scan.fetch(:truncated)
    assert_equal 2, client.requests.length
    assert_equal [0, 20], client.requests.map { |request| request["offset"] }
    refute scan.fetch(:rows).key?("f" * 64)
  end

  def test_a_wallet_that_ignores_offset_stops_early_and_stays_truncated
    client = PagingClient.new([full_page(0), full_page(0), full_page(0), full_page(0)])
    scan = OpenReceive.list_incoming_transactions(client: client, expected: ["f" * 64], max_pages: 10)
    assert scan.fetch(:truncated)
    assert_equal 2, client.requests.length
  end

  def test_unpaid_scans_ask_for_unpaid_rows_and_bad_inputs_raise
    client = PagingClient.new([[]])
    OpenReceive.list_incoming_transactions(client: client, expected: [], include_unpaid: true)
    assert_equal true, client.requests.fetch(0)["unpaid"]

    assert_raises(ArgumentError) do
      OpenReceive.list_incoming_transactions(client: client, expected: ["nope"])
    end
    assert_raises(ArgumentError) do
      OpenReceive.list_incoming_transactions(client: client, expected: [], max_pages: 0)
    end
    assert_raises(ArgumentError) do
      OpenReceive.list_incoming_transactions(client: client, expected: [], from: -1)
    end
  end
end
