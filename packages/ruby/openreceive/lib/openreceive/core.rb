# frozen_string_literal: true

require "bigdecimal"
require "json"
require "uri"

require_relative "version"
# Generated kernel vocabularies (spec/data/kernel-tables.json); required here as
# well as from openreceive.rb because tests and nwc_ruby.rb load core directly.
require_relative "generated/tables"

module OpenReceive
  NWC_CODE_HELP_URL = "https://openreceive.org/get_a_nwc_code_to_receive_payments"
  # Kernel constants shared with the JS engine and the BTCPay plugin, generated
  # from spec/data/kernel-tables.json into OpenReceive::Generated.
  NWC_METADATA_MAX_BYTES = Generated::NWC_METADATA_MAX_BYTES
  MIN_AMOUNT_MSATS = Generated::MIN_AMOUNT_MSATS
  MAX_AMOUNT_MSATS = Generated::MAX_AMOUNT_MSATS
  # The page size every wallet-history walk requests.
  TRANSACTION_PAGE_LIMIT = Generated::TRANSACTION_PAGE_LIMIT
  HEX_64_PATTERN = /\A[0-9a-fA-F]{64}\z/

  class NwcUriParseError < StandardError
    attr_reader :code, :redacted

    def initialize(code, message, uri = nil)
      super(message)
      @code = code
      @redacted = uri.nil? ? nil : Nwc.redact_uri(uri)
    end
  end

  class WalletUnavailableError < StandardError
    attr_reader :status, :code

    def initialize(message = "NWC wallet service is unavailable.")
      super(message)
      @status = 503
      @code = "WALLET_UNAVAILABLE"
    end
  end

  module Money
    module_function

    def quote_fiat_to_sats(fiat_value:, btc_fiat_price:)
      fiat = decimal(fiat_value, "fiat.value")
      price = decimal(btc_fiat_price, "btc_fiat_price")
      raise ArgumentError, "btc_fiat_price must be greater than zero" unless price.positive?

      ((fiat * 100_000_000) / price).ceil
    end

    def quote_fiat_to_msats(fiat_value:, btc_fiat_price:)
      # Bounded like every other amount path (and like the JS quote): a large
      # enough fiat value at a low enough price otherwise produces an
      # amount_msats past the wire contract's 2^53-1 ceiling.
      bounded_msats(quote_fiat_to_sats(fiat_value: fiat_value, btc_fiat_price: btc_fiat_price) * 1000)
    end

    def direct_to_msats(currency:, value:)
      amount = decimal(value, "amount.value")
      sats =
        case currency
        when "BTC" then amount * 100_000_000
        when "SAT", "SATS" then amount
        else raise ArgumentError, "amount.currency must be BTC, SAT, or SATS"
        end
      raise ArgumentError, "amount must resolve to whole satoshis" unless sats.frac.zero?

      bounded_msats(sats.to_i * 1000)
    end

    def bounded_msats(value)
      amount = Integer(value)
      unless amount.between?(MIN_AMOUNT_MSATS, MAX_AMOUNT_MSATS)
        raise ArgumentError, "amount_msats is outside the safe range"
      end
      amount
    end

    def decimal(value, field)
      text = value.to_s
      raise ArgumentError, "#{field} must be a positive decimal string" unless /\A[0-9]+(?:\.[0-9]+)?\z/.match?(text)
      parsed = BigDecimal(text)
      raise ArgumentError, "#{field} must be greater than zero" unless parsed.positive?
      parsed
    end
  end

  module Settlement
    module_function

    def settled?(transaction)
      data = OpenReceive.stringify(transaction)
      data["settled_at"].to_i.positive? || state?(data, "settled")
    end

    def status(transaction)
      data = OpenReceive.stringify(transaction)
      return "settled" if settled?(data)
      return "expired" if state?(data, "expired")
      return "failed" if state?(data, "failed")
      "pending"
    end

    # Raw wallet states compare case-insensitively, like the JS
    # isTransactionState rule.
    def state?(data, expected)
      [data["state"], data["transaction_state"]].any? do |value|
        value.is_a?(String) && value.downcase == expected
      end
    end
  end

  module Nwc
    module_function

    # The transaction states OpenReceive recognizes (mirrors the JS
    # TransactionState union).
    TRANSACTION_STATES = %w[pending settled expired failed accepted].freeze

    def make_invoice_request(request)
      data = OpenReceive.stringify(request)
      if present?(data["description"]) && present?(data["description_hash"])
        raise ArgumentError, "description and description_hash cannot both be set"
      end
      if data.key?("description_hash") && !HEX_64_PATTERN.match?(data["description_hash"].to_s)
        raise ArgumentError, "description_hash must be 64 hex characters"
      end
      result = { "amount" => Money.bounded_msats(data.fetch("amount_msats")) }
      result["description"] = data["description"] if data.key?("description")
      result["description_hash"] = data["description_hash"] if data.key?("description_hash")
      result["expiry"] = Integer(data["expiry"]) if data.key?("expiry")
      if data.key?("metadata")
        raise ArgumentError, "metadata is too large" if JSON.generate(data["metadata"]).bytesize > NWC_METADATA_MAX_BYTES
        result["metadata"] = data["metadata"]
      end
      result
    end

    def normalize_make_invoice_response(response)
      data = OpenReceive.stringify(unwrap(response))
      {
        "invoice" => data.fetch("invoice"),
        "payment_hash" => (data["payment_hash"] || data["paymentHash"]).to_s.downcase,
        "amount_msats" => exact_integer(data["amount_msats"] || data["amount"]),
        "created_at" => optional_integer(data["created_at"] || data["createdAt"]),
        "expires_at" => optional_integer(data["expires_at"] || data["expiresAt"])
      }.compact
    end

    def list_transactions_request(request)
      data = OpenReceive.stringify(request)
      result = {}
      %w[from until offset limit].each { |key| result[key] = Integer(data[key]) if data.key?(key) }
      result["type"] = data["type"] if data.key?("type")
      result["unpaid"] = data["unpaid"] if data.key?("unpaid")
      # Mirrors JS: limit must be a positive integer; no hard page cap here
      # (OpenReceive's own scans use PAGE_LIMIT, but the mapper passes callers'
      # limits through).
      raise ArgumentError, "limit must be a positive integer" if result.key?("limit") && result["limit"] <= 0
      result
    end

    def normalize_list_transactions_response(response)
      unwrapped = unwrap(response)
      data = OpenReceive.stringify(unwrapped)
      rows =
        if data["transactions"].is_a?(Array)
          data["transactions"]
        elsif unwrapped.is_a?(Array)
          unwrapped
        elsif unwrapped.nil? || (unwrapped.respond_to?(:each_pair) && data.empty?)
          # A genuinely empty reply is an empty scan.
          []
        else
          # A non-empty reply in a shape we do not recognize must NOT read as
          # an empty scan: an empty-looking scan at/after expiry+grace closes
          # pending attempts as expired. Fail the scan loudly instead.
          raise ArgumentError, "list_transactions returned an unrecognized result shape"
        end
      # One quirky wallet row must never reject the whole scan: reconciliation
      # depends on every pass succeeding, and a rejected scan can neither
      # settle nor close pending attempts (a permanent livelock while the bad
      # row stays inside the scan window). Bad rows are skipped and counted.
      # Mirrors the JS normalizeListTransactionsResult policy.
      # A page a client already normalized arrives with its count: the wallet
      # walk normalizes again, and must still see how many rows the wallet sent.
      #
      # A skipped row may still name its invoice: its readable payment_hash is
      # kept in "skipped_payment_hashes", so a wallet walk can tell a dropped
      # row that is none of its attempts (harmless) from one that is, or that
      # cannot be read at all (absence is then unproven). The list survives a
      # second normalization like the count; a count without hashes (a custom
      # client's page) reads as unreadable rows.
      transactions = []
      skipped_rows = data["skipped_rows"].is_a?(Integer) ? data["skipped_rows"] : 0
      skipped_hashes = Array(data["skipped_payment_hashes"]).grep(String)
      rows.each do |row|
        raise ArgumentError, "non-object transaction row" unless row.respond_to?(:each_pair)

        transactions << normalize_transaction(row)
      rescue StandardError
        skipped_rows += 1
        readable = readable_payment_hash(row)
        skipped_hashes << readable unless readable.nil?
      end
      # ALL rows unusable is the unrecognized-shape case wearing a different
      # hat: a non-empty page that yields nothing is indistinguishable from an
      # empty wallet, and an empty-looking scan at expiry+grace closes pending
      # attempts as expired.
      if transactions.empty? && skipped_rows.positive?
        raise ArgumentError, "list_transactions returned no usable rows"
      end

      result = { "transactions" => transactions }
      result["skipped_rows"] = skipped_rows if skipped_rows.positive?
      result["skipped_payment_hashes"] = skipped_hashes unless skipped_hashes.empty?
      result
    end

    # True when a page's skipped rows could hide one of `expected`: a skipped
    # row whose payment_hash is unreadable, or readable and expected. A walk
    # that read such a page may still settle what it read, but must not close
    # any attempt by absence. Mirrors the rule every engine applies.
    def skipped_rows_hide_expected?(page, expected)
      skipped = page.fetch("skipped_rows", 0)
      return false unless skipped.positive?

      hashes = Array(page["skipped_payment_hashes"])
      hashes.length < skipped || hashes.any? { |hash| expected.include?(hash) }
    end

    # The payment_hash a row that failed normalization still carries, or nil.
    def readable_payment_hash(row)
      return nil unless row.respond_to?(:each_pair)

      data = OpenReceive.stringify(row)
      hash = (data["payment_hash"] || data["paymentHash"]).to_s.strip.downcase
      /\A[0-9a-f]{64}\z/.match?(hash) ? hash : nil
    rescue StandardError
      nil
    end

    def normalize_transaction(transaction)
      data = OpenReceive.stringify(transaction)
      {
        "type" => data["type"],
        "invoice" => data["invoice"],
        "payment_hash" => optional_payment_hash(data["payment_hash"] || data["paymentHash"]),
        "amount_msats" => optional_exact_integer(data["amount_msats"] || data["amount"]),
        "transaction_state" => transaction_state(data),
        "created_at" => optional_integer(data["created_at"] || data["createdAt"]),
        "expires_at" => optional_integer(data["expires_at"] || data["expiresAt"]),
        "settled_at" => optional_integer(data["settled_at"] || data["settledAt"]),
        # `fees_paid_msats` is this method's own name for it: a wallet client
        # hands the walk rows already read once, and the second reading keeps
        # the fee the way it keeps `amount_msats`.
        "fees_paid_msats" => optional_exact_integer(data["fees_paid_msats"] || data["fees_paid"] || data["feesPaid"]),
        "preimage" => data["preimage"]
      }.compact
    end

    # Mirrors the JS normalizeNwcTransaction state mapping: recognized states
    # pass through lowercased, and a wallet that signals settlement only via
    # boolean settled/paid flags maps to "settled".
    def transaction_state(data)
      raw = data["transaction_state"] || data["transactionState"] || data["state"]
      normalized = raw.downcase if raw.is_a?(String)
      return normalized if TRANSACTION_STATES.include?(normalized)
      "settled" if data["settled"] == true || data["paid"] == true
    end

    # Mirrors JS parseNwcUri: same error codes for the same failures so both
    # engines pass the shared nwc-uri-parse vectors.
    def parse_uri(uri)
      raise NwcUriParseError.new("invalid_uri", "Invalid NWC URI.", nil) unless uri.is_a?(String) && !uri.strip.empty?
      parsed = URI.parse(uri)
      raise NwcUriParseError.new("invalid_scheme", "NWC URI must use nostr+walletconnect.", uri) unless parsed.scheme == "nostr+walletconnect"
      # Opaque form (`nostr+walletconnect:<pubkey>?...`, no slashes): Ruby's
      # URI keeps "<pubkey>?query" whole in #opaque with #query nil, while
      # JS's WHATWG URL exposes it as pathname + searchParams — split it here
      # so both engines accept the same URIs.
      if parsed.host.to_s.empty? && !parsed.opaque.nil?
        wallet, separator, query = parsed.opaque.to_s.partition("?")
        query = parsed.query if separator.empty?
      else
        wallet = parsed.host.to_s.empty? ? parsed.path.to_s.sub(%r{\A/+}, "") : parsed.host
        query = parsed.query
      end
      raise NwcUriParseError.new("missing_wallet_pubkey", "NWC URI is missing the wallet public key.", uri) if wallet.to_s.empty?
      raise NwcUriParseError.new("invalid_wallet_pubkey", "NWC wallet public key must be 64 hex characters.", uri) unless HEX_64_PATTERN.match?(wallet)
      # Events carry a pubkey in lower case. A code written in capitals names
      # the same key, so it is read in lower case here, once, and every later
      # use (a filter, the `p` tag, an author check, the redacted form) gets
      # that form. Mirrors the JS parseNwcUri.
      written_wallet = wallet
      wallet = wallet.downcase
      pairs = URI.decode_www_form(query.to_s)
      relays = pairs.filter_map { |key, value| value if key == "relay" }
      secrets = pairs.filter_map { |key, value| value if key == "secret" }
      raise NwcUriParseError.new("missing_relay", "NWC URI must include at least one relay.", uri) if relays.empty?
      relays.each do |relay|
        raise NwcUriParseError.new("invalid_relay", "NWC relay URLs must be valid wss URLs.", uri) unless valid_relay_url?(relay)
      end
      raise NwcUriParseError.new("missing_secret", "NWC URI is missing the client secret.", uri) if secrets.empty? || secrets.first.to_s.empty?
      unless secrets.length == 1 && HEX_64_PATTERN.match?(secrets.first)
        raise NwcUriParseError.new("invalid_secret", "NWC client secret must be 64 hex characters.", uri)
      end
      lud16 = pairs.filter_map { |key, value| value if key == "lud16" }.first
      redacted = redact_uri(uri).sub(written_wallet) { wallet }
      result = { wallet_pubkey: wallet, relays: relays, client_secret: secrets.first, redacted: redacted }
      result[:lud16] = lud16 unless lud16.nil? || lud16.empty?
      result
    rescue URI::InvalidURIError
      raise NwcUriParseError.new("invalid_uri", "Invalid NWC URI.", uri)
    end

    def valid_relay_url?(relay)
      parsed = URI.parse(relay.to_s)
      parsed.scheme == "wss" && !parsed.host.to_s.empty?
    rescue URI::InvalidURIError
      false
    end

    # Redacts every query pair whose PERCENT-DECODED key is "secret" (JS
    # decodes keys first, so %73ecret= must not slip past redaction). Other
    # pairs keep their original bytes.
    def redact_uri(uri)
      text = uri.to_s
      query_start = text.index("?")
      return text if query_start.nil?
      fragment_start = text.index("#", query_start + 1)
      query_end = fragment_start.nil? ? text.length : fragment_start
      query = text[(query_start + 1)...query_end]
      redacted = query.split("&", -1).map do |pair|
        separator = pair.index("=")
        key = separator.nil? ? pair : pair[0...separator]
        decoded_key = begin
          URI.decode_www_form_component(key)
        rescue ArgumentError
          key
        end
        decoded_key.downcase == "secret" && !separator.nil? ? "#{key}=[REDACTED]" : pair
      end.join("&")
      "#{text[0..query_start]}#{redacted}#{text[query_end..]}"
    end

    # Canonical OpenReceive error codes and the retryable subset, generated from
    # spec/schemas/error.schema.json and spec/data/kernel-tables.json.
    ERROR_CODES = Generated::ERROR_CODES
    RETRYABLE_ERROR_CODES = Generated::RETRYABLE_ERROR_CODES
    # Wallet/library spellings that map onto canonical codes (mirrors JS
    # NWC_ERROR_CODE_ALIASES).
    ERROR_CODE_ALIASES = {
      "ABORT_ERROR" => "TIMEOUT",
      "BAD_REQUEST" => "INVALID_REQUEST",
      "CONNECTION_ERROR" => "WALLET_UNAVAILABLE",
      "EXPIRED" => "INVOICE_EXPIRED",
      "FETCH_ERROR" => "WALLET_UNAVAILABLE",
      "FORBIDDEN" => "RESTRICTED",
      "INFO_UNAVAILABLE_ERROR" => "WALLET_UNAVAILABLE",
      "INVOICE_NOT_FOUND" => "NOT_FOUND",
      "INVALID_PARAMETER" => "INVALID_REQUEST",
      "INVALID_PARAMETERS" => "INVALID_REQUEST",
      "INVALID_PARAMS" => "INVALID_REQUEST",
      "METHOD_NOT_FOUND" => "UNSUPPORTED_METHOD",
      "NETWORK_ERROR" => "WALLET_UNAVAILABLE",
      "NIP47_NETWORK_ERROR" => "WALLET_UNAVAILABLE",
      "NOSTR_NETWORK_ERROR" => "WALLET_UNAVAILABLE",
      "NOT_AUTHORIZED" => "UNAUTHORIZED",
      "NOT_SENT_ERROR" => "WALLET_UNAVAILABLE",
      "NOT_SUPPORTED" => "UNSUPPORTED_METHOD",
      "NOTFOUND" => "NOT_FOUND",
      "PERMISSION_DENIED" => "RESTRICTED",
      "RELAY_CONNECTION_ERROR" => "WALLET_UNAVAILABLE",
      "REQUEST_TIMEOUT" => "TIMEOUT",
      "SERVICE_UNAVAILABLE" => "WALLET_UNAVAILABLE",
      "TIMED_OUT" => "TIMEOUT",
      "TIMEOUT_ERROR" => "TIMEOUT",
      "TRANSPORT_ERROR" => "WALLET_UNAVAILABLE",
      "UNKNOWN_METHOD" => "UNSUPPORTED_METHOD",
      "UNSUPPORTED" => "UNSUPPORTED_METHOD",
      "UNSUPPORTED_ENCRYPTION_MODE" => "UNSUPPORTED_ENCRYPTION",
      "WALLET_OFFLINE" => "WALLET_UNAVAILABLE",
      "WALLET_UNREACHABLE" => "WALLET_UNAVAILABLE"
    }.freeze
    ERROR_MESSAGES = {
      "NOT_IMPLEMENTED" => "NWC wallet service does not implement this method.",
      "RESTRICTED" => "NWC wallet service restricted this request.",
      "UNAUTHORIZED" => "NWC wallet service rejected authorization.",
      "FORBIDDEN" => "The host application did not authorize this request.",
      "RATE_LIMITED" => "NWC wallet service rate limited this request.",
      "QUOTA_EXCEEDED" => "NWC wallet service quota was exceeded.",
      "INTERNAL" => "NWC wallet service returned an internal error.",
      "UNSUPPORTED_ENCRYPTION" => "NWC wallet service does not support the required encryption mode.",
      "OTHER" => "NWC wallet service returned an unknown error.",
      "NOT_FOUND" => "NWC wallet service could not find the requested resource.",
      "TIMEOUT" => "NWC wallet service request timed out.",
      "INVALID_REQUEST" => "OpenReceive sent an invalid NWC wallet request.",
      "WALLET_UNAVAILABLE" => "NWC wallet service is unavailable.",
      "INVOICE_EXPIRED" => "NWC wallet reported that the invoice is expired.",
      "UNSUPPORTED_METHOD" => "NWC wallet service does not support the requested method.",
      "CONFLICT" => "NWC wallet service reported a conflicting request."
    }.freeze

    # Normalize any wallet/library failure into the canonical error body shape
    # shared with JS (spec/test-vectors/error-normalization.json):
    # { "code", "message", "retryable", "request_id"?, "details"? }.
    def redact_error_text(value)
      value.to_s.gsub(/nostr\+walletconnect:[^\s"'`<>]+/i, "[REDACTED_NWC]")
           .gsub(/lightning\+swapconnect:[^\s"'`<>]+/i, "[REDACTED_LSC]")
           .gsub(/((?:key|secret|client_secret|provider_token|api_key|apikey|token|preimage)=)[^&\s"'<>]+/i, '\\1[REDACTED]')
    end

    def redact_secrets(value)
      case value
      when String then redact_error_text(value)
      when Array then value.map { |item| redact_secrets(item) }
      when Hash
        sensitive = %w[secret clientsecret providertoken apikey key token preimage invoice bolt11 swapdata authorization password nwc nwcuri lscuri]
        value.to_h { |key, item| [key, sensitive.include?(key.to_s.downcase.gsub(/[^a-z0-9]/, "")) ? "[REDACTED]" : redact_secrets(item)] }
      else value
      end
    end

    def normalize_wallet_error(raw)
      records = collect_error_records(raw)
      code = error_code_from_records(records) ||
             (raw.is_a?(String) ? normalize_error_code(raw) : nil) ||
             "OTHER"
      {
        "code" => code,
        "message" => redact_error_text(error_message_from(records, raw, code)),
        "retryable" => first_boolean(records, "retryable") { RETRYABLE_ERROR_CODES.include?(code) },
        "request_id" => first_string(records, %w[request_id requestId]),
        "details" => records.filter_map { |record| record["details"] if record["details"].is_a?(Hash) }.first
      }.compact
    end

    def normalize_error_code(value)
      return nil unless value.is_a?(String) && !value.strip.empty?
      normalized = value.strip
                        .gsub(/([a-z0-9])([A-Z])/, '\1_\2')
                        .gsub(/[^a-zA-Z0-9]+/, "_")
                        .gsub(/\A_+|_+\z/, "")
                        .upcase
      # Aliases first (mirrors JS): a wallet's own "FORBIDDEN" is a wallet
      # restriction (RESTRICTED), never the host application's FORBIDDEN.
      ERROR_CODE_ALIASES[normalized] || (normalized if ERROR_CODES.include?(normalized))
    end

    def error_code_from_records(records)
      records.each do |record|
        direct = %w[code error_code errorCode type].filter_map { |key| normalize_error_code(record[key]) }.first
        return direct if direct && direct != "OTHER"
        name = normalize_error_code(record["name"])
        return name if name && name != "OTHER"
        return direct unless direct.nil?
      end
      nil
    end

    def error_message_from(records, raw, code)
      message = first_string(records, %w[message description reason])
      return message if message && normalize_error_code(message) != code
      if raw.is_a?(String) && normalize_error_code(raw).nil? && !raw.strip.empty?
        return raw.strip
      end
      ERROR_MESSAGES.fetch(code)
    end

    def collect_error_records(value, seen = [])
      return [] if value.nil? || seen.include?(value.object_id)
      seen << value.object_id
      records = []
      if value.is_a?(Exception)
        record = { "name" => value.class.name.split("::").last, "message" => value.message }
        record["code"] = value.code if value.respond_to?(:code)
        records << record
        records.concat(collect_error_records(value.cause, seen)) if value.cause
      elsif value.respond_to?(:each_pair)
        record = OpenReceive.as_string_keys(value)
        records << record
        %w[error cause data].each do |key|
          records.concat(collect_error_records(record[key], seen)) if record[key]
        end
      end
      records
    end

    def first_string(records, keys)
      records.each do |record|
        keys.each do |key|
          value = record[key]
          return value if value.is_a?(String) && !value.empty?
        end
      end
      nil
    end

    def first_boolean(records, key)
      records.each do |record|
        value = record[key]
        return value if value == true || value == false
      end
      yield
    end

    def unwrap(value)
      data = OpenReceive.stringify(value)
      data.key?("result") ? data["result"] : value
    end

    # A wallet's Unix time. Some wallets send a fraction of a second: it is
    # read as its whole second, as the other engines read it.
    def optional_integer(value)
      value.nil? ? nil : Integer(value)
    end

    # A wallet's amount, exactly. Integer() would drop the fraction of a Float,
    # and an amount is never rounded: a number with a fraction is refused
    # (1000.0, which JSON may write for 1000, is still 1000).
    def exact_integer(value)
      if value.is_a?(Float) && !(value.finite? && value == value.floor)
        raise ArgumentError, "a wallet amount must be a whole number of millisatoshis"
      end

      Integer(value)
    end

    def optional_exact_integer(value)
      value.nil? ? nil : exact_integer(value)
    end

    # ABSENT means absent — a row minted by another app through the same wallet
    # legitimately carries no hash. PRESENT but not a 64-hex string is a row we
    # do not understand; it raises so the scan skips and counts it, mirroring
    # the JS normalizeNwcTransaction ruling.
    def optional_payment_hash(value)
      return nil if value.nil? || value == ""

      hash = value.to_s.downcase
      raise ArgumentError, "payment_hash must be 64 hexadecimal characters" unless /\A[0-9a-f]{64}\z/.match?(hash)

      hash
    end

    def present?(value)
      !value.nil? && value != ""
    end
  end

  # Ruby port of the JS core wallet-history walk (listIncomingTransactions in
  # packages/js/core/src/payments.ts): pages list_transactions until every
  # expected hash is seen, the wallet runs out of rows, or the page cap is
  # reached. A walk that ended before the wallet ran out of rows is TRUNCATED —
  # a hash such a walk did not see is unproven, never proven absent.
  module Payments
    module_function

    # `client` must respond to list_transactions(request) with an OpenReceive
    # request hash; raw NIP-47 and already-normalized responses both work.
    # Returns { rows: { "<payment_hash>" => <normalized transaction> },
    # truncated: true | false }.
    def list_incoming_transactions(client:, expected:, from: nil, until_time: nil, max_pages: nil, include_unpaid: false)
      pages = normalize_max_pages(max_pages)
      outstanding = Array(expected).map { |value| normalize_payment_hash(value) }
      scan_from = from.nil? ? nil : normalize_unix(from, "from")
      scan_until = until_time.nil? ? nil : normalize_unix(until_time, "until")
      rows = {}
      offset = 0
      previous_page = nil
      # Proven false the moment the wallet runs out of rows or every expected
      # hash is accounted for; otherwise the walk hit its cap with rows still
      # to come.
      truncated = true
      # Set once a page drops a row that could be one of the expected hashes
      # (see Nwc.skipped_rows_hide_expected?): the walk still reports what it
      # read, but a caller must not close any attempt by absence.
      blind = false
      expected_hashes = outstanding.dup
      pages.times do
        request = { "type" => "incoming", "limit" => TRANSACTION_PAGE_LIMIT, "offset" => offset }
        request["unpaid"] = true if include_unpaid
        request["from"] = scan_from unless scan_from.nil?
        request["until"] = scan_until unless scan_until.nil?
        response = Nwc.normalize_list_transactions_response(client.list_transactions(request))
        page = response.fetch("transactions")
        blind ||= Nwc.skipped_rows_hide_expected?(response, expected_hashes)
        page.each do |row|
          next unless row["type"].nil? || row["type"] == "incoming"
          payment_hash = row_payment_hash(row)
          next if payment_hash.nil?
          rows[payment_hash] = row
          outstanding.delete(payment_hash)
        end
        # The wallet ran out of rows only when the page IT sent was short: a
        # row the normalizer dropped was still a row, and a full page with one
        # of them dropped must not read as the end of the history.
        if outstanding.empty? || page.length + response.fetch("skipped_rows", 0) == 0
          truncated = false
          break
        end
        # A wallet that ignores `offset` serves the same page forever; stop
        # instead of paging to the cap, and keep the scan marked incomplete.
        page_key = page.map { |row| row["payment_hash"].to_s }.join(",")
        break if page_key == previous_page
        previous_page = page_key
        offset += page.length + response.fetch("skipped_rows", 0)
      end
      { rows: rows, truncated: truncated, blind: blind }
    end

    def normalize_max_pages(value)
      return 10_000 if value.nil?
      pages = Integer(value)
      raise ArgumentError, "max_pages must be a positive integer" unless pages.positive?
      pages
    end

    def normalize_payment_hash(value)
      normalized = value.to_s.strip.downcase
      unless /\A[0-9a-f]{64}\z/.match?(normalized)
        raise ArgumentError, "payment_hash must be 64 hexadecimal characters"
      end
      normalized
    end

    # The scan key for one wallet row, or nil when the row can never match an
    # attempt — a wallet-supplied row with a missing or malformed hash is
    # skipped rather than rejected, so one quirky row cannot livelock
    # reconciliation.
    def row_payment_hash(row)
      payment_hash = row["payment_hash"].to_s.strip.downcase
      /\A[0-9a-f]{64}\z/.match?(payment_hash) ? payment_hash : nil
    end

    def normalize_unix(value, field)
      number = Integer(value)
      raise ArgumentError, "#{field} must be a non-negative integer" if number.negative?
      number
    end
  end

  module_function

  # Wire payloads reach both engines with string keys, symbol keys, or as a
  # wallet SDK value object. Both helpers flatten that to string keys; they
  # differ only in what they do with a non-hash. `stringify` tolerates it and
  # returns {} — use it on anything a third party supplied. `as_string_keys`
  # does not — use it where the caller has already proven the value is a hash,
  # so a missing hash fails loudly at the source instead of as a KeyError later.
  def stringify(value)
    return {} unless value.respond_to?(:each_pair)
    as_string_keys(value)
  end

  def as_string_keys(hash)
    hash.each_pair.to_h { |key, item| [key.to_s, item] }
  end

  def quote_fiat_to_msats(fiat_value:, btc_fiat_price:)
    Money.quote_fiat_to_msats(fiat_value: fiat_value, btc_fiat_price: btc_fiat_price)
  end

  def settled?(transaction)
    Settlement.settled?(transaction)
  end

  def parse_nwc_uri(uri)
    Nwc.parse_uri(uri)
  end

  def redact_nwc_uri(uri)
    Nwc.redact_uri(uri)
  end

  def make_invoice_nip47_request(request)
    Nwc.make_invoice_request(request)
  end

  def normalize_make_invoice_response(response)
    Nwc.normalize_make_invoice_response(response)
  end

  def list_transactions_nip47_request(request)
    Nwc.list_transactions_request(request)
  end

  def normalize_list_transactions_response(response)
    Nwc.normalize_list_transactions_response(response)
  end

  def list_incoming_transactions(client:, expected:, from: nil, until_time: nil, max_pages: nil, include_unpaid: false)
    Payments.list_incoming_transactions(
      client: client,
      expected: expected,
      from: from,
      until_time: until_time,
      max_pages: max_pages,
      include_unpaid: include_unpaid
    )
  end
end
