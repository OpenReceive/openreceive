# frozen_string_literal: true

require "minitest/autorun"
require "openreceive/server"
require "openreceive/nwc_ruby"

class PreflightAdapterTest < Minitest::Test
  # A custom host client with no info method at all: nothing to preflight, so
  # it boots unchecked (the documented custom-adapter escape hatch).
  class BareWallet
    def make_invoice(_request) = {}
    def list_transactions(_request) = { "transactions" => [] }
  end

  # Mirrors nwc-ruby 0.2.4, which always exposes get_info; the adapter feeds
  # its NIP-47 info result into the boot preflight.
  class ReceiveOnlyNwcRubyClient
    def make_invoice(**_params) = {}
    def list_transactions(**_params) = { "transactions" => [] }

    def get_info
      { "alias" => "test", "methods" => %w[get_info make_invoice list_transactions lookup_invoice] }
    end
  end

  def build_service(wallet, **options)
    OpenReceive::Server::Service.new(nwc_client: wallet, clock: -> { 1000 }, **options)
  end

  def test_bare_client_without_an_info_method_boots_unchecked
    assert build_service(BareWallet.new)
  end

  # Shaped like nwc-ruby's WalletServiceError: the wallet answered get_info
  # with a NIP-47 error code.
  class WalletRefusal < StandardError
    attr_reader :code

    def initialize(code)
      @code = code
      super("#{code}: refused")
    end
  end

  # A wallet that refuses get_info and whose info event lists everything a
  # checkout needs.
  class RefusingWallet < ReceiveOnlyNwcRubyClient
    def initialize(code) = @code = code
    def get_info = raise(WalletRefusal, @code)
    def get_wallet_service_info = { "methods" => %w[make_invoice list_transactions], "encryption" => %w[nip44_v2] }
  end

  # The wallet's info event never stands in for a get_info the wallet refused:
  # not for UNAUTHORIZED (a revoked or wrong code), and not for any other
  # refusal. The check fails; it is not deferred as an unreachable relay is.
  def test_a_refused_get_info_fails_the_check_whatever_the_info_event_lists
    %w[UNAUTHORIZED RESTRICTED INTERNAL OTHER NOT_IMPLEMENTED].each do |code|
      [RefusingWallet.new(code), OpenReceive::NwcRubyReceiveClient.new(client: RefusingWallet.new(code))].each do |wallet|
        error = assert_raises(OpenReceive::Server::WalletPreflightError, code) { build_service(wallet) }
        assert_includes error.message, "could not read wallet info", code
      end
    end
  end

  def test_adapter_preflight_feeds_the_wrapped_get_info_to_the_boot_check
    adapter = OpenReceive::NwcRubyReceiveClient.new(client: ReceiveOnlyNwcRubyClient.new)
    assert_equal %w[get_info make_invoice list_transactions lookup_invoice], adapter.preflight["methods"]
    assert build_service(adapter)
  end
end
