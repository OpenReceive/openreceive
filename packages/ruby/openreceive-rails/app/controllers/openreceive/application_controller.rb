# frozen_string_literal: true

module OpenReceive
  # Base controller for the engine. It inherits DYNAMICALLY from the configured
  # `config.parent_controller` (default "ActionController::Base"; the generated
  # initializer sets "ApplicationController"). What that inheritance is FOR is the
  # host's forgery protection: apps that never adopted `load_defaults 5.2` have
  # `protect_from_forgery` only on their own ApplicationController, so pointing the
  # engine at the bare base class would silently drop CSRF on cookie-authenticated
  # checkout routes. The engine reads nothing else from the parent — no
  # `current_user`, no helpers; `config.authorize` receives the raw request and
  # the host's policy reads its own session from it.
  #
  # Everything else the parent declares is inherited too, including every global
  # `before_action`. A filter that redirects to a login page will redirect these
  # JSON routes as well. Hosts with such filters point `config.parent_controller`
  # at a slimmer controller, or `skip_before_action` on this class in a
  # `config.to_prepare` block. The Rails quickstart documents both.
  #
  # Set `parent_controller` in a normal initializer — not `after_initialize`. Production
  # eager-loads this class before after_initialize runs, so a late parent_controller change
  # is ignored and the default ActionController::Base CSRF `:exception` strategy remains.
  #
  # Every action is a thin adapter: it converts the Rails request into the inputs the shared
  # OpenReceive::Server::RequestHandler needs, delegates, and renders the returned
  # [status, headers, body] triple. Controllers and the Rack app therefore cannot drift — the
  # routing/authorize/error semantics live in one place (the server gem's RequestHandler).
  class ApplicationController < OpenReceive.config.parent_controller.constantize
    # The host's forgery protection is inherited, not skipped: whatever
    # `protect_from_forgery` the parent controller configures applies to the
    # engine's routes exactly as it applies to the host's own. The shipped
    # browser client sends `X-CSRF-Token` from `<meta name="csrf-token">`
    # whenever the page renders `csrf_meta_tags`, so a Rails host needs no
    # extra wiring; API-only parents (ActionController::API) have no forgery
    # protection, and the shared handler's JSON-only + same-site gates cover
    # them. A failed check answers with the shared 403 error contract instead
    # of the opaque 500 the StandardError rescue below would produce.

    # Any PAYMENT call is a settlement trigger (mirrors the JS handler's
    # dispatch): after the route matched and before its own work, run one
    # durably gated reconcile pass. maybe_reconcile! never raises; a failed
    # scan must not fail this request. payments/check consumes this pass
    # result — exactly one gate claim per request. Host-only routes never
    # auto-run this; hosts call OpenReceive.maybe_reconcile! from their own
    # code instead.
    #
    # Unauthenticated GET /rates is deliberately EXEMPT (RatesController skips
    # this filter, matching the JS handler's early return for route.kind
    # "rates"): crawlers and health checks must not consume the wallet-scan
    # budget.
    around_action :openreceive_opportunistic_reconcile

    # Any exception the thin adapter layer itself raises (body cap, render)
    # still answers with the shared error contract instead of the host's HTML
    # error page — the same last-resort rescue as Server::RackApp#call. The
    # handler's error_response redacts unexpected exceptions and reports them
    # through Rails.error before the opaque 500 goes on the wire.
    #
    # Both rescues answer through RequestHandler.error_response, which reads
    # the error alone, never through the configured handler: building that
    # builds the service, and the service's constructor is the wallet check. A
    # refusal must not cost a wallet read, and when the configuration is what
    # failed, building the handler here raised again and the host's HTML error
    # page went out after all.
    rescue_from StandardError do |error|
      openreceive_respond(Server::RequestHandler.error_response(error, openreceive_request_id))
    end

    rescue_from ActionController::InvalidAuthenticityToken do
      forbidden = Server::ForbiddenError.new("Invalid or missing CSRF token.")
      openreceive_respond(Server::RequestHandler.error_response(forbidden, openreceive_request_id))
    end

    private

    # The shared handler's route name for each engine action.
    OPENRECEIVE_ROUTES = {
      "OpenReceive::CheckoutsController#prepare" => "checkout.prepare",
      "OpenReceive::CheckoutsController#create" => "checkout.create",
      "OpenReceive::PaymentsController#check" => "payment.check",
      "OpenReceive::SwapsController#quote" => "swap.quote",
      "OpenReceive::SwapsController#create" => "swap.create",
      "OpenReceive::SwapsController#status" => "swap.read",
      "OpenReceive::SwapsController#refund" => "swap.refund"
    }.freeze
    private_constant :OPENRECEIVE_ROUTES

    def openreceive_opportunistic_reconcile
      # The cheap request checks run FIRST, matching the JS handler's dispatch
      # order: the body cap, then Sec-Fetch-Site, content type, JSON parse,
      # declared fields and the reference. An anonymous garbage POST is
      # refused without a database read, without claiming the reconcile gate,
      # and without triggering a wallet scan. The read is memoized, so the
      # action reuses it.
      raw_body = openreceive_raw_body
      route = OPENRECEIVE_ROUTES["#{self.class.name}##{action_name}"]
      Server::RequestHandler.precheck!(raw_body: raw_body, request: request, route: route) unless route.nil?
      @openreceive_reconcile_pass = OpenReceive.maybe_reconcile!
      yield
    end

    # The memoized shared request handler (Service + configured host callbacks).
    #
    # When it cannot be built, the install is not ready: a hook is missing,
    # there is no wallet code, or the wallet failed its check. The payer gets
    # the opaque 500, and the reason, which is written for the operator, goes
    # to the log here, redacted and on one line: the rescue above logs an
    # unexpected error's class only.
    def openreceive_handler
      OpenReceive.config.request_handler
    rescue StandardError => error
      reason = OpenReceive.sanitize_failure_message(error).gsub(/\s*\n\s*/, " ")
      line = "[openreceive] the payment routes cannot be served: #{reason}"
      ::Rails.logger.nil? ? warn(line) : ::Rails.logger.error(line)
      raise
    end

    # Engine mode checks a reference's earlier unpaid attempts against the
    # wallet before a create mints another, skipping those the around_action's
    # gated pass already checked (OpenReceive.check_earlier_attempts!).
    # Advanced mode (custom repository) has no engine-owned rows to check.
    def openreceive_create_arguments
      return {} if OpenReceive.config.advanced_hooks?

      reconcile_pass = @openreceive_reconcile_pass
      {
        check_earlier_attempts: lambda do |reference|
          OpenReceive.check_earlier_attempts!(reference, reconcile_pass: reconcile_pass)
        end
      }
    end

    # Always server-generated (matches RackApp and JS): client-supplied
    # X-Request-Id values are unvalidated content and are never reflected.
    def openreceive_request_id
      "req_#{SecureRandom.uuid}"
    end

    # The raw JSON request body string (Server::RequestHandler parses it so the parse/error semantics
    # match the Rack app exactly rather than relying on Rails' params coercion). Capped pre-auth,
    # mirroring RackApp#read_body and the JS readJsonBody: an over-declared Content-Length is
    # rejected before any read, and the read itself stops one byte past the cap so a chunked body
    # can never stream unbounded input into memory.
    def openreceive_raw_body
      return @openreceive_raw_body if defined?(@openreceive_raw_body)

      @openreceive_raw_body = openreceive_read_raw_body
    end

    def openreceive_read_raw_body
      max_bytes = Server::RequestHandler::MAX_BODY_BYTES
      raise Server::PayloadTooLargeError if request.get_header("CONTENT_LENGTH").to_i > max_bytes

      body = request.body
      return "" if body.nil?

      raw = body.respond_to?(:read) ? body.read(max_bytes + 1).to_s : body.to_s
      body.rewind if body.respond_to?(:rewind)
      raise Server::PayloadTooLargeError if raw.bytesize > max_bytes

      raw
    end

    # Render a [status, headers, body] triple with a byte-equal JSON body. `render body:` with an
    # explicit content_type avoids Rails appending a charset, keeping the wire body identical to the
    # Rack app; the JSON is generated exactly as RackApp generates it. Every non-Content-Type header
    # from the shared handler is copied onto the Rails response verbatim.
    def openreceive_respond(result)
      status, headers, body = result
      headers.each do |key, value|
        next if key.casecmp("content-type").zero?

        response.set_header(key, value)
      end
      render body: JSON.generate(body), content_type: "application/json", status: status
    end
  end
end
