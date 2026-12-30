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

  # Twin of "a reply with neither a result nor an error fails the scan, not an
  # empty page" in tests/nwc-history-cancellation.test.mjs. Read as an empty
  # page, such a reply at expiry plus grace would close unpaid attempts the
  # wallet never said anything about.
  def test_a_reply_that_is_no_result_fails_the_scan_and_is_never_an_empty_page
    client = Object.new
    client.define_singleton_method(:list_transactions) { |**_params| nil }
    adapter = OpenReceive::NwcRubyReceiveClient.new(client: client)

    error = assert_raises(ArgumentError) { adapter.list_transactions(scan_request) }
    assert_match(/no result/, error.message)
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 5
    assert_raises(ArgumentError) { adapter.list_transactions(scan_request.merge("_deadline" => deadline)) }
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

# A relay on 127.0.0.1 for the real nwc-ruby client. It serves the wallet's
# info event, and hands every request event to @on_request with the socket and
# the subscription the client reads its reply on; @on_subscribe gets any other
# subscription (the notification listener's).
module NwcRubyLocalRelay
  WALLET_KEY = ("0" * 63) + "1"
  WALLET_PUBKEY = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
  CLIENT_SECRET = "1" * 64
  UPGRADE_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

  def setup
    @info = NwcRuby::Event.new(
      pubkey: WALLET_PUBKEY, kind: 13_194, content: "make_invoice list_transactions",
      tags: [["encryption", "nip44_v2"]]
    ).sign!(WALLET_KEY).to_h
    @relay = TCPServer.new("127.0.0.1", 0)
    @on_request = ->(socket, *) { socket.close }
    @on_subscribe = nil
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

  private

  def nwc_ruby_client
    # Not from_uri on the adapter: OpenReceive takes only wss relays, and this one has no TLS.
    NwcRuby::Client.from_uri(
      "nostr+walletconnect://#{WALLET_PUBKEY}?relay=ws%3A%2F%2F127.0.0.1%3A#{@relay.addr[1]}&secret=#{CLIENT_SECRET}",
      logger: Logger.new(nil),
      request_timeout: OpenReceive::NwcRubyReceiveClient::REQUEST_TIMEOUT_SECONDS
    )
  end

  def adapter
    OpenReceive::NwcRubyReceiveClient.new(client: nwc_ruby_client)
  end

  def serve(socket)
    head = +""
    head << socket.readpartial(4096) until head.include?("\r\n\r\n")
    accept = [Digest::SHA1.digest(head[/sec-websocket-key:\s*(\S+)/i, 1] + UPGRADE_GUID)].pack("m0")
    socket.write "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" \
                 "Connection: Upgrade\r\nSec-WebSocket-Accept: #{accept}\r\n\r\n"
    subscription = nil
    loop do
      opcode, text = read_frame(socket)
      return socket.close if opcode == 8
      next unless opcode == 1

      type, id = JSON.parse(text)
      if type == "REQ" && id.start_with?("info-")
        @info_reads = @info_reads.to_i + 1
        write_frame(socket, ["EVENT", id, @info])
      elsif type == "REQ"
        subscription = id
        @on_subscribe&.call(socket, subscription)
      elsif type == "EVENT"
        return @on_request.call(socket, subscription, id)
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

# The history deadline over the real nwc-ruby client and a relay on 127.0.0.1.
# A pass's deadline can fall anywhere in a call: connecting, reading, or
# closing. Timeout.timeout raised it into the gem's Async reactor from outside,
# and now and then the closing reactor then waited forever for a socket nobody
# would return: the payer's request never answered, and its web thread was gone.
class NwcRubyReceiveClientDeadlineTest < Minitest::Test
  include NwcRubyLocalRelay

  WORKERS = 8
  STRESS_SECONDS = 6

  def test_the_deadline_is_nwc_rubys_own_budget
    @on_request = ->(*) { sleep }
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

  def scan(client, deadline)
    client.list_transactions("type" => "incoming", "limit" => 20, "from" => 1_730_000_000, "_deadline" => deadline)
  end
end

# AGENTS.md, "Trust model": the relays that carry wallet events are not
# trusted. A wallet event is read only once its id is the hash of what it says
# and its signature by the wallet's key checks out, and a reply only when its
# signed `e` tag names the request it answers. This engine leaves those checks
# to nwc-ruby (Client#authentic? and #response_to?, Event#valid_signature?);
# nothing else here would notice a release of the gem that dropped one. These
# tests drive the real client, as the adapter uses it, against a relay that
# sends what a hostile one could. Every forgery carries a well-formed,
# correctly encrypted answer, so only the check under test can refuse it.
class NwcRubyReceiveClientForgedEventTest < Minitest::Test
  include NwcRubyLocalRelay

  # Not the wallet's key.
  OTHER_KEY = ("0" * 63) + "2"
  OTHER_PUBKEY = NwcRuby::Crypto::Keys.public_key_from_private(OTHER_KEY)
  CLIENT_PUBKEY = NwcRuby::Crypto::Keys.public_key_from_private(CLIENT_SECRET)
  GENUINE_HASH = "a" * 64
  FORGED_HASH = "f" * 64

  def test_a_reply_signed_by_another_key_under_the_wallets_name_is_ignored
    assert_only_the_genuine_reply_is_read do |request_id|
      reply(request_id, FORGED_HASH, signer: OTHER_KEY)
    end
  end

  def test_a_reply_another_key_signed_under_its_own_name_is_ignored
    assert_only_the_genuine_reply_is_read do |request_id|
      reply(request_id, FORGED_HASH, signer: OTHER_KEY, author: OTHER_PUBKEY)
    end
  end

  def test_a_reply_whose_id_is_not_the_hash_of_its_content_is_ignored
    assert_only_the_genuine_reply_is_read do |request_id|
      # A genuine id and signature, lifted onto another answer.
      reply(request_id, GENUINE_HASH).merge("content" => encrypted(invoice_result(FORGED_HASH)))
    end
  end

  def test_a_signed_reply_to_another_request_is_ignored
    assert_only_the_genuine_reply_is_read do |_request_id|
      reply("0" * 64, FORGED_HASH)
    end
  end

  def test_forged_replies_alone_never_answer_the_call
    @on_request = lambda do |socket, subscription, request|
      request_id = request.fetch("id")
      [
        reply(request_id, FORGED_HASH, signer: OTHER_KEY),
        reply(request_id, FORGED_HASH, signer: OTHER_KEY, author: OTHER_PUBKEY),
        reply(request_id, GENUINE_HASH).merge("content" => encrypted(invoice_result(FORGED_HASH))),
        reply("0" * 64, FORGED_HASH)
      ].each { |event| write_frame(socket, ["EVENT", subscription, event]) }
      socket.close
    end

    assert_raises(NwcRuby::TransportError) { adapter.make_invoice("amount_msats" => 100_000) }
  end

  # The same checks on the notification listener, where a `payment_received`
  # the wallet did not send would settle an order nobody paid.
  def test_a_notification_the_wallet_did_not_sign_is_never_delivered
    @on_subscribe = lambda do |socket, subscription|
      [
        notification(FORGED_HASH, signer: OTHER_KEY),
        notification(FORGED_HASH, signer: OTHER_KEY, author: OTHER_PUBKEY),
        notification(GENUINE_HASH).merge("content" => encrypted(payment_received(FORGED_HASH))),
        notification(GENUINE_HASH)
      ].each { |event| write_frame(socket, ["EVENT", subscription, event]) }
    end
    client = nwc_ruby_client
    # nwc-ruby's listener traps TERM and INT for its own shutdown.
    traps = %w[TERM INT].to_h { |signal| [signal, Signal.trap(signal, "DEFAULT")] }
    delivered = Queue.new
    listener = Thread.new do
      OpenReceive::NwcRubyReceiveClient.new(client: client).subscribe_notifications { |payload| delivered << payload }
    end
    begin
      first = delivered.pop(timeout: 10)

      refute_nil first, "the wallet's own notification was not delivered"
      assert_equal "payment_received", first.fetch("notification_type")
      assert_equal GENUINE_HASH, first.fetch("notification").fetch("payment_hash")
      assert_nil delivered.pop(timeout: 0.3)
    ensure
      client.stop_notifications!
      listener.kill unless listener.join(5)
      traps.each { |signal, handler| Signal.trap(signal, handler || "DEFAULT") }
    end
  end

  private

  # The relay sends the forgery first, then the wallet's own reply: the call
  # must return the wallet's invoice. The same relay sending only the forgery
  # is test_forged_replies_alone_never_answer_the_call.
  def assert_only_the_genuine_reply_is_read
    @on_request = lambda do |socket, subscription, request|
      request_id = request.fetch("id")
      write_frame(socket, ["EVENT", subscription, yield(request_id)])
      write_frame(socket, ["EVENT", subscription, reply(request_id, GENUINE_HASH)])
      socket.close
    end

    invoice = adapter.make_invoice("amount_msats" => 100_000)

    assert_equal GENUINE_HASH, invoice.fetch("payment_hash")
    assert_equal "lnbc-#{GENUINE_HASH[0, 8]}", invoice.fetch("invoice")
  end

  def invoice_result(payment_hash)
    { "result_type" => "make_invoice",
      "result" => { "type" => "incoming", "invoice" => "lnbc-#{payment_hash[0, 8]}", "payment_hash" => payment_hash,
                    "amount" => 100_000, "created_at" => 1_730_000_000, "expires_at" => 1_730_000_600 } }
  end

  def payment_received(payment_hash)
    { "notification_type" => "payment_received",
      "notification" => { "type" => "incoming", "state" => "settled", "invoice" => "lnbc-#{payment_hash[0, 8]}",
                          "payment_hash" => payment_hash, "amount" => 100_000,
                          "created_at" => 1_730_000_000, "settled_at" => 1_730_000_060 } }
  end

  # What only the wallet and this client can write: NIP-44 under their shared key.
  def encrypted(payload)
    NwcRuby::NIP44::Cipher.encrypt(JSON.generate(payload), WALLET_KEY, CLIENT_PUBKEY)
  end

  def reply(request_id, payment_hash, signer: WALLET_KEY, author: WALLET_PUBKEY)
    signed_event(23_195, invoice_result(payment_hash), [["p", CLIENT_PUBKEY], ["e", request_id]], signer, author)
  end

  def notification(payment_hash, signer: WALLET_KEY, author: WALLET_PUBKEY)
    signed_event(23_197, payment_received(payment_hash), [["p", CLIENT_PUBKEY]], signer, author)
  end

  # An event that names `author`, signed with `signer`.
  def signed_event(kind, payload, tags, signer, author)
    NwcRuby::Event.new(pubkey: author, kind: kind, content: encrypted(payload), tags: tags).sign!(signer).to_h
  end
end

# A wallet's signed, well-encrypted list_transactions reply that carries no
# result, and no error either. The engine leaves that refusal to nwc-ruby
# (Client#call raises when Response#success? is false); nothing else here
# would notice a release of the gem that handed such a reply on as nil, and
# read as an empty page it would close unpaid attempts at expiry plus grace.
# The adapter refuses a nil reply itself, so either way the scan fails.
class NwcRubyReceiveClientNoResultTest < Minitest::Test
  include NwcRubyLocalRelay

  CLIENT_PUBKEY = NwcRuby::Crypto::Keys.public_key_from_private(CLIENT_SECRET)

  def test_a_reply_with_neither_a_result_nor_an_error_fails_the_scan
    [
      { "result_type" => "list_transactions" },
      { "result_type" => "list_transactions", "result" => nil, "error" => nil }
    ].each do |body|
      answer_with(body)
      assert_raises(NwcRuby::WalletServiceError, ArgumentError, JSON.generate(body)) { scan }
    end
  end

  def test_an_empty_history_is_still_an_empty_page
    answer_with("result_type" => "list_transactions", "result" => { "transactions" => [] })
    assert_equal [], scan.fetch("transactions")
  end

  private

  def scan
    adapter.list_transactions("type" => "incoming", "limit" => 20, "offset" => 0, "from" => 1_730_000_000)
  end

  def answer_with(body)
    @on_request = lambda do |socket, subscription, request|
      content = NwcRuby::NIP44::Cipher.encrypt(JSON.generate(body), WALLET_KEY, CLIENT_PUBKEY)
      event = NwcRuby::Event.new(
        pubkey: WALLET_PUBKEY, kind: 23_195, content: content,
        tags: [["p", CLIENT_PUBKEY], ["e", request.fetch("id")]]
      ).sign!(WALLET_KEY).to_h
      write_frame(socket, ["EVENT", subscription, event])
      socket.close
    end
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
