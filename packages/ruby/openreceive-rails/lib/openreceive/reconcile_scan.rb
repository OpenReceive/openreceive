# frozen_string_literal: true

require "digest"
require "json"

module OpenReceive
  # Durable scan slices store only identities, offsets and minimal classifications.
  module ReconcileScan
    module_function

    def new_window(attempts, now, overlap)
      trusted = attempts.all? { |a| a["created_at_source"] == "wallet" }
      {
        "attempts" => attempts,
        "from" => trusted ? [attempts.map { |a| a.fetch("created_at") }.min - overlap, 0].max : 0,
        "until" => window_until(attempts),
        "view" => "default", "offset" => 0, "anchor_offset" => nil, "fingerprint" => nil,
        "started_at" => now, "absence_safe" => true, "observations" => {}
      }
    end

    # Where a window ends, from its attempts alone. A wallet-timed window ends
    # where its last attempt may be closed: the wallet's own expiry plus the
    # grace. A wallet may list a paid invoice by the time it was paid, not the
    # time it was made (Alby Hub applies `from`/`until` to the row's last
    # update), and the engine promises nothing for a payment that lands after
    # the attempt may be closed. An end 60 seconds after creation left out
    # every later payment (issue #210). A host-timed attempt, or one without
    # an expiry, leaves the window open-ended.
    def window_until(attempts)
      expiries = attempts.map do |attempt|
        return nil unless attempt["created_at_source"] == "wallet" && attempt["expires_at"].is_a?(Integer)

        attempt["expires_at"]
      end
      expiries.empty? ? nil : expiries.max + OpenReceive::Server::Reconciliation::EXPIRY_GRACE_SECONDS
    end

    def slice(service, window, max_pages:, deadline:, on_finality: nil)
      # The end is never read from a saved window: one queued by 0.6.9 or
      # earlier still carries the end 60 seconds after creation.
      window["until"] = window_until(window.fetch("attempts"))
      results = {}
      expected = window.fetch("attempts").map { |a| a.fetch("payment_hash") }
      resumed = window.fetch("offset").positive? || window.fetch("view") != "default"
      window["absence_safe"] = false if resumed
      anchor = resumed ? window["anchor_offset"] : nil
      replaying = !anchor.nil?
      previous = window["fingerprint"]
      # The last answered page was the overlap re-read. A slice that ends here
      # spends the overlap, so the next slice reads the unseen page first: a
      # wallet answering one page per slice still advances. The fingerprint
      # stays, to catch a wallet that ignores offset.
      overlap_only = false
      continued = lambda do
        window["anchor_offset"] = nil if overlap_only
        [results.values, false, false]
      end
      # A fresh sweep certifies, from its start, every expected hash it saw
      # pending or did not see at all: the proof that closes one after expiry.
      complete = lambda do
        if window.fetch("absence_safe")
          expected.each do |hash|
            observation = window.fetch("observations")[hash]
            # Final observations come only from checkpoints older releases wrote.
            next if results.key?(hash) || %w[settled expired failed].include?(observation&.fetch("status"))

            result = { "payment_hash" => hash, "status" => observation.nil? ? "not_found" : observation.fetch("status"), "_coverage_started_at" => window.fetch("started_at") }
            unless observation.nil?
              # payments/check may serve these details: `observed_at` is required
              # there (OpenAPI PaymentDetails). The sweep saw the invoice unpaid
              # from its start on, as the JS scanPaymentSlice reports it.
              result["details"] = {
                "observed_at" => window.fetch("started_at"),
                "transaction" => { "payment_hash" => hash, "transaction_state" => observation["transaction_state"] }.compact
              }
            end
            results[hash] = result
          end
        end
        [results.values, true, false]
      end
      max_pages.times do |page_number|
        break if Process.clock_gettime(Process::CLOCK_MONOTONIC) >= deadline

        offset = replaying ? anchor : window.fetch("offset")
        request = { "type" => "incoming", "limit" => 20, "offset" => offset, "from" => window.fetch("from") }
        request["until"] = window["until"] unless window["until"].nil?
        request["unpaid"] = true if window.fetch("view") == "inclusive"
        request["_deadline"] = deadline
        page = begin
          OpenReceive.normalize_list_transactions_response(service.send(:call_nwc, :list_transactions, request))
        rescue Server::WalletFailureError
          # The client cuts the in-flight page at this deadline. After at least
          # one answered page that ends the slice like a page answered late:
          # the completed pages keep their progress. Failing the pass would drop
          # the resume offset, and a wallet too slow to finish the walk in one
          # slice would then re-walk the same first pages on every pass. A cut
          # first page made no progress and still fails the pass, so a wallet
          # that never answers stays visible.
          raise if page_number.zero? || Process.clock_gettime(Process::CLOCK_MONOTONIC) < deadline

          return continued.call
        end
        return continued.call if Process.clock_gettime(Process::CLOCK_MONOTONIC) >= deadline

        overlap_only = false

        rows = page.fetch("transactions")
        physical = rows.length + page.fetch("skipped_rows", 0)
        # A dropped row that could be one of these attempts (unreadable, or
        # readable and expected) may be the paid one: this window still settles
        # what it reads, but no longer proves any attempt absent.
        window["absence_safe"] = false if OpenReceive::Nwc.skipped_rows_hide_expected?(page, expected)
        fingerprint = Digest::SHA256.hexdigest(JSON.generate(rows.map { |row| row["payment_hash"] }))
        rows.each do |row|
          hash = row["payment_hash"]
          next unless expected.include?(hash) && [nil, "incoming"].include?(row["type"])

          status = OpenReceive::Settlement.status(row)
          if %w[settled expired failed].include?(status)
            # A replayed sparse observation must never erase positive finality.
            next if results.dig(hash, "status") == "settled"

            results[hash] = service.send(:payment_result, hash, row)
            # Finality is never kept as an observation: a settlement whose
            # delivery the deadline skipped or the host failed is read and
            # delivered again by the next slice, not skipped until the window
            # wraps. Mirrors the JS scanPaymentSlice.
            window.fetch("observations").delete(hash)
            # Only a payment commits as found: a wallet-reported failure or
            # expiry closes nothing until this scan completes.
            on_finality&.call(results[hash]) if status == "settled" && Process.clock_gettime(Process::CLOCK_MONOTONIC) < deadline
          elsif !results.key?(hash)
            window.fetch("observations")[hash] = { "status" => status, "transaction_state" => row["transaction_state"] }
          end
        end
        if replaying
          replaying = false
          window["offset"] = offset + physical
          previous = fingerprint
          unless physical.zero?
            window["anchor_offset"] = offset
            window["fingerprint"] = fingerprint
            overlap_only = true
            next
          end
        end
        if physical.zero?
          if window.fetch("view") == "default"
            window.merge!("view" => "inclusive", "offset" => 0, "anchor_offset" => nil, "fingerprint" => nil)
            previous = nil
            next
          end
          return complete.call
        end
        return [results.values, false, true] if fingerprint == previous

        window.merge!("anchor_offset" => offset, "fingerprint" => fingerprint, "offset" => offset + physical)
        previous = fingerprint
        # Every expected hash has been seen, pending ones too: a wallet lists
        # each invoice once, so later pages cannot change what this walk found.
        return complete.call if expected.all? { |hash| results.key?(hash) || window.fetch("observations").key?(hash) }
      end
      continued.call
    end
  end
end
