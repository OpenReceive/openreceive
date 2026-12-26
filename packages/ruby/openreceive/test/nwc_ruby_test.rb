# frozen_string_literal: true

require "minitest/autorun"
require "async"
require "digest"
require "json"
require "logger"
require "nwc_ruby"
require "socket"
require "openreceive/nwc_ruby"

# The engine speaks NIP-47 param names ("from", "until", "limit", ...); nwc-ruby
# declares them as keyword arguments, and spells the window `until_ts` because
# `until` is a Ruby keyword.
class NwcRubyReceiveClientParamsTest < Minitest::Test
  # Signature copied from nwc-ruby 0.2.4.
  class KeywordClient
    attr_reader :calls

    def initialize
      @calls = []
    end

    def make_invoice(amount:, description: nil, description_hash: nil, expiry: nil, metadata: nil)
      @calls << [:make_invoice, { amount: amount, description: description, description_hash: description_hash,
                                  expiry: expiry, metadata: metadata }.compact]
      { "invoice" => "lnbc1", "payment_hash" => "a" * 64, "amount" => amount, "created_at" => 1_730_000_000 }
    end

    def list_transactions(from: nil, until_ts: nil, limit: nil, offset: nil, unpaid: nil, type: nil)
      @calls << [:list_transactions, { from: from, until_ts: until_ts, limit: limit, offset: offset,
                                       unpaid: unpaid, type: type }.compact]
      { "transactions" => [] }
    end
  end

  def scan_request
    { "type" => "incoming", "limit" => 20, "offset" => 0, "from" => 1_730_000_000, "until" => 1_730_003_600 }
  end

  def test_nip47_until_maps_to_until_ts
    client = KeywordClient.new
    OpenReceive::NwcRubyReceiveClient.new(client: client).list_transactions(scan_request)

    method, params = client.calls.fetch(0)
    assert_equal :list_transactions, method
    assert_equal(
      { from: 1_730_000_000, until_ts: 1_730_003_600, limit: 20, offset: 0, type: "incoming" },
      params
    )
  end

  def test_make_invoice_keywords_pass_through_unrenamed
    client = KeywordClient.new
    invoice = OpenReceive::NwcRubyReceiveClient.new(client: client).make_invoice(
      "amount_msats" => 100_000, "description" => "coffee", "expiry" => 600
    )

    assert_equal [[:make_invoice, { amount: 100_000, description: "coffee", expiry: 600 }]], client.calls
    assert_equal "a" * 64, invoice["payment_hash"]
  end

  def test_history_deadline_interrupts_only_wallet_io_and_unwinds_cleanup
    calls = []
    closed = false
    client = Object.new
    client.define_singleton_method(:list_transactions) do |**params|
      calls << params
      reader, writer = IO.pipe
      begin
        # nwc-ruby performs RPCs inside Async; interrupt a blocked read in that
        # same scheduler rather than just timing a plain Ruby sleep.
        Async { reader.read(1) }.wait
      ensure
        reader.close
        writer.close
        closed = true
      end
    end
    adapter = OpenReceive::NwcRubyReceiveClient.new(client: client)
    started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    assert_raises(Timeout::Error) do
      adapter.list_transactions(scan_request.merge("_deadline" => started + 0.02))
    end
    assert_operator Process.clock_gettime(Process::CLOCK_MONOTONIC) - started, :<, 0.5
    assert closed
    refute calls.first.key?(:_deadline)
    assert_raises(Timeout::Error) do
      adapter.list_transactions(scan_request.merge("_deadline" => started))
    end
    assert_equal 1, calls.length
  end
end

# The history deadline over the real nwc-ruby client and a relay on 127.0.0.1.
# A pass's deadline can fall anywhere in a call: connecting, reading, or
# closing. Timeout.timeout raised it into the gem's Async reactor from outside,
# and now and then the closing reactor then waited forever for a socket nobody
# would return: the payer's request never answered, and its web thread was gone.
class NwcRubyReceiveClientDeadlineTest < Minitest::Test
  WALLET_KEY = ("0" * 63) + "1"
  WALLET_PUBKEY = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
  UPGRADE_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
  WORKERS = 8
  STRESS_SECONDS = 6

  def setup
    @info = NwcRuby::Event.new(
      pubkey: WALLET_PUBKEY, kind: 13_194, content: "make_invoice list_transactions",
      tags: [["encryption", "nip44_v2"]]
    ).sign!(WALLET_KEY).to_h
    @relay = TCPServer.new("127.0.0.1", 0)
    @on_request = ->(socket) { socket.close }
    @accepting = Thread.new do
      loop do
        socket = @relay.accept
        Thread.new { serve(socket) }
      end
    end
  end

  def teardown
    @accepting.kill
    @relay.close
  end

  def test_the_deadline_is_nwc_rubys_own_budget
    @on_request = ->(_socket) { sleep }
    started = now
    error = assert_raises(Timeout::Error) { scan(adapter, started + 0.3) }

    assert_match(/deadline/, error.message)
    assert_in_delta 0.3, now - started, 0.25
  end

  def test_the_info_event_is_read_once_for_every_page
    client = adapter
    3.times { assert_raises(NwcRuby::TransportError) { scan(client, now + 5) } }

    assert_equal 1, @info_reads
  end

  def test_a_deadline_at_any_moment_never_leaves_a_call_hanging
    stop = now + STRESS_SECONDS
    hung = Array.new(WORKERS) do
      Thread.new do
        while now < stop
          call = Thread.new do
            scan(adapter, now + 0.001 + (rand * 0.06))
          rescue StandardError
            nil
          end
          next if call.join(5)

          call.kill
          break "a scan was still running 5 s after its deadline"
        end
      end
    end.map(&:value)

    assert_empty hung.compact
  end

  private

  def now = Process.clock_gettime(Process::CLOCK_MONOTONIC)

  def adapter
    # Not from_uri: OpenReceive takes only wss relays, and this one has no TLS.
    OpenReceive::NwcRubyReceiveClient.new(
      client: NwcRuby::Client.from_uri(
        "nostr+walletconnect://#{WALLET_PUBKEY}?relay=ws%3A%2F%2F127.0.0.1%3A#{@relay.addr[1]}&secret=#{"1" * 64}",
        logger: Logger.new(nil),
        request_timeout: OpenReceive::NwcRubyReceiveClient::REQUEST_TIMEOUT_SECONDS
      )
    )
  end

  def scan(client, deadline)
    client.list_transactions("type" => "incoming", "limit" => 20, "from" => 1_730_000_000, "_deadline" => deadline)
  end

  def serve(socket)
    head = +""
    head << socket.readpartial(4096) until head.include?("\r\n\r\n")
    accept = [Digest::SHA1.digest(head[/sec-websocket-key:\s*(\S+)/i, 1] + UPGRADE_GUID)].pack("m0")
    socket.write "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" \
                 "Connection: Upgrade\r\nSec-WebSocket-Accept: #{accept}\r\n\r\n"
    loop do
      opcode, text = read_frame(socket)
      return socket.close if opcode == 8
      next unless opcode == 1

      type, id = JSON.parse(text)
      if type == "REQ" && id.start_with?("info-")
        @info_reads = @info_reads.to_i + 1
        write_frame(socket, ["EVENT", id, @info])
      elsif type == "EVENT"
        return @on_request.call(socket)
      end
    end
  rescue IOError, SystemCallError
    nil
  end

  def read_frame(socket)
    opcode = socket.readbyte & 15
    length = socket.readbyte & 127
    length = socket.read(2).unpack1("n") if length == 126
    mask = socket.read(4).bytes
    [opcode, socket.read(length).bytes.each_with_index.map { |byte, index| byte ^ mask[index % 4] }.pack("C*")]
  end

  def write_frame(socket, message)
    text = JSON.generate(message)
    socket.write [0x81, 126, text.bytesize].pack("CCn") + text
  end
end

class NwcRubyReceiveClientNotificationsTest < Minitest::Test
  # nwc-ruby yields this value object, not the NWC-02 wire hash: `type` plus
  # the raw `notification` object in `data`.
  class FakeNotification
    attr_reader :type, :data

    def initialize(type:, data:)
      @type = type
      @data = data
    end
  end

  # Mirrors nwc-ruby 0.2.4's listener: keyword-only, block required, and it
  # does not return until the subscription ends.
  class FakeNwcRubyClient
    attr_reader :subscribe_calls

    def initialize(notifications: [], result: :ended)
      @notifications = notifications
      @result = result
      @subscribe_calls = 0
    end

    def subscribe_to_notifications(since: Time.now.to_i, kinds: [23_196, 23_197], &block)
      raise ArgumentError, "block required" unless block

      @subscribe_calls += 1
      _ = [since, kinds]
      @notifications.each { |notification| block.call(notification) }
      @result
    end
  end

  def settled_payload(payment_hash)
    {
      "type" => "incoming", "state" => "settled", "invoice" => "lnbc1",
      "payment_hash" => payment_hash, "preimage" => "f" * 64,
      "amount" => 100_000, "fees_paid" => 0,
      "created_at" => 1_730_000_000, "settled_at" => 1_730_000_060
    }
  end

  def test_notification_object_becomes_the_nwc02_wire_shape_with_settlement_fields_intact
    hash = "a" * 64
    client = FakeNwcRubyClient.new(
      notifications: [FakeNotification.new(type: "payment_received", data: settled_payload(hash))]
    )
    adapter = OpenReceive::NwcRubyReceiveClient.new(client: client)

    seen = []
    assert_equal :ended, adapter.subscribe_notifications { |n| seen << n }

    assert_equal 1, seen.length
    assert_equal "payment_received", seen[0]["notification_type"]
    # The engine reads the payload exactly like a list_transactions row, so
    # the finality fields — not the preimage — must survive the translation.
    transaction = OpenReceive::Nwc.normalize_transaction(seen[0]["notification"])
    assert_equal "settled", OpenReceive::Settlement.status(transaction)
    assert_equal hash, transaction["payment_hash"]
    assert_equal 1_730_000_060, transaction["settled_at"]
  end

  def test_every_notification_type_is_forwarded_for_the_engine_to_filter
    client = FakeNwcRubyClient.new(
      notifications: [
        FakeNotification.new(type: "payment_sent", data: settled_payload("b" * 64)),
        FakeNotification.new(type: "payment_received", data: settled_payload("c" * 64))
      ]
    )
    adapter = OpenReceive::NwcRubyReceiveClient.new(client: client)

    seen = []
    adapter.subscribe_notifications { |n| seen << n }

    # NWC-02 subscriptions are not type-filtered; the engine's own handler
    # decides what settles, so the adapter forwards everything translated.
    assert_equal %w[payment_sent payment_received], seen.map { |n| n["notification_type"] }
    assert_equal "c" * 64, seen[1]["notification"]["payment_hash"]
  end
end
