# frozen_string_literal: true

# The read-only swap service check, Ruby engine: the twin of swap-service.mjs.
# Asks the provider in LSC_URI_PRIMARY (and LSC_URI_BACKUP) for its signed coin
# list and one price, through the production FixedFloatProvider. It never
# creates an order. Skips clearly when no LSC code is set;
# OPENRECEIVE_LIVE_REQUIRED=1 turns the skip into a failure (the release gate).
# The codes are never printed.

require "openreceive/server"

ROOT = File.expand_path("../..", __dir__)
LSC_NAMES = %w[LSC_URI_PRIMARY LSC_URI_BACKUP].freeze
# 100,000 sats: above every listed coin's minimum when this was written.
PRICE_FOR_MSATS = 100_000_000
# A price the provider declined for the amount or the pair is still an answer.
ANSWERED_WITHOUT_A_PRICE = %w[amount_too_small amount_too_large pair_temporarily_unavailable].freeze

# The same .env reading as ruby-smoke.rb: `export NAME=value` and quoted values.
def read_lsc_environment
  env = LSC_NAMES.each_with_object({}) { |name, found| found[name] = ENV[name] if ENV.key?(name) }
  path = File.join(ROOT, ".env")
  return env unless File.file?(path)

  File.foreach(path) do |line|
    entry = line.strip.sub(/\Aexport\s+/, "")
    name, value = entry.split("=", 2)
    next unless LSC_NAMES.include?(name)
    next if env.key?(name)

    value = value.to_s.strip
    quoted = value.length >= 2 &&
             ((value.start_with?('"') && value.end_with?('"')) ||
              (value.start_with?("'") && value.end_with?("'")))
    env[name] = quoted ? value[1..-2] : value
  end
  env
end

def redact(text, connections)
  connections.each do |connection|
    text = text.gsub(connection.fetch("secret"), "[REDACTED]").gsub(connection.fetch("key"), "[REDACTED]")
  end
  text.gsub(%r{lightning\+swapconnect://[^\s"'`<>]+}, "[REDACTED]")
end

required = ENV["OPENRECEIVE_LIVE_REQUIRED"] == "1"
connections = []
begin
  connections = OpenReceive::Server::LscUri.read_environment(read_lsc_environment)
  if connections.empty?
    abort "LSC_URI_PRIMARY is not set, and OPENRECEIVE_LIVE_REQUIRED=1: the Ruby swap service check did not run." if required
    puts "LSC_URI_PRIMARY is not set; skipping the Ruby swap service check."
    exit 0
  end

  providers = OpenReceive::Server::Swap.providers_from_connections(connections)
  puts "Ruby swap service check (read-only: the coin list and one price; no order is made)."
  providers.each_with_index do |provider, index|
    number = index + 1
    assets = provider.supported_pay_in_assets.sort
    raise "Swap provider #{number} listed no coins." if assets.empty?

    asset = assets.include?("USDT_TRON") ? "USDT_TRON" : assets.first
    quote = provider.quote(pay_in_asset: asset, invoice_amount_msats: PRICE_FOR_MSATS)
    reason = quote["unavailable_reason"].to_s
    if quote["available"] != true && !ANSWERED_WITHOUT_A_PRICE.include?(reason)
      raise "Swap provider #{number} gave no price for #{asset}: #{reason}."
    end
    price = quote["available"] == true ? "available" : "not available (#{reason})"
    puts "Swap provider #{number} of #{providers.length}: #{assets.length} coins listed; price read for #{asset}: #{price}."
  end
  puts "Swap service answered the Ruby engine: #{providers.length} provider(s), no order made."
rescue SystemExit
  raise
rescue StandardError => e
  warn redact(e.message, connections)
  exit 1
end
