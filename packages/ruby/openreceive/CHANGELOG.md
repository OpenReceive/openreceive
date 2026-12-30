# Changelog

## 0.6.21 - 2026-12-30

Release with the complete 0.6.21 package family. No changes in this gem's own
code.

## 0.6.20 - 2026-12-30

- A wallet reply to a history request that carries no result fails the check.
  It read as "nothing was paid".
- A wallet time with a fraction of a second is read as its whole second, also
  on a new invoice. An amount that is not whole millisats is refused; it was
  cut down.
- A wallet code whose public key is in capital letters is read in lower case.
- The wallet fee is kept in the settlement details.

## 0.6.19 - 2026-12-28

Release with the complete 0.6.19 package family. No changes in this gem's own
code; the agent directions it carries are updated.

## 0.6.18 - 2026-12-28

Release with the complete 0.6.18 package family. No changes in this gem's own
code; the agent directions it carries now cover Go.

## 0.6.17 - 2026-12-28

Release with the complete 0.6.17 package family. No changes in this gem's own
code; the agent directions it carries are updated.

## 0.6.16 - 2026-12-27

Release with the complete 0.6.16 package family. No changes in this gem's own
code; the agent directions it carries are updated.

## 0.6.15 - 2026-12-26

### Fixed

- A checkout no longer hangs when a wallet scan reaches its time limit. The
  scan runs for at most 10 seconds; reaching that limit while a relay
  connection was in use could leave the request waiting forever, and the web
  server lost that thread until a restart. The scan now ends at its limit every
  time.

## 0.6.14 - 2026-12-20

Release with the complete 0.6.14 package family. No Ruby runtime changes
from 0.6.13 in this gem. Its bundled agent skills route
a thirty bees, Grav or LiteCart site to its own new directions.

## 0.6.13 - 2026-12-19

Release with the complete 0.6.13 package family. No Ruby runtime changes
from 0.6.12 in this gem. Its bundled agent skills link openreceive.org and
its guides as web pages, and route a Hono app to the new Hono directions.

## 0.6.12 - 2026-12-17

Release with the complete 0.6.12 package family. No Ruby runtime changes
from 0.6.11 in this gem.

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

- A `list_transactions` row the normalizer skips keeps its readable
  `payment_hash`, so a wallet walk can tell whether the skipped row could be
  one of its attempts.
- Every price-feed and swap-provider HTTP call has a total timeout (5 s for
  the primary feed, 10 s for the fallback feed and FixedFloat).

## 0.6.7 - 2026-12-02

- `OpenReceive::Rates.quoted_fiat_currency?` and
  `unquoted_fiat_currency_message`: whether the built-in live price feeds
  quote Bitcoin in a currency, and the payer-facing refusal when they do not.
- The static test price list includes AUD.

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

Release with the complete 0.6.3 package family. No Ruby runtime changes
from 0.6.2 in this gem.

## 0.6.2 - 2026-11-26

Release with the complete 0.6.2 package family. No Ruby runtime changes
from 0.6.1 in this gem. The bundled agent skill carries the 0.6.2 agent
directions, which add HikaShop for Joomla.

## 0.6.1 - 2026-11-26

Release with the complete 0.6.1 package family. No Ruby runtime changes
from 0.6.0 in this gem. The bundled agent skill carries the 0.6.1 agent
directions: the Nuxt module, and what to do when the payer leaves the page.

## 0.6.0 - 2026-11-24

Release with the complete 0.6.0 package family. No Ruby runtime changes
from 0.5.0 in this gem. The bundled agent skill carries the 0.6.0 agent
directions. The other changes of 0.6.0 are in `openreceive-server`,
`openreceive-rails` and the JavaScript checkout packages.

## 0.5.0 - 2026-11-16

Release with the complete 0.5.0 package family. No Ruby runtime changes
from 0.4.35 in this gem. The changes of 0.5.0 are in `openreceive-server`,
`openreceive-rails` and the JavaScript checkout packages.

## 0.4.35 - 2026-11-12

Release with the complete 0.4.35 package family. No Ruby runtime changes
from 0.4.34.

## 0.4.34 - 2026-11-10

Release with the complete 0.4.34 package family. No Ruby runtime changes
from 0.4.33.

## 0.4.33 - 2026-11-09

- Added: `OpenReceive::NwcRubyReceiveClient.from_uri` builds the wallet client
  a Rack host passes to `OpenReceive::Server::Service`.
- Fixed: a relay that accepts the connection and never answers now costs 12 s
  instead of 30 s (`NwcRubyReceiveClient::REQUEST_TIMEOUT_SECONDS`).

## 0.4.32 - 2026-11-07

Release with the complete 0.4.32 package family. No Ruby runtime changes
from 0.4.31.

## 0.4.31 - 2026-10-20

Release with the complete 0.4.31 package family. The gem's summary names
Rails and the optional USDT and USDC swaps. No Ruby runtime changes from
0.4.30.

## 0.4.30 - 2026-10-19

Release with the complete 0.4.30 package family. The bundled agent skill adds the
PrestaShop, Odoo and Vendure references and the guide corrections from a review of
openreceive.org. No Ruby runtime changes from 0.4.29.

## 0.4.29 - 2026-10-19

Release with the complete 0.4.29 package family. The bundled agent skill's
FOSSBilling reference covers the extension directory install. No Ruby runtime
changes from 0.4.28.

## 0.4.28 - 2026-10-18

Release with the complete 0.4.28 package family. The bundled agent skill adds
references for Paymenter, FOSSBilling, Easy Digital Downloads and Medusa. No
Ruby runtime changes from 0.4.27.

## 0.4.27 - 2026-10-15

Release with the complete 0.4.27 package family. The bundled agent skill
adds mobile app directions and directions for SvelteKit, Nuxt, Astro, React
Router and TanStack Start. Its Rails directions say to add `csrf_meta_tags`
to the checkout's layout when it is missing, and that slim images need
`libssl-dev`. No Ruby runtime changes from 0.4.26.

## 0.4.26 - 2026-10-14

Release with the complete 0.4.26 package family. The bundled agent skill's
directions say that a paid order's page shows that it is paid and no
checkout, and that a Docker Compose app recreates its container after
writing `.env`. The plain PHP directions describe the engine's new default
cache. No Ruby runtime changes from 0.4.25.

## 0.4.25 - 2026-10-13

Release with the complete 0.4.25 package family. The bundled agent skill
adds directions for Flask and NestJS, and every server stack's directions
link the new guide for mobile apps. No Ruby runtime changes from 0.4.24.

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

`OpenReceive::Nwc.normalize_wallet_error` maps nwc-ruby 0.3's
`NotSentError`, `TransportError` and `InfoUnavailableError` to
`WALLET_UNAVAILABLE` (retryable) instead of `OTHER`, matching the shared
`error-normalization` vectors.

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

Release in lockstep with the 0.4.12 checkout fixes ("Switch payment method"
always returns to the method grid; the swap deposit warning drops its "pay
with one method only" sentence). No Ruby core changes.

## 0.4.11 - 2026-09-21

Wallet history scans stop trusting a page's usable length. A page the wallet
sent full but that lost a malformed row to normalization no longer reads as
the end of the history, the skipped-row count survives a second normalization
(the walk normalizes a page the client already normalized), and the offset
advances by the rows the wallet actually sent. A non-object transaction row is
now a skipped row rather than a normalization crash. Two new cases in
`spec/test-vectors/wallet-scan-truncation.json` cover both shapes.

Normalized wallet errors are redacted: `nostr+walletconnect:` and
`lightning+swapconnect:` URIs and `key=`/`token=`/`preimage=`-style parameters
never survive into a message, and `redact_secrets` is available for diagnostic
payloads. The nwc-ruby adapter enforces a scan deadline inside the wallet
request itself (`_deadline`), bounding only wallet I/O — no database
transaction or fulfillment callback is interrupted.

## 0.4.10 - 2026-09-16

Release in lockstep with the 0.4.10 stablecoin checkout fix. The shared
pay-in asset table (`OpenReceive::Generated::SWAP_ASSET_INFO`) gains a
`pegged_to` key on the USDT and USDC rows. No Ruby engine or settlement
changes.

## 0.4.9 - 2026-09-14

Release in lockstep with the 0.4.9 checkout method-switch fix and updated
integration directions. No Ruby engine or settlement changes.

## 0.4.8 - 2026-09-14

Version alignment with the 0.4.8 checkout loading fix; no Ruby engine or
settlement changes.

## 0.4.7 - 2026-09-13

Version alignment for the BTCPay plugin release; no Ruby behavior changes.

## 0.4.6 - 2026-09-11

Remove obsolete VEF from live price-feed requests, matching the JavaScript,
Python and PHP engines. Refresh installation and quickstart documentation and
package metadata. Release in lockstep with the compact checkout and publishing
fixes in 0.4.6; no Ruby public API change.

## 0.4.5 - 2026-09-07

Release in lockstep with the Python/PHP publishing workflow fixes and complete
WooCommerce integration documentation. Shared HTTP golden fixtures now use
the canonical placeholder definitions. No Ruby public API change.

## 0.4.4 - 2026-09-07

Version lockstep with the 0.4.4 npm release (every checkout image now ships
inside the JavaScript; no asset option). Ruby changes in this gem:

- `OpenReceive::Generated` (`lib/openreceive/generated/tables.rb`) is rendered
  from `spec/data/kernel-tables.json` and now also carries the FixedFloat
  status decision table (`spec/data/swap-state-table.json`); engine code
  reads the rendering instead of restating the vocabularies by hand.
- Four attention reasons no engine has emitted since 0.1.1
  (`provider_order_creation_stale`, `provider_order_creation_failed`,
  `provider_order_creation_needs_reconcile`,
  `provider_order_expires_after_shadow_invoice`) leave the vocabulary;
  `provider_completed_without_wallet_settlement` stays reserved. Wire output
  is unchanged.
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

Version lockstep with the 0.4.0 npm release (payment icons compiled into
`@openreceive/browser`). No functional change in this gem.

## 0.3.3 - 2026-09-02

### The gem carries the agent skills

`skills/integrate-openreceive` and `skills/debug-openreceive-payment` (the
open SKILL.md format) now ship inside the gem, so a coding agent working in an
app that installed OpenReceive finds the integration and debugging playbooks
with no network. The copies are kept byte-identical to the repository's
canonical `skills/` tree by `npm run generate:skills`.

## 0.3.2 - 2026-08-29

No changes to this gem in 0.3.2. The release is the overpaid-deposit refund
mapping in `openreceive-server` and the browser packages' `resumePaymentHash`
resume path; this gem's wallet, invoice and settlement code is byte-identical to
0.3.1 and ships to keep the one-version-for-everything rule.

## 0.3.1 - 2026-08-28

No changes to this gem in 0.3.1. The release is the browser/React `resumable`
prop, the lazy packaged-asset URL tables, and `openreceive-rails`'s doctor task
and allow-all warning; this gem's wallet, invoice and settlement code is
byte-identical to 0.3.0 and ships to keep the one-version-for-everything rule.
The full release narrative lives in the repository-root
[CHANGELOG](https://github.com/openreceive/openreceive/blob/master/CHANGELOG.md).

## 0.3.0 - 2026-08-26

No changes to this gem in 0.3.0. The release is the JavaScript integration
surface plus the order-description support in `openreceive-server` and
`openreceive-rails`; the core gem's wallet, invoice and settlement code is
byte-identical to 0.2.4 and ships to keep the one-version-for-everything rule.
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

- No functional change; released in lockstep.

## 0.2.2 - 2026-08-25

The Ruby gems release in lockstep with the npm workspace version. The full
release narrative lives in the repository-root
[CHANGELOG](https://github.com/openreceive/openreceive/blob/master/CHANGELOG.md);
entries here are scoped to this gem.

- No functional change; released in lockstep. The `nwc-ruby` adapter shipped
  here (`OpenReceive::NwcRubyReceiveClient`) is now covered by a test that
  drives the real gem rather than a fake, through `openreceive-rails`'
  new runtime dependency on it.

## 0.2.1 - 2026-08-24

The Ruby gems release in lockstep with the npm workspace version. The full
release narrative lives in the repository-root
[CHANGELOG](https://github.com/openreceive/openreceive/blob/master/CHANGELOG.md);
entries here are scoped to this gem.

- Packaging only: `npm run release:gem:build` now names the built `.gem` with
  the version RubyGems actually mints, so prerelease versions build and push.

## 0.1.1 - 2026-08-18

- First packaged release of the `openreceive` core gem: exact-money helpers,
  NWC URI parsing/redaction, wallet-error normalization, transaction
  normalization, and settlement-authority primitives.
- Built-in price feed (`OpenReceive::Rates`): static provider and cached live
  feed with primary/fallback failover and the shared 46-currency list.
- Swap-address validation helpers (`OpenReceive::SwapAddress`).
- `OpenReceive::NwcRubyReceiveClient` adapts NIP-47 params to the shape the
  wrapped client declares, by introspecting it: a positional request hash, a
  `**rest` client, or exact keyword names — including nwc-ruby's `until_ts`
  for the NIP-47 `until` scan window. A param the client cannot express raises
  and names itself instead of failing as "wrong number of arguments".
- `OpenReceive::NwcRubyReceiveClient#subscribe_notifications`: optional NWC-02
  notifications forwarded to `nwc-ruby`'s `subscribe_to_notifications`, with
  the yielded notification object translated back to the NWC-02 wire payload.
  The adapter reports the capability of the client it wraps, so a client that
  cannot notify still gets `listen_for_notifications!`'s "keep polling" error.
