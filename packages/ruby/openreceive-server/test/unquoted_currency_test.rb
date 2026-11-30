# frozen_string_literal: true

# A currency the live feeds never quote is a 400 that names it; a quoted one
# stays an outage.

require "minitest/autorun"
require "openreceive/server"

class UnquotedCurrencyTest < Minitest::Test
  MESSAGE = "The price feeds do not quote KES, so OpenReceive cannot price an amount in it. " \
            "Supported currencies: https://openreceive.org/guides/currencies"

  # Pricing fails before any invoice, so the wallet only answers get_info.
  class Wallet
    def get_info = { "methods" => %w[make_invoice list_transactions], "encryption" => %w[nip04] }
    def make_invoice(_request) = raise("no invoice may be minted")
  end

  def service
    OpenReceive::Server::Service.new(
      nwc_client: Wallet.new, price_provider: OpenReceive::Rates::StaticPriceProvider.new,
      swap_providers: [], price_currencies: %w[USD EUR KES], clock: -> { 1000 }
    )
  end

  def test_an_amount_in_a_currency_the_feeds_never_quote_is_a_400_that_names_it
    error = assert_raises(OpenReceive::Server::ServiceError) do
      service.create_checkout({ "reference" => "order-kes", "amount" => { "currency" => "KES", "value" => "500" } })
    end
    assert_equal [400, "INVALID_REQUEST", MESSAGE], [error.status, error.code, error.message]
    listed = assert_raises(OpenReceive::Server::ServiceError) { service.list_rates({ "currencies" => ["KES"] }) }
    assert_equal 400, listed.status
  end

  def test_a_currency_the_feeds_quote_still_reads_as_an_outage
    error = assert_raises(OpenReceive::Server::ServiceError) do
      service.create_checkout({ "reference" => "order-eur", "amount" => { "currency" => "EUR", "value" => "50" } })
    end
    assert_equal 503, error.status
    assert error.retryable
  end
end
