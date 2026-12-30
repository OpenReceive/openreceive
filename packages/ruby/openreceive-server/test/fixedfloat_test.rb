# frozen_string_literal: true

require "minitest/autorun"
require "openreceive/server"

# Mirrors the readUnixSeconds and amount-formatting parts of
# tests/fixedfloat.test.mjs — provider timestamps and msat→BTC conversions
# must stay on integer/rational paths in both engines. Change both together.
class FixedFloatParsingTest < Minitest::Test
  PROVIDER = OpenReceive::Server::Swap::FixedFloatProvider
  MAX_SAFE_INTEGER = OpenReceive::Server::Swap::FixedFloatRates::MAX_SAFE_INTEGER

  def test_read_unix_seconds_accepts_integer_timestamps
    assert_equal 1_700_000_000, PROVIDER.read_unix_seconds(1_700_000_000)
    assert_equal 0, PROVIDER.read_unix_seconds(0)
    assert_equal 1_700_000_000, PROVIDER.read_unix_seconds("1700000000")
    assert_equal 1_700_000_000, PROVIDER.read_unix_seconds(" 1700000000 ")
    assert_equal MAX_SAFE_INTEGER, PROVIDER.read_unix_seconds(MAX_SAFE_INTEGER.to_s)
  end

  def test_read_unix_seconds_accepts_whole_valued_decimal_and_exponent_strings
    assert_equal 1_700_000_000, PROVIDER.read_unix_seconds("1700000000.0")
    assert_equal 1_700_000_000, PROVIDER.read_unix_seconds("1.7e9")
    assert_equal 1_700_000_000, PROVIDER.read_unix_seconds(1_700_000_000.0)
  end

  def test_read_unix_seconds_rejects_fractional_negative_and_malformed_values
    assert_nil PROVIDER.read_unix_seconds("1700000000.5")
    assert_nil PROVIDER.read_unix_seconds(1_700_000_000.5)
    assert_nil PROVIDER.read_unix_seconds("-1")
    assert_nil PROVIDER.read_unix_seconds(-1)
    assert_nil PROVIDER.read_unix_seconds("soon")
    assert_nil PROVIDER.read_unix_seconds("")
    assert_nil PROVIDER.read_unix_seconds(nil)
    assert_nil PROVIDER.read_unix_seconds([1_700_000_000])
  end

  def test_read_unix_seconds_never_rounds_through_float_precision
    # Float("9007199254740993") silently becomes 9007199254740992.0; the JS
    # engine rejects anything past Number.MAX_SAFE_INTEGER, so Ruby must
    # reject rather than return a corrupted timestamp.
    assert_nil PROVIDER.read_unix_seconds((MAX_SAFE_INTEGER + 2).to_s)
    assert_nil PROVIDER.read_unix_seconds(MAX_SAFE_INTEGER + 1)
  end

  def test_amount_msats_to_btc_string_uses_exact_integer_math
    assert_equal "0.00000001", PROVIDER.amount_msats_to_btc_string(1_000)
    assert_equal "0.00000001", PROVIDER.amount_msats_to_btc_string(1)
    assert_equal "0.00000002", PROVIDER.amount_msats_to_btc_string(1_001)
    assert_equal "1", PROVIDER.amount_msats_to_btc_string(100_000_000_000)
    assert_equal "1.23456789", PROVIDER.amount_msats_to_btc_string(123_456_789_000)
    assert_equal "2.5", PROVIDER.amount_msats_to_btc_string(250_000_000_000)
    assert_equal "210000.00000001", PROVIDER.amount_msats_to_btc_string(21_000_000_000_001_000)
  end

  def test_amount_msats_to_btc_string_rejects_non_positive_and_non_integer_amounts
    assert_raises(ArgumentError) { PROVIDER.amount_msats_to_btc_string(0) }
    assert_raises(ArgumentError) { PROVIDER.amount_msats_to_btc_string(-1_000) }
    assert_raises(ArgumentError) { PROVIDER.amount_msats_to_btc_string(1000.0) }
    assert_raises(ArgumentError) { PROVIDER.amount_msats_to_btc_string("1000") }
  end

  # A provider that sends an amount as a JSON number sends 0.0000001 for a dust
  # deposit, and Ruby writes that number as "1.0e-07". The amount is the decimal
  # the provider meant: plain digits, as the JS plainNumberString reads it.
  def test_a_tiny_json_number_reads_as_plain_decimal_digits
    sent = JSON.parse(%({"tiny":0.0000001,"dust":0.00000015,"huge":1e21,"whole":3,"text":"0.00000010"}))
    assert_equal "1.0e-07", sent.fetch("tiny").to_s, "what Ruby prints"
    assert_equal "0.0000001", PROVIDER.read_string(sent.fetch("tiny"))
    assert_equal "0.00000015", PROVIDER.read_string(sent.fetch("dust"))
    assert_equal "1000000000000000000000", PROVIDER.read_string(sent.fetch("huge"))
    assert_equal "3", PROVIDER.read_string(sent.fetch("whole"))
    assert_equal "0.00000010", PROVIDER.read_string(sent.fetch("text")), "a string is kept as written"
  end
end

# The default swap transport bounds the whole exchange: Net::HTTP's own
# timeouts are per operation, so a provider that trickles its reply would
# otherwise hold a swap request open indefinitely. Mirrors the JS fetch timer.
class SwapTransportTimeoutTest < Minitest::Test
  def test_a_trickling_reply_times_out_in_total
    require "socket"
    server = TCPServer.new("127.0.0.1", 0)
    thread = Thread.new do
      client = server.accept
      client.readpartial(4096)
      client.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n")
      200.times do
        client.write(" ")
        sleep 0.05
      end
    rescue StandardError
      nil
    ensure
      client&.close
    end
    started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    error = assert_raises(Timeout::Error) do
      OpenReceive::Server::Swap.default_http_request(
        method: "POST", url: "http://127.0.0.1:#{server.addr[1]}/api/v2/price", headers: {}, body: "{}", timeout_ms: 400
      )
    end
    assert OpenReceive::Server::Swap.timeout_error?(error)
    assert_operator Process.clock_gettime(Process::CLOCK_MONOTONIC) - started, :<, 2
  ensure
    thread&.kill
    server&.close
  end
end
