# frozen_string_literal: true

require "ipaddr"
require "openreceive/server"

module OpenReceive
  # The generated initializer's placeholder `config.authorize`: it allows every
  # request, treating possession of the reference as the authorization. Kept as
  # a named constant for the same reason LOGGING_ON_PAID is — the engine detects
  # it at boot and says out loud that anyone holding an order id can mint
  # invoices, poll status and request refunds for it. The five-minute demo still
  # works; it just stops being silent.
  ALLOW_ALL_AUTHORIZE = ->(_context) { true }

  class ConfigurationError < StandardError; end

  # Passed to the quickstart `config.on_paid` inside the settlement transaction,
  # only for the first settled attempt for a reference. (Named to avoid the core gem's
  # OpenReceive::Settlement rules module; mirrors JS PaymentSettlement.)
  # `details` carries the wallet-observed settlement details JS delivers to
  # onPaid (transaction snapshot, observed_at, paid_at_source); may be nil for
  # settlements recorded without wallet details.
  PaymentSettlement = Struct.new(:reference, :payment_hash, :paid_at, :details, keyword_init: true)

  # The generated initializer's placeholder `config.on_paid`: it logs the
  # settlement and fulfills nothing. Kept as a named constant so the engine can
  # detect it at boot and warn while a host still ships it — orders recorded as
  # settled without ever being fulfilled must not pass silently.
  LOGGING_ON_PAID = lambda do |settlement|
    ::Rails.logger.info(
      "[openreceive] order #{settlement.reference} paid (payment_hash #{settlement.payment_hash})"
    )
  end

  class Configuration
    # Quickstart contract: authorize + amount_for + on_paid. The engine derives
    # checkout resolution, attempt commit, and settlement write-once from the
    # engine-owned OpenReceivePayment model.
    #
    # Advanced escape hatch: hosts with a custom payment repository configure
    # resolve_checkout and on_checkout_created together; on_paid then receives
    # the raw settlement event and owns replay safety itself.
    attr_accessor :parent_controller, :nwc, :nwc_client, :authorize,
                  :amount_for, :on_paid,
                  :resolve_checkout, :on_checkout_created,
                  :rate_limit, :rate_limiting, :client_ip, :price_provider,
                  :swap_providers, :price_currencies, :allow_spend_capable_wallet,
                  :opportunistic_reconcile, :eager_preflight

    def initialize
      @parent_controller = "ActionController::Base"
      @nwc = nil
      @nwc_client = nil
      @authorize = nil
      @amount_for = nil
      @on_paid = nil
      @resolve_checkout = nil
      @on_checkout_created = nil
      @rate_limit = nil
      # Built-in per-IP invoice rate limiting (mirrors the JS `rateLimiting`
      # option): OFF by default — shared-IP deployments (POS terminals,
      # kiosks) must never be throttled by accident. `true` caps invoice
      # creation at 60 per client IP per rolling hour, counted from the
      # engine-owned openreceive_payments rows; or a Hash with
      # limit_per_hour / limit_per_day. Mutually exclusive with rate_limit.
      @rate_limiting = false
      # Client IP attribution: a proc receiving the framework request. nil
      # (the default) takes the address that connected, or the client a
      # trusted proxy forwarded (config.action_dispatch.trusted_proxies); see
      # default_client_ip. A proc set here replaces that default.
      @client_ip = nil
      # nil (the default) mirrors the JS createOpenReceive defaults: the
      # price provider becomes the built-in cached live price feed (with
      # OPENRECEIVE_PRICE_FEED_*_URL overrides), and swap providers are
      # auto-built from LSC_URI_PRIMARY / LSC_URI_BACKUP. Set an explicit
      # value (e.g. swap_providers = []) to override.
      @price_provider = nil
      @swap_providers = nil
      @price_currencies = ["USD"]
      @allow_spend_capable_wallet = false
      # Opportunistic settlement discovery, ON by default (mirrors the JS
      # handler's opportunisticReconcile): every engine request first runs one
      # durably gated reconcile pass when attempts are pending, so abandoned
      # checkouts settle on any later OpenReceive call with no scheduled job.
      # The openreceive_meta gate row is shared by every Puma worker/process on
      # the host database (min 3s between real wallet scans, stretched by
      # invoice age). Set false to disable (e.g. when the optional
      # `bin/rails openreceive:notifications` worker owns scanning), or a Hash
      # with min_interval_seconds to tune.
      @opportunistic_reconcile = true
      # The production boot preflight (Engine's after_initialize): build the
      # service, and with it the wallet check, so a missing NWC_URI or a
      # spend-capable wallet stops a deploy instead of the first customer. ON by
      # default. Asset builds are detected and skipped automatically (see
      # OpenReceive.eager_preflight?); set false for any other boot that must
      # come up without wallet secrets.
      @eager_preflight = true
    end

    def service
      validate!
      # The Rails logger, so the service's operator diagnostics actually land:
      # the detailed invoice-expiry rejection ("requested Xs, got Ys…") and the
      # spend-capable override warning are logged, never sent, so without this
      # a Rails operator saw only the short 502 wire message.
      @service ||= OpenReceive::Server::Service.new(
        nwc_client: resolved_nwc_client,
        price_provider: @price_provider,
        swap_providers: @swap_providers,
        price_currencies: @price_currencies,
        allow_spend_capable_wallet: @allow_spend_capable_wallet,
        logger: rails_logger
      )
    end

    def request_handler
      validate!
      @request_handler ||= OpenReceive::Server::RequestHandler.new(
        service: service,
        authorize: @authorize,
        resolve_checkout: @resolve_checkout || engine_resolve_checkout,
        on_checkout_created: @on_checkout_created || engine_on_checkout_created,
        on_paid: settlement_hook,
        rate_limit: resolved_rate_limit,
        client_ip: resolved_client_ip
      )
    end

    # The settlement-event hook shared by payments/check and OpenReceive.reconcile!.
    # In quickstart mode it delivers through OpenReceivePayment.mark_paid_once!,
    # so config.on_paid fires only for the order's FIRST settled attempt, inside
    # the settlement transaction; a later duplicate settlement is recorded
    # (status_reason "duplicate_settlement") but never fulfilled again.
    def settlement_hook
      return @on_paid if advanced_hooks?

      @settlement_hook ||= engine_settlement_hook
    end

    def advanced_hooks?
      !@resolve_checkout.nil? && !@on_checkout_created.nil?
    end

    def reset_runtime!
      %i[@service @request_handler @settlement_hook @resolved_nwc_client @rails_trusted_proxies].each do |name|
        remove_instance_variable(name) if instance_variable_defined?(name)
      end
      self
    end

    def validate!
      if @authorize.nil?
        raise ConfigurationError,
              "OpenReceive.config.authorize is required — authentication belongs to the host. " \
              "Set config.authorize in config/initializers/openreceive.rb to check the payer's " \
              "session. https://openreceive.org/guides/authorization.md"
      end
      if @rate_limiting && @rate_limit
        raise ConfigurationError,
              "Set either OpenReceive.config.rate_limiting or a custom rate_limit hook, not " \
              "both: rate_limiting is the built-in per-IP limiter, rate_limit replaces it with " \
              "your own policy. https://openreceive.org/guides/rate-limiting.md"
      end
      if @rate_limiting && advanced_hooks?
        raise ConfigurationError,
              "config.rate_limiting counts engine-owned OpenReceivePayment rows; with a custom " \
              "repository (resolve_checkout/on_checkout_created), pass a custom rate_limit hook " \
              "backed by your own store instead. https://openreceive.org/guides/rate-limiting.md"
      end
      if @opportunistic_reconcile && advanced_hooks?
        # Same fail-at-construction idiom as the JS handler: the default
        # settlement path needs the engine-owned durable gate and payment rows;
        # a custom repository must opt out explicitly, never degrade silently.
        raise ConfigurationError,
              "config.opportunistic_reconcile (on by default) scans engine-owned " \
              "OpenReceivePayment rows through the shared openreceive_meta gate; with a custom " \
              "repository (resolve_checkout/on_checkout_created), set " \
              "config.opportunistic_reconcile = false and run your own settlement worker. " \
              "https://openreceive.org/guides/storage.md"
      end
      if @on_paid.nil?
        raise ConfigurationError,
              "OpenReceive.config.on_paid is required to durably record settlement. Set " \
              "config.on_paid to fulfill the order — it runs once, for the reference's first " \
              "settled attempt. https://openreceive.org/guides/api-reference.md#openreceiveconfigure"
      end
      if @resolve_checkout.nil? != @on_checkout_created.nil?
        raise ConfigurationError,
              "OpenReceive.config.resolve_checkout and on_checkout_created must be configured " \
              "together (advanced mode). Set both, or neither and use quickstart amount_for. " \
              "https://openreceive.org/guides/api-reference.md#openreceiveconfigure"
      end
      if !advanced_hooks? && @amount_for.nil?
        raise ConfigurationError,
              "Set OpenReceive.config.amount_for (quickstart), " \
              "or resolve_checkout and on_checkout_created (advanced). " \
              "amount_for(reference) returns the amount to charge — e.g. { \"sats\" => 2100 } — " \
              "or nil for an unknown reference. " \
              "https://openreceive.org/guides/api-reference.md#openreceiveconfigure"
      end
      resolved_nwc_client
      true
    end

    private

    DEFAULT_RATE_LIMIT_PER_HOUR = 60
    HOUR_SECONDS = 3_600
    DAY_SECONDS = 86_400
    REFUSAL_WARNING_SECONDS = 60

    def resolved_client_ip
      extractor = @client_ip || method(:default_client_ip)
      # Mirrors the JS handler: the extracted IP (custom hook or framework
      # default) is normalized into the bucket the limiter counts with (IPv6
      # /64, v4-mapped collapsed) and that same bucket is what gets stamped on
      # committed attempt rows. No attributable IP stays nil (fail open).
      ->(request) { OpenReceive::Server::ClientIp.attributed(extractor.call(request)) }
    end

    # The client address when the host set no config.client_ip. The engine's
    # controllers pass a Rails request; bare handler calls pass a Rack env
    # Hash or nothing.
    #
    # For a Rails request the address that connected (REMOTE_ADDR) decides.
    # When it is one of the app's trusted proxies, the client is the one that
    # proxy forwarded: request.remote_ip. Any other address is the client
    # itself, whatever X-Forwarded-For, Client-Ip or Forwarded say: a client
    # that connects directly cannot choose its address, and a public proxy
    # the app has not listed is counted as one client.
    def default_client_ip(request)
      if defined?(::ActionDispatch::Request) && request.is_a?(::ActionDispatch::Request)
        rails_client_ip(request)
      elsif request.respond_to?(:ip)
        request.ip
      elsif request.is_a?(Hash)
        request["REMOTE_ADDR"]
      end
    end

    def rails_client_ip(request)
      peer = connecting_address(request)
      # No address connected (a Unix socket): attributed as before, by Rack.
      return request.ip if peer.nil?
      return peer unless rails_trusted_proxies.any? { |proxy| proxy === peer }

      begin
        request.remote_ip
      rescue StandardError
        # RemoteIp raises when Client-Ip and X-Forwarded-For disagree (its
        # spoofing check). Such a request is attributed as before, by Rack.
        request.ip
      end
    end

    # REMOTE_ADDR when it is one IP address, nil otherwise. An IPv4-mapped
    # IPv6 address is read as its IPv4, so Rails' IPv4 ranges match it.
    def connecting_address(request)
      raw = request.remote_addr.to_s.strip
      address = IPAddr.new(raw)
      range = address.to_range
      return nil unless range.begin == range.end

      address.ipv4_mapped? ? address.native.to_s : raw
    rescue ArgumentError
      nil
    end

    # The app's trusted proxies, resolved by Rails itself: its RemoteIp
    # middleware turns config.action_dispatch.trusted_proxies into the list
    # it filters with, which is Rails' own private ranges when the app sets
    # none. Matched the way that middleware matches (proxy === address).
    def rails_trusted_proxies
      @rails_trusted_proxies ||= begin
        application = defined?(::Rails) && ::Rails.respond_to?(:application) ? ::Rails.application : nil
        configured = application&.config&.action_dispatch&.trusted_proxies
        ::ActionDispatch::RemoteIp.new(nil, true, configured).proxies
      end
    end

    # The built-in limiter (config.rate_limiting): a COUNT over the
    # engine-owned rows' client_ip within the rolling window, throttling only
    # the invoice-minting actions — identical semantics to the JS handler.
    # Mirrors the JS built-in limiter, including its message and its refusal to
    # accept a non-positive limit: `limit_per_hour: 0` would otherwise block
    # every attributable payer while looking like a configured budget.
    BUILT_IN_RATE_LIMIT_MESSAGE = "Too many payment attempts. Please try again later."

    def resolved_rate_limit
      return @rate_limit unless @rate_limiting
      settings = @rate_limiting.is_a?(Hash) ? @rate_limiting : {}
      limit_per_hour = positive_rate_limit(
        settings[:limit_per_hour] || settings["limit_per_hour"] || DEFAULT_RATE_LIMIT_PER_HOUR,
        "limit_per_hour"
      )
      limit_per_day = settings[:limit_per_day] || settings["limit_per_day"]
      limit_per_day = positive_rate_limit(limit_per_day, "limit_per_day") unless limit_per_day.nil?
      extract_ip = resolved_client_ip
      warned_unattributable = false
      warned_not_a_payer = false
      last_refusal_warning = nil
      # Say which address was refused, at most once a minute. When that
      # address is the host's own proxy, every payer shares its budget and
      # this line is the only place the operator can see why checkouts
      # stopped. The wording follows the JS limiter's.
      refuse = lambda do |ip, counted, limit, window, at|
        if last_refusal_warning.nil? || at - last_refusal_warning >= REFUSAL_WARNING_SECONDS
          last_refusal_warning = at
          rails_logger&.warn(
            "[openreceive] rate limiting refused a new payment from #{ip}: #{counted} made in the " \
            "last #{window}, limit #{limit}. If #{ip} is your proxy, load balancer or CDN " \
            "rather than one payer, every payer is sharing this limit: pass the payer's own " \
            "address — see https://openreceive.org/guides/rate-limiting.md"
          )
        end
        raise OpenReceive::Server::RateLimitedError, BUILT_IN_RATE_LIMIT_MESSAGE
      end
      lambda do |context|
        next true unless %w[checkout.create swap.create].include?(context[:action].to_s)
        ip = extract_ip.call(context[:request]).to_s
        if ip.empty?
          # Warned once per process: a deployment where no request ever yields
          # an IP has rate limiting silently switched off.
          unless warned_unattributable
            warned_unattributable = true
            rails_logger&.warn(
              "[openreceive] rate limiting is enabled but no client IP could be resolved; " \
              "attempts from this request are not counted. Configure config.client_ip. " \
              "https://openreceive.org/guides/rate-limiting.md"
            )
          end
          next true
        end
        unless OpenReceive::Server::ClientIp.payer_address?(ip)
          # A loopback or private address is the host's own proxy or network,
          # never a payer on the internet. Counting it would put every payer
          # in one bucket and stop the whole site at the limit, so it is not
          # counted. Said once per process.
          unless warned_not_a_payer
            warned_not_a_payer = true
            rails_logger&.warn(
              "[openreceive] rate limiting is on, but this request's client address is #{ip}, a " \
              "private or loopback address: your own proxy or network, not the payer. Limiting " \
              "it would make every payer share one limit, so the request was allowed and such " \
              "requests are not limited. Pass the payer's own address — see " \
              "https://openreceive.org/guides/rate-limiting.md"
            )
          end
          next true
        end
        now = Time.now
        last_hour = OpenReceivePayment.count_attempts_from_ip(ip, now - HOUR_SECONDS)
        refuse.call(ip, last_hour, limit_per_hour, "hour", now) if last_hour >= limit_per_hour

        if limit_per_day
          last_day = OpenReceivePayment.count_attempts_from_ip(ip, now - DAY_SECONDS)
          refuse.call(ip, last_day, limit_per_day, "24 hours", now) if last_day >= limit_per_day
        end
        true
      end
    end

    # Rails.logger when the engine runs inside Rails; nil in bare-gem tests.
    def rails_logger
      return nil unless defined?(::Rails) && ::Rails.respond_to?(:logger)

      ::Rails.logger
    end

    def positive_rate_limit(value, name)
      limit = Integer(value)
      return limit if limit.positive?

      raise ConfigurationError,
            "OpenReceive.config.rate_limiting #{name} must be a positive integer (got #{limit})."
    end

    # The host is asked only where a price is minted or quoted. Status polls
    # and refund recovery for committed attempts are answered from the engine's
    # own rows and never wait for the host's price hook.
    def engine_resolve_checkout
      lambda do |action:, request:, reference:, input:, pay_in_asset: nil|
        # Before the host is asked for a price: a host may well answer nil for an
        # order it already knows is paid, and "unknown order" is the wrong thing
        # to tell the payer who paid it. payments/check reads it too, to answer
        # `paid` on every attempt of a paid order.
        paid = nil
        if %w[checkout.prepare checkout.create swap.create payment.check].include?(action)
          paid = OpenReceivePayment.where(reference: reference, status: "settled").order(:created_at).first
          if paid && action != "payment.check"
            raise OpenReceive::Server::ConflictError, "This reference is already paid." unless action == "checkout.prepare"

            next(paid_attempt(paid).merge(paid: true))
          end
        end
        pricing = %w[checkout.prepare swap.quote checkout.create swap.create].include?(action)
        price = pricing ? @amount_for.call(reference) : nil
        raise OpenReceive::Server::NotFoundError, "Unknown reference." if pricing && price.nil?
        # `description` — what the payer is buying, in the host's own words — is
        # returned beside the price and peeled off here, so the amount handed to
        # the minting service stays exactly the price.
        amount = price_only(price)
        description = price_description(price)
        next({ amount: amount, description: description }.compact) if action == "swap.quote"

        if action == "checkout.prepare"
          # The attempt a picker opened on this reference watches: the newest
          # one still pending, superseded or not, since a superseded invoice
          # can still be paid. Any pending attempt would do (`paid` answers for
          # the whole order); the newest is the one most likely still on the
          # payer's wallet screen.
          pending = OpenReceivePayment.where(reference: reference).pending.newest_first.pick(:payment_hash)
          next({ amount: amount, description: description, pending_payment_hash: pending }.compact)
        end

        requested_hash = input["payment_hash"] || input[:payment_hash]
        begin
          payment = OpenReceivePayment.selected_for(
            reference: reference,
            action: action,
            payment_hash: requested_hash,
            pay_in_asset: pay_in_asset
          )
        rescue OpenReceivePayment::AttemptConflict => e
          raise OpenReceive::Server::ConflictError, e.message
        end
        if !requested_hash.to_s.strip.empty? && payment.nil?
          raise OpenReceive::Server::NotFoundError, "Payment attempt not found for this reference."
        end

        {
          amount: amount,
          description: description,
          payment_hash: payment&.payment_hash,
          checkout: payment&.checkout_data,
          swap_data: payment&.swap_data,
          paid_attempt: paid && paid_attempt(paid)
        }.compact
      end
    end

    # The attempt that paid a reference, as the request handler builds its
    # `paid` object (OpenAPI PaidAttempt) from it.
    def paid_attempt(payment)
      { payment_hash: payment.payment_hash, checkout: payment.checkout_data,
        paid_at: payment.paid_at&.to_i, swap: !payment.swap_data.nil? }.compact
    end

    # The price alone. A host that returns a display string beside it must not
    # have that string reach the amount resolver.
    def price_only(price)
      return price unless price.is_a?(Hash)

      price.reject { |key, _| key.to_s == "description" }
    end

    # One optional display string, blank treated as absent.
    def price_description(price)
      return nil unless price.is_a?(Hash)

      value = price[:description] || price["description"]
      return nil unless value.is_a?(String)

      trimmed = value.strip
      trimmed.empty? ? nil : trimmed
    end

    def engine_on_checkout_created
      lambda do |reference:, payment_hash:, checkout:, swap_data: nil, client_ip: nil, **|
        begin
          OpenReceivePayment.commit_attempt!(
            reference: reference,
            payment_hash: payment_hash,
            checkout: checkout,
            swap_data: swap_data,
            client_ip: client_ip
          )
        rescue OpenReceivePayment::AttemptConflict => e
          # Same wrap as engine_resolve_checkout: a live same-method row is a
          # 409 CONFLICT. Leaving AttemptConflict unwrapped lets request_handler
          # #commit treat it as infrastructure failure (retryable 503 persist).
          raise OpenReceive::Server::ConflictError, e.message
        rescue StandardError
          raise OpenReceive::Server::HostPersistenceError
        end
      end
    end

    def engine_settlement_hook
      lambda do |event|
        data = OpenReceive.as_string_keys(event)
        OpenReceivePayment.mark_paid_once!(
          payment_hash: data.fetch("payment_hash"),
          paid_at: data.fetch("paid_at")
        ) do |payment|
          @on_paid.call(
            PaymentSettlement.new(
              reference: payment.reference,
              payment_hash: payment.payment_hash,
              paid_at: payment.paid_at,
              details: data["details"]
            )
          )
        end
      end
    end

    # Memoized for real: `||= begin ... return ... end` returned out of the
    # method BEFORE the assignment, so the injected-client and
    # client-shaped-string paths never cached — and reset_runtime! cleared an
    # ivar they never set.
    def resolved_nwc_client
      @resolved_nwc_client ||= build_resolved_nwc_client
    end

    def build_resolved_nwc_client
      return @nwc_client unless @nwc_client.nil?

      connection = @nwc || ENV["NWC_URI"]&.strip
      raise ConfigurationError, missing_nwc_message if connection.nil? || connection.empty?
      return connection if connection.respond_to?(:make_invoice) || connection.respond_to?(:makeInvoice)

      # Parse with the engine's own parser first, so a malformed code surfaces
      # as a framed configuration error (what is wrong, the fix, the help URL)
      # rather than a bare parse failure from whichever layer touched it first.
      begin
        OpenReceive.parse_nwc_uri(connection)
      rescue OpenReceive::NwcUriParseError => e
        raise ConfigurationError, invalid_nwc_message(e.message)
      end
      build_nwc_ruby_client(connection)
    end

    # Mirrors the JS core formatMissingNwcMessage: what is missing, the
    # concrete fix, and where to get a receive-only code.
    def missing_nwc_message
      [
        "OpenReceive needs a receive-only NWC code to receive payments.",
        "Set NWC_URI to your receive-only Nostr Wallet Connect connection string, " \
        "or configure OpenReceive.config.nwc/nwc_client explicitly.",
        "Get one here: #{OpenReceive::NWC_CODE_HELP_URL}"
      ].join("\n")
    end

    # Mirrors the JS core formatInvalidNwcMessage; the subject names where the
    # bad value came from so the operator knows which setting to fix.
    def invalid_nwc_message(reason)
      subject = @nwc.nil? ? "NWC_URI" : "OpenReceive.config.nwc"
      [
        "#{subject} is set, but it is not a valid NWC code.",
        "Reason: #{reason}",
        "Get a receive-only NWC code here: #{OpenReceive::NWC_CODE_HELP_URL}"
      ].join("\n")
    end

    # The adapter's from_uri sets nwc-ruby's per-call budget
    # (NwcRubyReceiveClient::REQUEST_TIMEOUT_SECONDS, 12 s) instead of the
    # gem's 30 s, so a relay that never answers costs a checkout 12 s.
    def build_nwc_ruby_client(connection)
      OpenReceive::NwcRubyReceiveClient.from_uri(connection)
    rescue LoadError
      raise ConfigurationError,
            "Install nwc-ruby (add `gem \"nwc-ruby\"` to the Gemfile) or configure " \
            "OpenReceive.config.nwc_client with your own NWC client. " \
            "https://openreceive.org/guides/api-reference.md#openreceiveconfigure"
    end
  end

  # Rake tasks that are an ASSET BUILD, never a serving boot.
  ASSET_BUILD_TASKS = %w[assets:precompile assets:clean assets:clobber].freeze

  class << self
    def configure
      @configured = true
      yield(config) if block_given?
      config.reset_runtime!
    end

    # True once the host ran OpenReceive.configure — the engine's boot-time
    # preflight only makes sense for a configured install (the gem may sit in a
    # Gemfile before the installer has been run).
    def configured?
      @configured == true
    end

    # Whether the engine's production boot preflight should run (see Engine).
    #
    # It must not run during `rails assets:precompile`. That is a production
    # boot by RAILS_ENV, but it happens inside an image build where no wallet
    # secrets are mounted — they arrive at deploy time — so the preflight would
    # fail the BUILD, long before the deploy it exists to protect. Rails' own
    # generated Dockerfile has exactly this shape.
    def eager_preflight?
      preflight_skip_reason.nil?
    end

    # `bin/rails openreceive:doctor`, as data: { "ok" => Boolean, "lines" =>
    # [...] }. The task prints the lines and exits 1 unless ok, like the JS
    # `openreceive doctor` and Django's `openreceive_doctor`: a doctor is a
    # health gate, so a script or an agent can tell a clean install from a
    # broken one by the exit status alone.
    #
    # Failing checks: configure never ran, a hook the engine requires is
    # missing, the payment tables are not migrated (or carry a newer schema),
    # and the wallet preflight. A generated placeholder hook and an unmounted
    # engine are reported but do not fail it. `mount_path` is where the engine
    # is mounted, nil when it is not (the task reads it from the routes).
    #
    # PRESENCE ONLY. No secret is ever printed, echoed, or partially shown;
    # every credential line is "set" or "unset". That rule is what makes this
    # safe to run in a shared terminal, paste into an issue, or hand to a
    # coding agent.
    def doctor_report(env: ENV, mount_path: nil)
      set = ->(name) { env[name].to_s.strip.empty? ? "unset" : "set" }
      lines = [
        "openreceive:doctor",
        "Agent skills: run `bin/rails openreceive:skills`",
        "  NWC_URI:          #{set.call('NWC_URI')}",
        "  LSC_URI_PRIMARY:  #{set.call('LSC_URI_PRIMARY')}",
        "  LSC_URI_BACKUP:   #{set.call('LSC_URI_BACKUP')}"
      ]
      failed = false
      required = "MISSING — the engine refuses to serve checkouts without it"

      if configured?
        hook = lambda do |value, placeholder, name|
          return required if value.nil?
          return "the generated placeholder (#{name}) — replace it" if value.equal?(placeholder)

          "set"
        end
        hooks = {
          "authorize" => hook.call(config.authorize, ALLOW_ALL_AUTHORIZE, "allow-all"),
          "amount_for" => config.amount_for.nil? ? required : "set",
          "on_paid" => hook.call(config.on_paid, LOGGING_ON_PAID, "logging-only")
        }
        # A custom repository brings its own resolve_checkout and
        # on_checkout_created in place of amount_for.
        hooks["amount_for"] = "not used (custom repository)" if config.advanced_hooks? && config.amount_for.nil?
        lines << "  configure:        run"
        hooks.each do |name, state|
          lines << "  #{"#{name}:".ljust(18)}#{state}"
          failed ||= state == required
        end
      else
        lines << "  configure:        NOT RUN — run `bin/rails generate openreceive:install`"
        failed = true
      end

      tables_ok, tables = doctor_database_report
      failed ||= !tables_ok
      lines << "  database:         #{tables}"
      lines << "  engine mounted:   " \
               "#{mount_path.nil? ? 'no — add `mount OpenReceive::Engine` to config/routes.rb' : "at #{mount_path}"}"

      # The wallet check, last and best-effort: it is the only line that talks
      # to a relay, and a doctor that raises tells an operator less than one
      # that reports. The receive-only verdict is the whole point — a
      # spend-capable connection is refused, not warned about.
      wallet = doctor_wallet_report
      failed ||= wallet.start_with?("FAILED")
      lines << "  wallet preflight: #{wallet}"
      { "ok" => !failed, "lines" => lines }
    end

    # The doctor's database line: are both engine tables migrated in the
    # database this app serves, at a schema generation this library knows?
    # Returns [ok, text]. A custom repository owns its own storage, so the
    # check is skipped there. Mirrors the JS doctor's --db check.
    def doctor_database_report
      return [true, "skipped — OpenReceive.configure has not run"] unless configured?
      return [true, "skipped — a custom repository owns payment storage"] if config.advanced_hooks?

      connection = OpenReceivePayment.connection
      missing = [OpenReceivePayment.table_name, OpenReceiveMeta.table_name].reject do |table|
        connection.table_exists?(table)
      end
      unless missing.empty?
        return [false, "#{missing.join(' and ')} missing — the migration has not run; run " \
                       "`bin/rails generate openreceive:install`, then `bin/rails db:migrate`"]
      end

      OpenReceiveMeta.assert_supported_schema!
      [true, "#{OpenReceivePayment.table_name} and #{OpenReceiveMeta.table_name} present"]
    rescue StandardError => error
      [false, sanitize_failure_message(error)]
    end

    # One line for `bin/rails openreceive:doctor`: did the wallet check pass?
    #
    # It builds the service, which is the same eager preflight the engine runs
    # at production boot — a missing NWC_URI, a dead relay, or a SPEND-CAPABLE
    # connection all answer here rather than on a payer's first checkout. A
    # dead relay does not stop the boot (the service checks again on a later
    # checkout), but the doctor still reports it. The failure is reported,
    # never raised: an operator running a doctor wants every other line too,
    # and a doctor that dies at line six tells them less than one that
    # finishes. Sanitized for the same reason the reconcile logs are — a
    # connect failure can quote the NWC URI, secret and all.
    def doctor_wallet_report
      return "skipped — OpenReceive.configure has not run" unless configured?

      service = config.service
      pending = service.respond_to?(:wallet_pending) ? service.wallet_pending : nil
      return "FAILED — the wallet check has not passed (#{pending})" unless pending.nil?

      refusal = doctor_wallet_refusal
      return "FAILED — #{refusal}" unless refusal.nil?

      "ok — the wallet answered and is receive-only"
    rescue StandardError => error
      "FAILED — #{sanitize_failure_message(error)}"
    end

    DOCTOR_PROOF_SECONDS = 10

    # A wallet publishes its methods for anyone to read, so a wrong secret can
    # pass the wallet check. Only a signed request proves the wallet accepts
    # this code, and reading a history row changes nothing. nil when accepted.
    def doctor_wallet_refusal
      deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + DOCTOR_PROOF_SECONDS
      config.send(:resolved_nwc_client).list_transactions("limit" => 1, "_deadline" => deadline)
      nil
    rescue Timeout::Error
      doctor_wallet_silent_message
    rescue StandardError => error
      case OpenReceive::Nwc.normalize_wallet_error(error)["code"]
      when "UNAUTHORIZED"
        "the wallet refused this code (UNAUTHORIZED). The secret in NWC_URI is wrong, or the " \
          "connection was removed from the wallet. Get a fresh receive-only code: " \
          "#{OpenReceive::NWC_CODE_HELP_URL}"
      when "TIMEOUT" then doctor_wallet_silent_message
      else sanitize_failure_message(error)
      end
    end

    def doctor_wallet_silent_message
      "the wallet published its details but did not answer a signed request within " \
        "#{DOCTOR_PROOF_SECONDS}s. The secret in NWC_URI may be wrong, or the wallet may be " \
        "offline. Copy the code from your wallet again and rerun."
    end

    # nil when the boot preflight should run; otherwise the short reason the
    # engine logs, so an operator who expected a fail-closed boot and did not
    # get one can see why in the same log line.
    def preflight_skip_reason
      return "config.eager_preflight = false" unless config.eager_preflight
      return "asset build" if asset_build?

      nil
    end

    # An asset build, by the two signals that are actually reliable.
    # `Rails.const_defined?(:Console)`-style sniffing is not: the console
    # constant exists in a serving boot too.
    def asset_build?
      # Rails' own convention for "a production boot with a throwaway secret",
      # set by its generated Dockerfile alongside `rails assets:precompile`.
      return true unless ENV["SECRET_KEY_BASE_DUMMY"].to_s.empty?

      # The honest test for older/hand-written build shapes: what was actually
      # invoked. `SECRET_KEY_BASE=dummy rails assets:precompile` lands here.
      return false unless defined?(::Rake)

      ::Rake.application.top_level_tasks.any? { |task| ASSET_BUILD_TASKS.include?(task.to_s) }
    rescue StandardError
      # Rake present but without a usable application: not an asset build.
      false
    end

    def config
      @config ||= Configuration.new
    end

    def reset_config!
      @config = nil
      @configured = false
      # A fresh configuration stands for a fresh process: the reconciler asks
      # again whether this database has had its one-time repair.
      @absence_repair_done = false
      @absence_repair_retry_at = 0
    end
  end
end
