# frozen_string_literal: true

# require_relative (not `require "openreceive/core"`): the gemspec loads
# version.rb only, and a load-path require here could resolve to an installed
# copy of the gem instead of this working tree. The core file — never the
# `openreceive` umbrella, which loads this adapter — carries everything the
# adapter calls, so requiring this file directly keeps working.
require_relative "core"
require "timeout"

module OpenReceive
  # Thin adapter binding the engine to the nwc-ruby gem (NwcRuby::Client).
  # The engine speaks NIP-47 wire names in string-keyed hashes; nwc-ruby
  # declares snake_case keyword arguments, and spells the list_transactions
  # window `until_ts` because `until` is a Ruby keyword.
  class NwcRubyReceiveClient
    # nwc-ruby's `request_timeout:` is one budget per call: the info fetch,
    # the relay handshake and the wallet's reply. Its default of 30 s is how
    # long a checkout waited for its 503 on a relay that accepts the connection
    # and never answers. 12 s brings that near the other engines (Python
    # 10 s, Node 8 s, PHP about 6 s) and still leaves a slow wallet room:
    # relay handshakes measured 0.6 to 3.2 s, a call that has not read the
    # info event yet makes two of them (the info event, then the request),
    # and the wallet's own make_invoice reply takes a few seconds more. A
    # relay that refuses fails fast either way; the gem retries it inside the
    # same budget.
    REQUEST_TIMEOUT_SECONDS = 12

    attr_reader :redacted_connection_uri

    # The adapter over a nwc-ruby client built from a connection URI, with
    # REQUEST_TIMEOUT_SECONDS. The Rails engine builds its default client here;
    # a Rack host passes the result to OpenReceive::Server::Service. Requires
    # the nwc-ruby gem, which this gem does not depend on.
    def self.from_uri(connection_uri, request_timeout: REQUEST_TIMEOUT_SECONDS, **options)
      # The engine's own parser first, so a malformed code fails as
      # OpenReceive::NwcUriParseError, not as whatever the gem raises.
      OpenReceive.parse_nwc_uri(connection_uri)
      require "nwc_ruby"
      new(
        client: ::NwcRuby::Client.from_uri(connection_uri, request_timeout: request_timeout, **options),
        connection_uri: connection_uri
      )
    end

    def initialize(client:, connection_uri: nil)
      @client = client
      @redacted_connection_uri = connection_uri.nil? ? nil : OpenReceive.redact_nwc_uri(connection_uri)
      OpenReceive.parse_nwc_uri(connection_uri) unless connection_uri.nil?
    end

    def make_invoice(request)
      params = symbolize_keys(OpenReceive.make_invoice_nip47_request(request))
      OpenReceive.normalize_make_invoice_response(@client.make_invoice(**params))
    end

    def list_transactions(request)
      params = symbolize_keys(OpenReceive.list_transactions_nip47_request(request))
      params[:until_ts] = params.delete(:until) if params.key?(:until)
      deadline = request["_deadline"]
      response = if deadline.nil?
                   @client.list_transactions(**params)
                 else
                   remaining = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
                   raise Timeout::Error, "Wallet history scan deadline exceeded." unless remaining.positive?

                   list_transactions_within(remaining, deadline, params)
                 end
      # A reply that is no result is not an empty history. Read as "the wallet
      # has nothing", it would let a scan past expiry and grace close unpaid
      # attempts the wallet never said anything about. nwc-ruby raises for a
      # reply with neither a result nor an error itself; this is the same
      # refusal for whatever client the adapter wraps, where the reply reaches
      # the engine. Mirrors the JS historyRequest.
      raise ArgumentError, "The wallet's list_transactions reply carried no result." if response.nil?

      OpenReceive.normalize_list_transactions_response(response)
    end

    def preflight
      OpenReceive.stringify(@client.get_info)
    end

    # Opt-in NWC-02 notifications, forwarded from the wrapped client.
    #
    # nwc-ruby yields a NwcRuby::NIP47::Notification value object, while every
    # other method in that gem returns the NIP-47 payload as a hash and
    # OpenReceive.listen_for_notifications! consumes the NWC-02 wire shape
    # (`notification_type` plus the transaction-shaped `notification`). This
    # translates the object back to that shape, so the shared settlement rule
    # reads the same fields it reads on a list_transactions row —
    # `state`/`settled_at`, never a preimage alone. Every notification type is
    # forwarded; the engine filters `payment_received` itself, because an
    # NWC-02 subscription is not type-filtered — the wallet decides what it
    # publishes.
    #
    # Returns whatever subscribe_to_notifications returns; nwc-ruby's blocks
    # until the subscription ends, which is the contract
    # listen_for_notifications! documents for blocking clients.
    def subscribe_notifications(&handler)
      @client.subscribe_to_notifications do |notification|
        handler.call(
          "notification_type" => notification.type.to_s,
          "notification" => OpenReceive.stringify(notification.data)
        )
      end
    end

    private

    # One history page, cut at `deadline`. Bounds only wallet I/O: no database
    # transaction or fulfillment is interrupted. nwc-ruby gets the time left as
    # its own budget, never a Timeout.timeout around it: that raises into the
    # gem's Async reactor from outside, and when it lands while a socket is in
    # use the closing reactor waits for that socket forever, so the payer's
    # request never answers. Any other client is cut by Timeout.
    def list_transactions_within(remaining, deadline, params)
      client = nwc_ruby_client_with_budget(remaining)
      return Timeout.timeout(remaining) { @client.list_transactions(**params) } if client.nil?

      begin
        client.list_transactions(**params)
      rescue ::NwcRuby::NotSentError, ::NwcRuby::TimeoutError
        raise if Process.clock_gettime(Process::CLOCK_MONOTONIC) < deadline

        raise Timeout::Error, "Wallet history scan deadline exceeded."
      ensure
        # The copy may have read the wallet's info event; the next page reuses it.
        info = client.instance_variable_get(:@info)
        @client.instance_variable_set(:@info, info) unless info.nil?
      end
    end

    # A copy of the nwc-ruby client whose calls take at most `seconds`; nil for
    # any other client. The gem sets its budget per client, not per call.
    def nwc_ruby_client_with_budget(seconds)
      return nil unless defined?(::NwcRuby::Client) && @client.is_a?(::NwcRuby::Client)

      budget = @client.instance_variable_get(:@request_timeout)
      @client.dup.tap do |copy|
        copy.instance_variable_set(:@request_timeout, [seconds, budget].compact.min)
      end
    end

    def symbolize_keys(value)
      value.each_pair.each_with_object({}) do |(key, item), result|
        result[key.to_sym] = item
      end
    end
  end
end
