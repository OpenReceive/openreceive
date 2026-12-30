# Changelog

## 0.6.21 - 2026-12-30

Release with the complete 0.6.21 package family. No changes in this gem's own
code.

## 0.6.20 - 2026-12-30

- Swaps with a backup provider: the quote and the order go to the provider
  whose coins the payer was shown. A provider that answers its rates address
  with a web page or an empty list counts as down, and an outage answers 503
  "try again", not 500.
- A paid order is not offered a second invoice or a swap when the wallet's
  clock runs ahead of the server's.
- A payer no longer reads the wallet's own error text.
- A `memo` that is not text is ignored. `metadata` that is not an object
  answers 400.
- Per-address limit: an IPv4 client written as IPv6 in hex is counted as that
  IPv4 address.

## 0.6.19 - 2026-12-28

Release with the complete 0.6.19 package family. No changes in this gem's own
code.

## 0.6.18 - 2026-12-28

Release with the complete 0.6.18 package family. No changes in this gem's own
code.

## 0.6.17 - 2026-12-28

Release with the complete 0.6.17 package family. No changes in this gem's own
code.

## 0.6.16 - 2026-12-27

Release with the complete 0.6.16 package family. No changes in this gem's own
code.

## 0.6.15 - 2026-12-26

Release with the complete 0.6.15 package family. No changes in this gem's own
code. The `openreceive` gem it requires fixes a checkout that could hang when a
wallet scan reached its time limit.

## 0.6.14 - 2026-12-20

Release with the complete 0.6.14 package family. No Ruby runtime changes
from 0.6.13 in this gem.

## 0.6.13 - 2026-12-19

Release with the complete 0.6.13 package family. No Ruby runtime changes
from 0.6.12 in this gem.

## 0.6.12 - 2026-12-17

Every signed request to a swap provider now names `Accept: application/json`
itself. Ruby's HTTP client already sent an `Accept` header, so nothing changes
for a shop: FixedFloat's own host (`ff.io`) turns away a request without one,
which is what the PHP and .NET engines sent until this release.

## 0.6.11 - 2026-12-17

Release with the complete 0.6.11 package family. No Ruby runtime changes
from 0.6.10 in this gem.

## 0.6.10 - 2026-12-10

Release with the complete 0.6.10 package family. No Ruby runtime changes
from 0.6.9 in this gem.

## 0.6.9 - 2026-12-09

Release with the complete 0.6.9 package family. No Ruby runtime changes
from 0.6.8 in this gem.

## 0.6.8 - 2026-12-02

- `Service#reconcile_payments` no longer reports an attempt absent when the
  wallet history dropped a row that could be that attempt (an unreadable
  payment hash, or one of the attempts being checked). Rows it read still
  settle.
- `create_checkout` refuses a wallet invoice whose amount differs from the
  one requested (502 `UNSUPPORTED_METHOD`, logged as
  `checkout.invoice_amount.rejected`).
- A swap provider failure on a quote answers the retryable 503 instead of a
  500.
- Price-feed and swap-provider calls have a total timeout.

## 0.6.7 - 2026-12-02

- An amount in a currency the built-in price feeds never quote answers 400
  `INVALID_REQUEST` with a link to the Currencies guide, instead of being
  retried as a price-feed outage. A custom price provider that quotes the
  currency is unaffected.

## 0.6.6 - 2026-11-29

Release with the complete 0.6.6 package family. No Ruby runtime changes
from 0.6.5 in this gem.

## 0.6.5 - 2026-11-29

Release with the complete 0.6.5 package family. No Ruby runtime changes
from 0.6.4 in this gem.

## 0.6.4 - 2026-11-29

Release with the complete 0.6.4 package family. No Ruby runtime changes
from 0.6.3 in this gem.

## 0.6.3 - 2026-11-27

- No changes to this gem's code. Released with the complete 0.6.3 package
  family.

## 0.6.2 - 2026-11-26

- No changes to this gem's code. Released with the complete 0.6.2 package
  family.

## 0.6.1 - 2026-11-26

- No changes to this gem's code. Released with the complete 0.6.1 package
  family.

## 0.6.0 - 2026-11-24

- Changed (swaps): the library counts calls to a swap provider itself only
  for FixedFloat (`ff.io`). Lightning Swap, an unknown provider and a test
  provider are never refused locally; a provider's 429 is still obeyed for the
  wait it names, between 1 second and 5 minutes, and a 429 on a new swap stops
  new swaps only. With FixedFloat, status and refund calls may use only 50 of
  the 200 weight a minute, so open swap screens can no longer use up the room
  for new swaps.
- Changed (custom swap providers): `LIGHTNING_SWAP_PROVIDER_LIMITS` is gone.
  Use `PROVIDER_ONLY_SWAP_PROVIDER_LIMITS`. A provider that states no limits
  is not counted at all. The `swap.provider.rate_limited` log line no longer
  carries `creates` or `create_limit`.
- Fixed: a paid order is never handed a new invoice or a swap deposit
  address. Before a create mints another attempt for a reference with unpaid
  ones, the host's `check_earlier_attempts` callback can check them with the
  wallet and answer 409 "already paid".
- Added: `paid` on `payments/check` and `pending_payment_hash` on
  `checkouts/prepare`, from the host's answers. Both are optional fields.

## 0.5.0 - 2026-11-16

No breaking API change in this gem. The breaking changes of 0.5.0 are in the
JavaScript API a custom ("headless") checkout is built from; see the root
changelog.

- Changed (swaps): the request guard that keeps a site inside its swap
  provider's API limits is now sized by the provider, read from the host in
  the `LSC_URI_*` code. With Lightning Swap it allows 30 new swaps and 400 API
  calls a minute per server process. FixedFloat, and any provider the library
  does not know, keep three new swaps a minute, which every provider used to
  be held to.
- Changed (swaps): a provider's 429 is obeyed for the wait it names
  (`Retry-After`, or `retry_after` in the response), not always for 60
  seconds. With Lightning Swap a refused new swap stops new swaps only, for
  that wait and five minutes at most; swaps already started keep updating.
- Changed (swaps): a new swap the guard would refuse is now refused before
  anything is made for it.
- Added (swaps): one `swap.provider.rate_limited` warning a minute in the
  server log says whether the library's own guard refused a swap call or the
  provider answered 429, and until when.
- Changed (rate limiting): the opt-in per-IP limit never counts a loopback or
  private address. That address is the site's own proxy, not a payer. Such a
  request is allowed and the log says so once. A site that relied on the limit
  with a private client address must pass the payer's address; see the rate
  limiting guide.
- Added (rate limiting): a refusal names the refused address, the count and
  the limit in the server log, at most once a minute.

## 0.4.35 - 2026-11-12

Release with the complete 0.4.35 package family. No runtime changes from
0.4.34.

## 0.4.34 - 2026-11-10

Release with the complete 0.4.34 package family. No runtime changes from
0.4.33.

## 0.4.33 - 2026-11-09

- Fixed: a process started while the wallet's relay is down now starts.
  Checkouts answer a retryable `503 WALLET_UNAVAILABLE` and try the wallet
  again after a short wait. A code that is wrong still stops the start.
- Fixed: `POST /checkouts/prepare` answers a `paid` object for a paid reference,
  so a checkout reopened on another device shows its receipt. `POST /checkouts`
  and `POST /swaps` refuse a paid reference with 409 before asking for a price.
- Fixed: a swap the provider refuses answers `502` "The swap provider refused
  this request.", and a provider 429, an outage or an exhausted call budget
  answers a retryable `503`. All of them were "Internal server error.".

## 0.4.32 - 2026-11-07

Release with the complete 0.4.32 package family. No runtime changes from
0.4.31.

## 0.4.31 - 2026-10-20

Release with the complete 0.4.31 package family. The gem's summary names
the optional USDT and USDC swaps. No runtime changes from 0.4.30.

## 0.4.30 - 2026-10-19

Release with the complete 0.4.30 package family. No runtime changes from
0.4.29.

## 0.4.29 - 2026-10-19

Release with the complete 0.4.29 package family. No runtime changes from
0.4.28.

## 0.4.28 - 2026-10-18

Release with the complete 0.4.28 package family. No runtime changes from
0.4.27.

## 0.4.27 - 2026-10-15

Release with the complete 0.4.27 package family. No runtime changes from
0.4.26.

## 0.4.26 - 2026-10-14

Release with the complete 0.4.26 package family. No runtime changes from
0.4.25.

## 0.4.25 - 2026-10-13

Release with the complete 0.4.25 package family. The bundled agent skill
adds directions for Flask and NestJS, and every server stack's directions
link the new guide for mobile apps. No runtime changes from 0.4.24.

## 0.4.24 - 2026-10-12

Release with the complete 0.4.24 package family. The gem's registry page
now links openreceive.org's Rails page. The bundled agent skill's
Lovable directions need `@openreceive/*` 0.4.24, whose Supabase functions
no longer hang when two requests write one order, and keep the app's own
order flow. Its FastAPI directions run doctor through `dotenv run` and never
load `.env` into the shell, and the Node, Next.js, Fastify, FastAPI and Django
directions link the serverless guide. No Ruby runtime changes from 0.4.23.

## 0.4.23 - 2026-10-11

Release with the complete 0.4.23 package family. The bundled agent skill adds
directions for Lovable's agent. Its BTCPay Server directions ask for one code
per message and never search the machine for one, its WooCommerce directions
install the plugin from WordPress.org, and its Laravel directions add GMP to
the Docker image. No Ruby runtime changes from 0.4.22.

## 0.4.22 - 2026-10-10

Release with the complete 0.4.22 package family. The bundled agent skills'
directions now end with a message that starts "Setup is finished" and sends
nothing after it. They write the codes with the file-editing tool, check the
app sees them with doctor rather than `printenv`, start the server the way
the project already does, and restart only the app's own server by pid. No
Ruby runtime changes from 0.4.21.

## 0.4.21 - 2026-10-09

Release with the complete 0.4.21 package family. The bundled agent skills'
directions now end on a closing message of at most five lines that keeps the
test order and names the payment methods it offers, without calling a coin
unavailable over a swap minimum. No Ruby runtime changes from 0.4.20.

## 0.4.20 - 2026-10-09

Release with the complete 0.4.20 package family. The bundled agent skills now
describe the checkout stylesheet's rules as low specificity rather than zero:
inside the checkout they carry one attribute, so a host page's Tailwind
utilities cannot rearrange it. No Ruby runtime changes from 0.4.19.

## 0.4.19 - 2026-10-07

Release with the complete 0.4.19 package family. The bundled agent skills link
the new WordPress hosting guide, and their Next.js and Express directions accept
wallet codes already set as a hosting platform's environment variables. No Ruby
runtime changes from 0.4.18.

## 0.4.18 - 2026-10-06

Release with the complete 0.4.18 package family. The bundled agent skills carry
the revised WooCommerce directions and the cover-page split of every agent
directions file. No Ruby runtime changes from 0.4.17.

## 0.4.17 - 2026-10-06

Release with the complete 0.4.17 package family. The bundled agent skills carry
the revised WooCommerce directions, and every payload now asks to be fetched
raw. No Ruby runtime changes from 0.4.16.

## 0.4.16 - 2026-10-06

Release with the complete 0.4.16 package family and corrected shared agent
directions. No Ruby runtime changes from 0.4.15.

## 0.4.15 - 2026-10-06

- Install agent skills with `bin/rails openreceive:skills` (optional
  `--dir .claude/skills`). The core `openreceive` gem owns the one offline
  bundle; Rails/server gems no longer duplicate it. Other Ruby hosts can use
  `npx skills add OpenReceive/openreceive`.

## 0.4.14 - 2026-10-04

Release in lockstep with the 0.4.14 reconciliation fixes (in
`openreceive-rails`) and the plain-HTML refund documentation in the bundled
integration skill. No change to this gem's API.

## 0.4.13 - 2026-10-01

Release in lockstep with the 0.4.13 reconciliation fixes (in
`openreceive-rails`: a slow wallet no longer livelocks the reconcile pass,
host-clock attempts get their own scan window, the gate floor is 3 s). No
change to this gem's API.

## 0.4.12 - 2026-10-01

Release in lockstep with the 0.4.12 checkout fixes. The swap deposit
warning text the browser shows no longer carries the "pay with one method
only" sentence; it is built in the browser package, not here. No Ruby server
API or payment behavior changes.

## 0.4.11 - 2026-09-21

The mounted HTTP routes mint invoices with the host's own description. The
display string `amount_for` returns beside the price is now the default
`make_invoice` memo, so a host that writes no invoice code stops minting
BOLT11s with an empty description. An explicit request-body `memo` still wins
and still carries the length cap; a host that returns no description still
mints without one.

Payment safety and disclosure fixes: a checkout's `created_at_source` (whether
the creation time came from the wallet or from us) is internal and is stripped
from every public body, error responses carry a redacted message and no
arbitrary internal `details`, unexpected errors are reported to `Rails.error`
detached from their cause and backtrace, a host callback that returns an
invalid amount raises `InternalHostError` instead of leaking a validation
failure, and a refund address is rejected unless the attempt has a saved,
supported pay-in asset. A host that refuses an attempt now answers 409 with
instructions withheld, while genuine storage failure stays a retryable 503.

## 0.4.10 - 2026-09-16

Release in lockstep with the 0.4.10 stablecoin checkout fix. The swap fee
object (`currency`, `pay_in_fiat`, `payout_fiat`) is unchanged on the wire;
`pay_in_fiat` is documented as a valuation that explains the spread, never
an amount a payer is told to send. No Ruby server API or payment behavior
changes.

## 0.4.9 - 2026-09-14

Release in lockstep with the 0.4.9 checkout method-switch fix and updated
integration directions. No Ruby server API or payment behavior changes.

## 0.4.8 - 2026-09-14

Version alignment with the 0.4.8 checkout loading fix; no Ruby server API or
payment behavior changes.

## 0.4.7 - 2026-09-13

Version alignment for the BTCPay plugin release; no Ruby behavior changes.

## 0.4.6 - 2026-09-11

Refresh installation and quickstart documentation and package metadata.
Release in lockstep with openreceive 0.4.6, including the live-price request fix
that removes obsolete VEF. No server adapter API change.

## 0.4.5 - 2026-09-07

Release in lockstep with the Python/PHP publishing workflow fixes and complete
WooCommerce integration documentation. Shared HTTP golden fixtures now use
the canonical placeholder definitions. No Ruby public API change.

## 0.4.4 - 2026-09-07

Version lockstep with the 0.4.4 npm release (every checkout image now ships
inside the JavaScript; no asset option). Ruby changes in this gem:

- The FixedFloat status normalizer (`OpenReceive::Server::Swap::FixedFloat`)
  is now a short interpreter of the generated swap-state table shared with
  every engine, pinned by the `swap-state` test vector. Same states and
  reasons as before for every input.
- The bundled agent skill gains references for Django, FastAPI, Fastify,
  Laravel and Next.js beside Node, Rails and BTCPay Server.

## 0.4.3 - 2026-09-03

Version lockstep with the 0.4.3 npm release (container-query checkout
layout, themed pre-create screens, padded root, money caption). No Ruby
changes in this gem.

## 0.4.2 - 2026-09-03

Version lockstep with the 0.4.2 npm release (the scoped frontend stylesheet).
No Ruby changes.

## 0.4.1 - 2026-09-02

Version lockstep with the 0.4.1 npm release. First version published from CI
through RubyGems Trusted Publishing (`.github/workflows/publish-gems.yml`)
instead of a maintainer's API key and OTP. No functional change in this gem.

## 0.4.0 - 2026-09-02

Version lockstep with the 0.4.0 npm release. The README's `authorize` example
now states the resource guarantee: `context[:resource][:reference]` is always a
validated non-empty String (200 characters or fewer) by the time the hook runs,
and `payment_hash` is nil except on `payment.check`, `swap.read`, and
`swap.refund`. No functional change.

## 0.3.3 - 2026-09-02

### Error messages state the fix and link the doc

The spend-capable refusal now mirrors the Node engine: the receive-only
framing, the leaked-code-drains-the-wallet rationale, the get-a-code URL, and
the override spelled `OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC=true` (previously
`=1`). Wallet preflight failures carry the same URL. The 403 for a denied
reference names the host's authorize hook and links the authorization guide,
and the handler's required-hook `ArgumentError`s say how to fix themselves.

### The gem carries the agent skills

At this release, `skills/` shipped in this gem (now supplied by the core
`openreceive` dependency; see Unreleased) — the integrate and debug playbooks for coding
agents, kept byte-identical to the repository tree by
`npm run generate:skills`.

## 0.3.2 - 2026-08-29

### An overpaid swap deposit is a refund, not a support ticket

`normalize_status` mapped a FixedFloat-compatible `EMERGENCY` carrying `MORE`
to `attention`, which is terminal and has no refund form. The provider itself
opens `refund_required` for an overpay and accepts a full `choice=REFUND`, so
the gem now does the same: `MORE` / `OVER` / `OVERPAID` fall through to
`refund_required`, and `refund_reason` gains `overpaid` and
`overpaid_and_late`. The refund returns the whole deposit — the payout is a
fixed-amount bolt11, so a surplus has nothing to convert into.

## 0.3.1 - 2026-08-28

No changes to this gem in 0.3.1. It is byte-identical to 0.3.0 and ships to keep
the one-version-for-everything rule. The Ruby half of this release is in
`openreceive-rails`. The full release narrative lives in the repository-root
[CHANGELOG](https://github.com/openreceive/openreceive/blob/master/CHANGELOG.md).

## 0.3.0 - 2026-08-26

### The order description rides the prepare and create responses

What the payer is BUYING, in the host's own words. When the resolver answers
with a `description` beside the amount, the handler echoes it on
`POST /checkouts/prepare` and on `POST /checkouts` — as a SIBLING of `checkout`,
not a field inside it, because the `Checkout` object is shared with the swap
responses. It is never read from a request body: the payer does not write the
copy next to the amount. Blank and non-string values are treated as absent.

Golden vectors 16 and 17 pin both responses, so the Ruby and JavaScript engines
cannot drift on the shape.

The full release narrative lives in the repository-root
[CHANGELOG](https://github.com/openreceive/openreceive/blob/master/CHANGELOG.md).

## 0.2.4 - 2026-08-26

No Ruby changes in this release. 0.2.4 is browser-side only —
`@openreceive/browser`, `@openreceive/elements`, `@openreceive/react` and
`@openreceive/provider-data`. This gem is byte-identical to 0.2.3 and ships to
keep the one-version-for-everything rule, so the engine, the HTTP contract and
the settlement path are unchanged. The full release narrative lives in the
repository-root
[CHANGELOG](https://github.com/openreceive/openreceive/blob/master/CHANGELOG.md).

## 0.2.3 - 2026-08-25

The Ruby gems release in lockstep with the npm workspace version. The full
release narrative lives in the repository-root
[CHANGELOG](https://github.com/openreceive/openreceive/blob/master/CHANGELOG.md);
entries here are scoped to this gem.

- **`POST /checkouts` now echoes `payment_methods`** (HTTP contract 0.4.1),
  amount-aware against the minted attempt's own invoice amount and served on
  the re-fetch path too. `prepare` and `payments/check` already did; the mint
  alone did not, so any client without a library-side merge lost its pay-in
  catalog the moment it minted Lightning.

## 0.2.2 - 2026-08-25

The Ruby gems release in lockstep with the npm workspace version. The full
release narrative lives in the repository-root
[CHANGELOG](https://github.com/openreceive/openreceive/blob/master/CHANGELOG.md);
entries here are scoped to this gem.

- No functional change. `nwc-ruby` is still deliberately NOT a dependency of
  this gem: a Rack host injects its own NWC client and this gem never reaches
  for one. The Rails engine — the exception that rationale already named — now
  declares it, and the comment here says so.

## 0.2.1 - 2026-08-24

The Ruby gems release in lockstep with the npm workspace version. The full
release narrative lives in the repository-root
[CHANGELOG](https://github.com/openreceive/openreceive/blob/master/CHANGELOG.md);
entries here are scoped to this gem.

- Packaging only: `npm run release:gem:build` now names the built `.gem` with
  the version RubyGems actually mints, so prerelease versions build and push.

## 0.1.1 - 2026-08-18

- First packaged release of `openreceive-server`: the storage-free Service
  mirroring the Node engine and the framework-agnostic Rack app implementing
  the shipped HTTP routes.
- FixedFloat swap provider with LSC auto-wiring
  (`LSC_URI_PRIMARY`/`LSC_URI_BACKUP`), amount-aware swap options, and
  primary/backup failover; the Service defaults to the built-in live price
  feed when the host injects no provider.
- `payments/check` whitelists public transaction fields (preimage/invoice
  never reach the payer); 405/503/500 wire parity with the Node engine; the
  rate limiter buckets IPv6 clients by /64.
