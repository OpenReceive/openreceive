# frozen_string_literal: true

require "json"
require "securerandom"
require "uri"
require "openreceive"

module OpenReceive
  module Server
    class RequestHandler
      # Spec-declared caps, mirroring the OpenAPI request schemas and the JS
      # handler exactly (the second settlement engine must not drift).
      MAX_REFERENCE_LENGTH = 200
      MAX_MEMO_LENGTH = 500
      MAX_BODY_BYTES = 64 * 1024
      # Declared fields per route (additionalProperties: false, snake_case
      # only — camelCase aliases are rejected, matching JS).
      ROUTE_BODY_FIELDS = {
        "checkout.prepare" => %w[reference],
        "checkout.create" => %w[reference memo metadata],
        "payment.check" => %w[reference payment_hash],
        "swap.quote" => %w[reference pay_in_asset],
        "swap.create" => %w[reference pay_in_asset memo metadata],
        "swap.read" => %w[reference payment_hash],
        "swap.refund" => %w[reference payment_hash refund_address]
      }.freeze

      # `client_ip` (a proc receiving the framework request) attributes payer
      # IPs for rate limiting and for stamping committed attempt rows; when it
      # returns nil the limiter fails open for that request.
      def initialize(service:, authorize:, resolve_checkout:, on_checkout_created:, on_paid:,
                     rate_limit: nil, client_ip: nil)
        if authorize.nil?
          raise ArgumentError,
                "authorize is required — authentication belongs to the host application. " \
                "https://openreceive.org/guides/authorization.md"
        end
        if resolve_checkout.nil?
          raise ArgumentError,
                "resolve_checkout is required — it resolves a reference to the host-owned " \
                "amount and attempt. https://openreceive.org/guides/api-reference.md"
        end
        if on_checkout_created.nil?
          raise ArgumentError,
                "on_checkout_created is required — it persists the attempt before payer " \
                "instructions are returned. https://openreceive.org/guides/api-reference.md"
        end
        if on_paid.nil?
          raise ArgumentError,
                "on_paid is required — it durably records settlement. " \
                "https://openreceive.org/guides/api-reference.md"
        end
        @service = service
        @authorize = authorize
        @resolve_checkout = resolve_checkout
        @on_checkout_created = on_checkout_created
        @on_paid = on_paid
        @rate_limit = rate_limit
        @client_ip = client_ip
      end

      # The cheap refusals the JS handler's dispatch runs before its
      # opportunistic reconcile pass: Sec-Fetch-Site, content type, body cap,
      # JSON parse, the route's declared fields (a payer amount by name) and
      # the reference. The Rails engine runs it before maybe_reconcile!, so an
      # anonymous garbage POST is refused without a database read, a gate
      # claim or a wallet scan. Raises the error the route itself would; the
      # route repeats the same checks. Needs no service, so it never touches
      # the wallet: the checks read only the request.
      def self.precheck!(raw_body:, request:, route:)
        checker = allocate
        checker.send(:required_reference, checker.send(:parse, raw_body, route, request: request))
        nil
      end

      # #error_response for a caller that has no handler: the answer is read
      # from the error alone. The Rails engine's rescue_from answers through
      # it, so a refusal (a garbage POST, a failed CSRF check) is written
      # without building the service, whose constructor is the wallet check,
      # and a host whose configuration is what failed still answers with the
      # contract's JSON.
      def self.error_response(error, request_id)
        allocate.error_response(error, request_id)
      end

      def prepare_checkout(raw_body:, request:, request_id:)
        handle(request_id) do
          body = parse(raw_body, "checkout.prepare", request: request)
          reference = required_reference(body)
          guard("checkout.prepare", request, { reference: reference })
          resolved = resolve_host("checkout.prepare", request, reference, body)
          next success(200, paid_prepare(reference, resolved), request_id) if resolved["paid"]

          prepared = @service.prepare_checkout("amount" => required_amount(resolved))
          body = prepared.merge("reference" => reference)
          description = resolved_description(resolved)
          body["description"] = description if description
          # The newest attempt still unpaid, when the host names one (the
          # Rails engine does). A page rebuilt from the reference alone opens
          # on the method picker and polls this hash, so a payment made just
          # before a reload still reaches the screen (mirrors JS).
          pending = resolved["pending_payment_hash"]
          body["pending_payment_hash"] = pending.to_s.downcase unless pending.nil?
          success(200, body, request_id)
        end
      end

      # Storage-aware callers (the Rails engine) pass `check_earlier_attempts`,
      # a proc called with the reference right before a new attempt is minted.
      # It checks the reference's earlier unpaid attempts against the wallet
      # and returns those checks; a settled one refuses the mint as "already
      # paid", and a check that cannot finish refuses it as retryable (see
      # assert_earlier_attempts_unpaid!). Re-serving a committed attempt never
      # calls it. Storage-agnostic callers (Server::RackApp) have no attempt
      # rows to check and omit it.
      def create_checkout(raw_body:, request:, request_id:, check_earlier_attempts: nil)
        handle(request_id) do
          body = parse(raw_body, "checkout.create", request: request)
          reference = required_reference(body)
          authorize!("checkout.create", request, { reference: reference })
          resolved = resolve_host("checkout.create", request, reference, body)
          # Rate limits meter minting only: re-serving an already-committed
          # attempt costs no wallet call, so a capped payer can still re-fetch
          # instructions they were already given (mirrors JS).
          enforce_rate_limit!("checkout.create", request, { reference: reference }) unless resolved["payment_hash"]
          assert_earlier_attempts_unpaid!(reference, check_earlier_attempts) unless resolved["payment_hash"]
          checkout = if resolved["payment_hash"]
                       committed_checkout(reference, resolved)
                     else
                       @service.create_checkout(
                         "reference" => reference, "amount" => required_amount(resolved),
                         "memo" => mint_memo(body, resolved), "metadata" => mint_metadata(body)
                       )
                     end
          commit(checkout, nil, request) unless resolved["payment_hash"]
          # The catalog rides along with the mint for the same reason it rides
          # along with prepare and payments/check (mirrors the JS handler): a
          # client that just minted Lightning must not lose the pay-in options
          # it renders its picker from. Amount-aware, against this attempt's
          # committed invoice amount — and served on the re-fetch path too, so
          # a repeated create answers with the same shape it first did.
          payment_methods = @service.list_swap_options(amount_msats: checkout["amount_msats"])
          body = { "checkout" => public_checkout(checkout), "payment_methods" => payment_methods }
          description = resolved_description(resolved)
          body["description"] = description if description
          success(201, body, request_id)
        end
      end

      # Storage-aware callers (the Rails engine) pass `reconcile_pass` — the
      # request-level gated reconcile result ({ "reason" => "ran", "checks" }
      # or a skip reason) — plus `attempt_status`, a proc mapping a payment
      # hash to its persisted { "status", "paid_at"? }. The requested hash is
      # then served from the pass (winner) or the host row (gate_busy / outside
      # the pending set / disabled) with `details` omitted — never a second
      # per-invoice wallet walk and never a second gate claim. Row `attention`
      # serves as `pending` on the wire (operator state, not payer
      # information); the row path never emits `not_found`. Storage-agnostic
      # callers (Server::RackApp) omit both and run a one-attempt
      # reconcile_payments walk.
      #
      # When the host resolves `paid_attempt` (the attempt that paid this
      # reference, whichever it was; the Rails engine does), the answer
      # carries it as `paid` on EVERY attempt of the order, so a payer looking
      # at a swap deposit, or at a second invoice, for an order paid some other
      # way is shown the receipt instead of being left to pay again (mirrors
      # JS). A custom resolve_checkout may omit it.
      def check_payment(raw_body:, request:, request_id:, reconcile_pass: nil, attempt_status: nil)
        handle(request_id) do
          body = parse(raw_body, "payment.check", request: request)
          reference = required_reference(body)
          # Payer input is shape-validated BEFORE any host hook runs (mirrors
          # JS): guard/resolve never see an un-vetted selector.
          requested_hash = required_payment_hash(body["payment_hash"])
          guard("payment.check", request, { reference: reference, payment_hash: requested_hash })
          resolved = resolve_host("payment.check", request, reference, body)
          hash = selected_payment_hash(resolved, requested_hash)
          checkout = committed_checkout(reference, resolved)
          public_checked =
            if reconcile_pass.nil?
              checked_via_wallet(hash, checkout)
            else
              checked_from_pass(hash, reconcile_pass, attempt_status)
            end
          # Catalog warms on the first check; clients keep "Loading currencies…"
          # until payment_methods is present (even as an empty Lightning-only
          # list). Amount-aware, like the JS handler: limits are evaluated
          # against this attempt's committed invoice amount.
          payment_methods = @service.list_swap_options(amount_msats: checkout["amount_msats"])
          paid_attempt = resolved["paid_attempt"]
          public_checked = public_checked.merge("paid" => paid_attempt_body(paid_attempt)) unless paid_attempt.nil?
          success(200, public_checked.merge("payment_methods" => payment_methods), request_id)
        end
      end

      def quote_swap(raw_body:, request:, request_id:)
        handle(request_id) do
          body = parse(raw_body, "swap.quote", request: request)
          reference = required_reference(body)
          asset = required(body["pay_in_asset"], "pay_in_asset")
          guard("swap.quote", request, { reference: reference })
          resolved = resolve_host("swap.quote", request, reference, body, asset)
          success(200, @service.quote_swap("amount" => required_amount(resolved), "pay_in_asset" => asset), request_id)
        end
      end

      # `check_earlier_attempts` as for create_checkout.
      def create_swap(raw_body:, request:, request_id:, check_earlier_attempts: nil)
        handle(request_id) do
          body = parse(raw_body, "swap.create", request: request)
          reference = required_reference(body)
          asset = required(body["pay_in_asset"], "pay_in_asset")
          authorize!("swap.create", request, { reference: reference })
          resolved = resolve_host("swap.create", request, reference, body, asset)
          enforce_rate_limit!("swap.create", request, { reference: reference }) unless resolved["payment_hash"]
          assert_earlier_attempts_unpaid!(reference, check_earlier_attempts) unless resolved["payment_hash"]
          swap = if resolved["payment_hash"]
                   data = required_swap_data(resolved["swap_data"])
                   status = @service.get_swap(
                     reference: reference, payment_hash: resolved["payment_hash"], swap_data: data
                   )
                   status.merge(
                     "checkout" => committed_checkout(reference, resolved),
                     "swap_data" => data
                   )
                 else
                   # Explicit, validated fields only: the raw payer body must
                   # never reach the service (an "expiry_seconds" key would beat
                   # the provider-mandated shadow-invoice expiry, and duplicate
                   # order keys would split authorization from minting).
                   @service.create_swap(
                     "reference" => reference,
                     "amount" => required_amount(resolved),
                     "pay_in_asset" => asset,
                     "memo" => mint_memo(body, resolved),
                     "metadata" => mint_metadata(body)
                   )
                 end
          commit(swap.fetch("checkout"), swap["swap_data"], request) unless resolved["payment_hash"]
          success(201, { "swap" => public_swap(swap) }, request_id)
        end
      end

      def get_swap(raw_body:, request:, request_id:)
        swap_action("swap.read", raw_body, request, request_id) do |reference, hash, data, _body|
          @service.get_swap(reference: reference, payment_hash: hash, swap_data: data)
        end
      end

      def refund_swap(raw_body:, request:, request_id:)
        swap_action("swap.refund", raw_body, request, request_id) do |reference, hash, data, body|
          @service.refund_swap(
            reference: reference,
            payment_hash: hash,
            swap_data: data,
            refund_address: required(body["refund_address"], "refund_address")
          )
        end
      end

      def read_rates(query_string:, request:, request_id:)
        handle(request_id) do
          pairs = begin
            URI.decode_www_form(query_string.to_s)
          rescue ArgumentError
            []
          end
          raw = pairs.filter_map { |key, value| value if key == "currencies" }.first
          currencies = parse_rates_currencies(raw)
          success(200, @service.list_rates(currencies.nil? ? {} : { "currencies" => currencies }), request_id)
        end
      end

      # The payer's ?currencies filter. Shape is checked HERE, at the wire
      # boundary and with the same message as the JS handler's ratesCurrencies,
      # so a malformed entry is a 400 in both engines rather than falling
      # through to the service's rates-unavailable path.
      def parse_rates_currencies(raw)
        return nil if raw.nil?

        currencies = raw.split(",").map(&:strip).reject(&:empty?)
        if currencies.empty? || currencies.any? { |value| !/\A[A-Za-z]{3}\z/.match?(value) }
          raise ValidationError,
                "currencies must be a comma-separated list of three-letter currency codes."
        end
        currencies
      end

      def error_response(error, request_id)
        # Only an error carrying a code from the canonical contract enum keeps
        # its status/code/message on the wire; anything else — a leaked library
        # exception with its own #code included — is redacted to an opaque 500,
        # exactly like the JS errorResponse fallthrough.
        code = error.respond_to?(:code) ? error.code : nil
        unless Nwc::ERROR_CODES.include?(code)
          report_unexpected_error(error, request_id)
          return [500, headers(request_id),
                  { "code" => "INTERNAL", "message" => "Internal server error.", "request_id" => request_id }]
        end
        retryable = error.respond_to?(:retryable) ? error.retryable : nil
        message = Nwc.redact_error_text(error.message)
        if error.respond_to?(:status) && !error.status.nil?
          status = error.status
          # A failed wallet call tells the payer the fixed sentence for its
          # code. The wallet's or the relay's own words can name the relay or
          # quote the wallet node's internals: they go to the log.
          message = wallet_words_to_log(error, code, request_id) if error.respond_to?(:payer_message)
        else
          # A canonical code without a status is the wallet shape: a retryable
          # outage is a 503, an upstream refusal a 502 (mirrors the JS
          # isWalletErrorShape mapping), and its message is the wallet's too.
          retryable = Nwc::RETRYABLE_ERROR_CODES.include?(code) if retryable.nil?
          status = retryable ? 503 : 502
          message = wallet_words_to_log(error, code, request_id)
        end
        body = { "code" => code, "message" => message, "request_id" => request_id }
        body["retryable"] = retryable unless retryable.nil?
        # Arbitrary internal details and causes have no public projection.
        response_headers = headers(request_id)
        # Mirrors the JS handler: a Retry-After hint (whole seconds, minimum 1)
        # rides along with retryable throttling errors.
        if error.respond_to?(:retry_after_seconds) && !error.retry_after_seconds.nil?
          response_headers = response_headers.merge(
            "retry-after" => [1, error.retry_after_seconds.ceil].max.to_s
          )
        end
        [status, response_headers, body.compact]
      end

      private

      # The prepare answer for a reference that is already paid, built from its row.
      def paid_prepare(reference, resolved)
        checkout = resolved.fetch("checkout")
        {
          "reference" => reference, "amount_msats" => checkout.fetch("amount_msats"),
          "fiat_quote" => checkout["fiat_quote"], "payment_methods" => [],
          "paid" => paid_attempt_body(resolved)
        }
      end

      # The `paid` object (OpenAPI PaidAttempt) for the attempt that paid a
      # reference: { "payment_hash", "checkout", "paid_at"?, "swap"? } as the
      # host resolved it.
      def paid_attempt_body(attempt)
        data = OpenReceive.stringify(attempt)
        checkout = OpenReceive.stringify(data.fetch("checkout"))
        swap = data["swap"] == true
        paid = { "payment_hash" => data.fetch("payment_hash").to_s.downcase, "rail" => swap ? "swap" : "lightning" }
        paid["bolt11"] = checkout.fetch("bolt11") unless swap
        paid["paid_at"] = data["paid_at"] if data["paid_at"]
        paid
      end

      # Before a new attempt is minted for an order that already has unpaid
      # ones, those are checked against the wallet, and a paid one refuses the
      # mint as "already paid" (mirrors the JS assertEarlierAttemptsUnpaid).
      #
      # Without it, an order paid moments ago could be handed a swap deposit
      # address: the payer pays the invoice, the page reloads before the
      # shop's next wallet scan (the scan gate waits 3 to 12 s between scans),
      # the payer picks a coin, and the shop opens a provider order for an
      # order that is already paid. The gated scan at the top of every request
      # is skipped while the gate is closed, so it cannot be relied on here.
      #
      # Only a request that mints pays for this. A check that cannot finish
      # refuses the mint as retryable rather than minting blind: a payer told
      # to try again in a moment is better off than one handed a second
      # address to pay.
      def assert_earlier_attempts_unpaid!(reference, check_earlier_attempts)
        return if check_earlier_attempts.nil?

        checks = begin
          Array(check_earlier_attempts.call(reference))
        rescue StandardError => e
          warn_failure(
            "payment.reconcile.before_mint.failed",
            "could not check an order's earlier attempts before a new one (refused as retryable)",
            e
          )
          raise ServiceError.new(
            503, "INTERNAL",
            "Could not confirm this order's earlier payment attempt. Please try again in a moment.",
            retryable: true
          )
        end
        return unless checks.any? { |check| OpenReceive.stringify(check)["status"].to_s == "settled" }

        raise ConflictError, "This reference is already paid."
      end

      # The sentence a payer reads for a failed wallet call. When the error
      # says something else, those words are logged once, redacted, with the
      # request id the payer was given (the JS logWalletFailure).
      def wallet_words_to_log(error, code, request_id)
        sentence = error.respond_to?(:payer_message) ? error.payer_message : Nwc::ERROR_MESSAGES.fetch(code)
        unless error.message == sentence
          warn_failure("http.wallet.failed", "a wallet call failed (#{code}, request #{request_id})", error)
        end
        sentence
      end

      # One operator line with credentials redacted (the JS warnFailure).
      def warn_failure(event, prefix, error)
        line = "[openreceive] #{event}: #{prefix}: " \
               "#{OpenReceive::Nwc.redact_error_text("#{error.class}: #{error.message}")}"
        logger = defined?(::Rails) && ::Rails.respond_to?(:logger) ? ::Rails.logger : nil
        logger.nil? ? warn(line) : logger.warn(line)
      rescue StandardError
        nil
      end

      def public_checkout(checkout)
        checkout.reject { |key, _| key.to_s == "created_at_source" }
      end

      # Status refresh with no request-level pass: one-attempt reconcile_payments,
      # delivering settlement inline. A truncated walk raises WalletUnavailableError
      # (retryable 503) rather than reporting not_found.
      def checked_via_wallet(hash, checkout)
        # The snapshot's wallet expiry and clock source ride along: the walk
        # ends by them (Service#walk_until), never at this host's own time.
        checked = @service.reconcile_payments(
          "attempts" => [{
            "payment_hash" => hash, "created_at" => checkout.fetch("created_at"),
            "expires_at" => checkout["expires_at"], "created_at_source" => checkout["created_at_source"]
          }.compact]
        ).first
        if checked.nil?
          raise OpenReceive::WalletUnavailableError,
                "payment reconciliation did not complete: the wallet history " \
                "walk ended before this invoice could be confirmed"
        end
        if checked["status"] == "settled" && checked["paid_at"]
          @on_paid.call(
            "payment_hash" => checked.fetch("payment_hash"),
            "paid_at" => checked.fetch("paid_at"),
            "details" => checked["details"]
          )
        end
        details = checked["details"]
        public_checked = checked.reject { |key, _| key == "details" }
        public_checked["details"] = public_payment_details(details) unless details.nil?
        public_checked
      end

      # Status refresh from the request-level gated pass. The winner serves the
      # requested hash straight from the pass results (settlement was already
      # delivered inside the pass); every other outcome serves the persisted
      # row via attempt_status with `details` omitted — `details` stays
      # contract-optional and no wallet snapshot is persisted just to make the
      # two paths uniform.
      def checked_from_pass(hash, reconcile_pass, attempt_status)
        if reconcile_pass["reason"] == "ran"
          checked = Array(reconcile_pass["checks"]).find do |check|
            check["payment_hash"].to_s.downcase == hash.to_s.downcase
          end
          # A `not_found` pass result falls through to the row. A wallet that
          # ignores `unpaid: true` omits a live invoice from the scan, and
          # serving not_found here would flap a pending attempt between
          # gate-winning and gate-busy requests.
          unless checked.nil? || checked["status"].to_s == "not_found"
            details = checked["details"]
            public_checked = checked.reject { |key, _| key == "details" }
            public_checked["details"] = public_payment_details(details) unless details.nil?
            return public_checked
          end
        end
        row = attempt_status&.call(hash)
        # resolve_host selected this hash from the same repository moments ago.
        raise NotFoundError, "Payment attempt not found for this reference." if row.nil?

        # Row `attention` serves as `pending` on the wire (operator state, not
        # payer information); the row path never emits `not_found`.
        status = row["status"].to_s == "attention" ? "pending" : row["status"].to_s
        public_checked = { "payment_hash" => hash.to_s.downcase, "status" => status }
        public_checked["paid_at"] = Integer(row["paid_at"]) if row["paid_at"]
        public_checked
      end

      def swap_action(action, raw_body, request, request_id)
        handle(request_id) do
          body = parse(raw_body, action, request: request)
          reference = required_reference(body)
          # Shape-validated before guard/resolve, matching JS: host hooks
          # never receive an un-vetted payer selector.
          requested_hash = required_payment_hash(body["payment_hash"])
          guard(action, request, { reference: reference, payment_hash: requested_hash })
          resolved = resolve_host(action, request, reference, body)
          hash = selected_payment_hash(resolved, requested_hash)
          success(200, yield(reference, hash, required_swap_data(resolved["swap_data"]), body), request_id)
        end
      end

      def resolve_host(action, request, reference, body, pay_in_asset = nil)
        args = { action: action, request: request, reference: reference, input: body }
        args[:pay_in_asset] = pay_in_asset unless pay_in_asset.nil?
        OpenReceive.stringify(@resolve_checkout.call(**args))
      end

      def guard(action, request, resource)
        enforce_rate_limit!(action, request, resource)
        authorize!(action, request, resource)
      end

      # Create actions call these separately: authorize first, then the rate
      # limit only once the host has resolved that a new attempt must be
      # minted (reuse is exempt) — the same split as the JS handler.
      def enforce_rate_limit!(action, request, resource)
        return if @rate_limit.nil?
        context = { action: action, request: request, resource: resource }
        raise RateLimitedError unless @rate_limit.call(context)
      end

      def authorize!(action, request, resource)
        context = { action: action, request: request, resource: resource }
        return if @authorize.call(context)

        # Byte-identical to the JS handler's FORBIDDEN message (same wire contract).
        raise ForbiddenError,
              "Not authorized for this action. The application's authorize hook denied it; " \
              "if this is unexpected, check that the payer's session reaches the checkout " \
              "routes. https://openreceive.org/guides/authorization.md"
      end

      def commit(checkout, swap_data = nil, request = nil)
        client_ip = @client_ip&.call(request)
        @on_checkout_created.call(
          reference: checkout.fetch("reference"),
          payment_hash: checkout.fetch("payment_hash"),
          checkout: checkout,
          swap_data: swap_data,
          client_ip: client_ip
        )
      rescue StandardError => e
        # Meaningful repository refusals ("already paid", "live attempt for
        # the same method") carry their own status/code and pass through
        # untouched. Anything else is infrastructure failing to persist
        # (database down, bug): retryable 503, never a payer-blaming conflict
        # — mirrors the JS handler's commit().
        raise e if e.respond_to?(:status) && e.respond_to?(:code)
        raise ConflictError, "The host did not accept this payment attempt; payer instructions were withheld."
      end

      def public_swap(swap)
        swap.reject { |key, _| key == "swap_data" }.merge("checkout" => public_checkout(swap.fetch("checkout")))
      end

      # Payer-facing subset of a settlement's wallet details, whitelisted
      # field-for-field from the JS handler's publicPaymentDetails: the raw
      # wallet transaction carries the preimage, full invoice, and wallet
      # metadata — none of which belong in a browser-polled response.
      # The keys a normalized NwcTransaction actually carries. `state`,
      # `amount` and `fees_paid` were never on it (they normalize to
      # transaction_state / amount_msats / fees_paid_msats), so whitelisting
      # them silently omitted the very fields this list exists to expose. The
      # JS pick list is now the same, field for field.
      # Never widen this to preimage or invoice: those stay server-side.
      PUBLIC_TRANSACTION_FIELDS = %w[
        payment_hash transaction_state amount_msats fees_paid_msats
        created_at settled_at expires_at
      ].freeze

      def public_payment_details(details)
        data = OpenReceive.stringify(details)
        result = {}
        transaction = data["transaction"]
        if transaction.respond_to?(:each_pair)
          rows = OpenReceive.as_string_keys(transaction)
          result["transaction"] = PUBLIC_TRANSACTION_FIELDS.each_with_object({}) do |field, picked|
            picked[field] = rows[field] unless rows[field].nil?
          end
        end
        result["observed_at"] = data["observed_at"]
        result["paid_at_source"] = data["paid_at_source"] unless data["paid_at_source"].nil?
        result
      end

      def handle(request_id)
        yield
      rescue StandardError, NotImplementedError => e
        error_response(e, request_id)
      end

      # Redacting an unexpected exception must not also swallow it: the host's
      # error reporter (Rails.error, which feeds Sentry/Honeybadger/the Rails
      # error subscribers) receives it, and the log gets a line, before the
      # opaque 500 goes on the wire. The log line is written even when
      # Rails.error exists: a default app subscribes nothing to it, and a
      # trial's Rails shop logged only "Completed 500 Internal Server Error".
      # The line carries class and origin only — never the message, which
      # could quote request bodies, NWC URIs, invoices, or preimages.
      def report_unexpected_error(error, request_id)
        if defined?(::Rails) && ::Rails.respond_to?(:error) && ::Rails.error
          # Detached diagnostic: no cause, stack or attached provider configuration.
          safe_error = RuntimeError.new(OpenReceive::Nwc.redact_error_text(error.message))
          ::Rails.error.report(safe_error, handled: true, source: "openreceive")
        end
        origin = Array(error.backtrace).first
        line = "[openreceive] unexpected #{error.class} (request_id=#{request_id})" \
               "#{origin.nil? ? '' : " at #{origin}"}"
        logger = defined?(::Rails) && ::Rails.respond_to?(:logger) ? ::Rails.logger : nil
        logger.nil? ? warn(line) : logger.error(line)
      rescue StandardError
        nil
      end

      def parse(raw, route = nil, request: nil)
        assert_not_cross_site!(request)
        assert_json_content_type!(request)
        text = raw.to_s
        raise PayloadTooLargeError if text.bytesize > MAX_BODY_BYTES
        value = text.strip.empty? ? {} : JSON.parse(text)
        raise ValidationError, "Request body must be a JSON object." unless value.is_a?(Hash)
        assert_declared_fields!(value, route)
        value
      rescue JSON::ParserError
        raise ValidationError, "Request body must be a JSON object."
      end

      # The body-bearing routes accept `application/json` only, checked before
      # authorize or any host hook. This is the CSRF-equivalent on
      # cookie-authenticated mounts: a cross-site HTML form cannot set a JSON
      # content type (only urlencoded, multipart, or text/plain), and a
      # cross-origin fetch that does is non-simple and CORS-preflighted — which
      # the library never answers — so a forged request with the victim's
      # session can never carry a JSON body here. Reads the content type from a
      # Rack env hash (CONTENT_TYPE) or a framework request object (Rails
      # #content_type). Parameters and charset are ignored.
      def assert_json_content_type!(request)
        content_type =
          if request.is_a?(Hash)
            request["CONTENT_TYPE"]
          elsif request.respond_to?(:content_type)
            request.content_type
          elsif request.respond_to?(:get_header)
            request.get_header("CONTENT_TYPE")
          end
        return if content_type.to_s.split(";").first.to_s.strip.downcase == "application/json"

        raise UnsupportedMediaTypeError
      end

      # Browsers label every request with its initiator's relation to the
      # target (Sec-Fetch-Site), and a forged request from another site is
      # always "cross-site" — including a no-cors fetch, which the content-type
      # gate alone cannot see. The mounted routes serve the host's own pages,
      # so a cross-site POST is refused before the body is read. "same-site"
      # (a sibling subdomain) and an absent header (non-browser clients, old
      # browsers — the content-type gate covers those) pass. Mirrors the JS
      # handler's assertNotCrossSite.
      def assert_not_cross_site!(request)
        site =
          if request.is_a?(Hash)
            request["HTTP_SEC_FETCH_SITE"]
          elsif request.respond_to?(:get_header)
            request.get_header("HTTP_SEC_FETCH_SITE")
          elsif request.respond_to?(:headers)
            request.headers["Sec-Fetch-Site"]
          end
        return unless site.to_s.strip.downcase == "cross-site"

        raise ForbiddenError, "Cross-site requests are not accepted."
      end

      def assert_declared_fields!(body, route)
        allowed = ROUTE_BODY_FIELDS[route]
        return if allowed.nil?
        # A payer-supplied amount is the one undeclared field worth naming: the
        # generic "unexpected field" message reads like a typo when the caller
        # is actually reaching for the price authority. Every route in
        # ROUTE_BODY_FIELDS passes through here, so this is THE gate — routes
        # do not repeat it.
        reject_payer_amount(body)
        body.each_key do |key|
          unless allowed.include?(key)
            raise ValidationError, "Unexpected request field for this route: #{key}."
          end
        end
      end

      def required(value, field)
        text = value.to_s.strip
        raise ValidationError, "#{field} is required." if text.empty?
        text
      end

      def required_reference(body)
        reference = required(body["reference"], "reference")
        if reference.length > MAX_REFERENCE_LENGTH
          raise ValidationError, "reference must be #{MAX_REFERENCE_LENGTH} characters or fewer."
        end
        reference
      end

      # The body memo, or nil. `memo` is a string in the contract: a number, a
      # list or an object in its place is the same as none, as the JS and Go
      # handlers read it, and never becomes the invoice's description.
      def validated_memo(body)
        memo = body["memo"]
        return nil unless memo.is_a?(String)

        if memo.length > MAX_MEMO_LENGTH
          raise ValidationError, "memo must be #{MAX_MEMO_LENGTH} characters or fewer."
        end
        memo
      end

      # The description that goes INTO the invoice. An explicit body memo wins,
      # so a client that writes its own copy keeps it; otherwise the host's
      # display string is it. Without the fallback a host on the mounted routes
      # mints BOLT11s with no description at all and the payer's wallet shows a
      # blank line next to the amount. Only the body memo carries the length
      # cap: the cap bounds client input, and the host description is host data
      # exactly like the price beside it.
      def mint_memo(body, resolved)
        memo = validated_memo(body)
        blank = memo.nil? || memo.strip.empty?
        blank ? resolved_description(resolved) : memo
      end

      # The body's optional metadata, for the invoice. Left out it is absent;
      # sent, it must be a JSON object. Anything else (null, a list, a string,
      # a number) is the payer's mistake and a 400, as the JS handler answers
      # it: read as "none", a string or a list went on to fail as a 500.
      def mint_metadata(body)
        return nil unless body.key?("metadata")

        metadata = body["metadata"]
        raise ValidationError, "metadata must be an object." unless metadata.is_a?(Hash)

        metadata
      end

      # What the payer is buying, in the host's own words: one optional display
      # string the host returns beside the price. Never read from a request
      # body, because the payer does not get to write the copy next to the
      # amount; it rides the prepare and create responses and, via mint_memo,
      # defaults the invoice description. Blank is the same as absent.
      def resolved_description(resolved)
        value = resolved["description"]
        return nil unless value.is_a?(String)

        trimmed = value.strip
        trimmed.empty? ? nil : trimmed
      end

      def required_amount(resolved)
        amount = resolved["amount"]
        if amount.nil?
          # A host order without an amount is a host-integration bug, not a
          # payer mistake: 500 INTERNAL with the JS handler's exact message.
          raise InternalHostError, "The host resolved this order without an amount."
        end
        amount
      end

      def required_payment_hash(value)
        hash = required(value, "payment_hash").downcase
        unless /\A[0-9a-f]{64}\z/.match?(hash)
          raise ValidationError, "payment_hash must be 64 hexadecimal characters."
        end
        hash
      end

      def required_swap_data(value)
        raise NotFoundError, "The host order has no swap data." if value.nil?
        unless value.is_a?(Hash)
          raise ValidationError, "The host order's swap data is not a valid swap_data object."
        end
        value
      end

      def selected_payment_hash(resolved, requested_hash)
        selected = host_payment_hash(resolved["payment_hash"])
        return selected if selected == requested_hash

        raise NotFoundError, "The selected payment attempt does not belong to this order."
      end

      # A payment hash the HOST resolver returned. A missing or malformed value
      # here is a host integration bug, never payer input: it surfaces as a 500
      # naming the host, not as a payer-blaming 400. Same ruling and the same
      # wire message as the JS handler's hostPaymentHash.
      def host_payment_hash(value)
        hash = value.is_a?(String) ? value.strip.downcase : nil
        return hash if !hash.nil? && /\A[0-9a-f]{64}\z/.match?(hash)

        raise InternalHostError,
              "The host resolver returned a missing or malformed payment hash for this reference."
      end

      def reject_payer_amount(body)
        return unless body.key?("amount") || body.key?("amount_msats")
        raise ValidationError, "This route does not accept a payer-supplied amount; the host resolves its order price."
      end

      def committed_checkout(reference, resolved)
        checkout = resolved["checkout"]
        unless checkout.is_a?(Hash)
          raise ConflictError, "The host payment attempt has no checkout snapshot."
        end

        data = OpenReceive.as_string_keys(checkout)
        # Both hashes come from the host snapshot and the host resolver, so a
        # missing or malformed one is host data, not payer input.
        hash = host_payment_hash(data["payment_hash"])
        selected = host_payment_hash(resolved["payment_hash"])
        checkout_order = required(data["reference"], "reference")
        if hash != selected || checkout_order != reference
          raise ConflictError, "The selected payment attempt is not a reusable pending checkout."
        end
        data
      rescue ArgumentError, TypeError
        raise ConflictError, "The selected payment attempt is not a reusable pending checkout."
      end

      def success(status, body, request_id)
        [status, headers(request_id), body]
      end

      def headers(request_id)
        # Lowercase keys: the Rack 3 SPEC requires them; Rails normalizes.
        { "content-type" => "application/json; charset=utf-8", "x-request-id" => request_id }.compact
      end
    end
  end
end
