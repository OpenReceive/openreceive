# Changelog

## 0.6.21 - 2026-12-30

Release with the complete 0.6.21 package family. No changes in this gem's own
code.

## 0.6.20 - 2026-12-30

- The install migration works on MariaDB, and payments can be stored there.
- On MySQL and MariaDB, order references that differ only by case are separate
  orders. Existing installs: see "References that differ only by case" in the
  storage guide.
- `payments/check` for an invoice seen unpaid carries the time it was observed.
- A refused request is answered without a wallet check, and a host that is not
  fully configured answers the JSON error, with the reason in the Rails log.
- One pending payment row that cannot be read no longer stops the others from
  being checked. A connection lost while the order lock is released no longer
  hides what the payment transaction did.
- The worker refuses an interval of 0 or less. A settlement pass that uses its
  whole time keeps its result.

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

Release with the complete 0.6.12 package family. No Ruby runtime changes
from 0.6.11 in this gem.

## 0.6.11 - 2026-12-17

Release with the complete 0.6.11 package family. No Ruby runtime changes
from 0.6.10 in this gem.

## 0.6.10 - 2026-12-10

- A payment made more than a minute after its invoice was made is found on
  Alby Hub. The scan window of a wallet-timed attempt ended 60 seconds after
  the invoice was made. Alby Hub lists a paid invoice by the time it was
  paid, so a later payment was in no answer and the paid attempt was closed
  `expired`, reason `not_found_after_expiry`. The window now ends at the
  invoice's expiry plus the 15-minute grace
  ([#210](https://github.com/OpenReceive/openreceive/issues/210)).
- The first gated reconcile pass after the upgrade sets the attempts the old
  window closed (`not_found_after_expiry`, wallet-timed, last 90 days, the
  newest 100) back to `pending`, once per database, and asks the wallet
  about them again. A paid one settles and runs `on_paid`; an unpaid one
  closes again.

## 0.6.9 - 2026-12-09

Release with the complete 0.6.9 package family. No Ruby runtime changes
from 0.6.8 in this gem.

## 0.6.8 - 2026-12-02

- An unreadable wallet row that could be a pending attempt no longer lets the
  gated scan close that attempt as expired.
- A settlement whose `on_paid` delivery failed or ran past the pass's
  deadline is read and delivered again by the next scan slice.
- Malformed requests (`Sec-Fetch-Site`, content type, JSON, declared fields,
  reference) are refused before the opportunistic reconcile pass reads the
  database.
- `openreceive_meta.value` is `MEDIUMTEXT` on MySQL for new installs. Existing
  MySQL installs run once:
  `ALTER TABLE openreceive_meta MODIFY value MEDIUMTEXT NOT NULL;`
- `rake openreceive:doctor` checks that both OpenReceive tables exist and
  exits 1 when a check fails.

## 0.6.7 - 2026-12-02

Release with the complete 0.6.7 package family. No Ruby runtime changes
from 0.6.6 in this gem.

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
  family. The Rails quickstart now links "When the payer leaves the page" in
  the deploying guide, for a backstop pass when no payment request follows.

## 0.6.0 - 2026-11-24

No breaking API change in this gem.

- Fixed: a paid order is never handed a new invoice or a swap deposit
  address. Before a create mints another attempt for an order that has unpaid
  ones, the engine checks those with the wallet (skipping any the request's
  scan just checked) and answers 409 "already paid" if one was paid.
- Added: `payments/check` answers `paid` with the attempt that paid the order
  on every attempt of a paid order, and `checkouts/prepare` names the order's
  newest unpaid attempt as `pending_payment_hash`, so a reloaded page shows
  the receipt without another pick.
- The swap changes of 0.6.0 come from `openreceive-server`; see its changelog.

## 0.5.0 - 2026-11-16

No breaking API change in this gem. A Rails app with a custom ("headless")
checkout built on `@openreceive/browser/headless` must read the breaking
changes in the root changelog: a coin tile no longer starts a swap, and the
payment breakdown has no "Total" row. A page that renders the packaged checkout
(`@openreceive/elements`, `@openreceive/react` or the standalone checkout of
the same version) needs no change.

- Fixed: the default client address, used by `config.rate_limiting` and stored
  on each payment, now follows `config.action_dispatch.trusted_proxies`. It was
  Rack's `request.ip`, which ignores that setting, so an app behind a load
  balancer or CDN with a public address counted the proxy as every payer even
  after listing it. When the peer that connected is a trusted proxy, the
  address is the one it forwarded; otherwise it is the peer itself, whatever
  the forwarding headers say. A `config.client_ip` of your own still wins. An
  app behind a proxy will see different `client_ip` values on new payments.
- Changed: the installer's initializer explains which address the per-IP
  limit counts and when to list a proxy in
  `config.action_dispatch.trusted_proxies`.
- The swap request guard and the rate limiting changes of 0.5.0 come from
  `openreceive-server`; see its changelog.

## 0.4.35 - 2026-11-12

Release with the complete 0.4.35 package family. No Ruby runtime changes
from 0.4.34. The checkout fixes of 0.4.35 (one prepare per page load, the
element's borders, a host theme's text no longer resizing it) reach a Rails
page through `@openreceive/elements` or the standalone checkout of the same
version.

## 0.4.34 - 2026-11-10

Release with the complete 0.4.34 package family. No Ruby runtime changes
from 0.4.33.

## 0.4.33 - 2026-11-09

- Changed: requires `nwc-ruby ~> 0.5`. Each connection's encryption key is
  derived in OpenSSL instead of pure Ruby, about 58x faster, and the `ecdsa` gem
  is no longer installed. A Ruby whose OpenSSL cannot use secp256k1, as in FIPS
  mode, cannot use 0.5.
- Fixed: `bin/rails openreceive:doctor` fails when the wallet will not accept
  the code, and names a refused or silent wallet.
- Fixed: a production boot with the wallet's relay down now completes. Checkouts
  answer a retryable 503 and try the wallet again after a short wait.
- Fixed: a wallet-reported `failed` or `expired` invoice no longer closes while
  a wallet scan is still running. Only a settled payment is committed as found.
- Fixed: an unexpected error inside OpenReceive's routes leaves a line in the
  Rails log even when `Rails.error` is present.
- Fixed: the paid-reference and swap-provider answers described in
  `openreceive-server` 0.4.33, and the 12 s wallet budget in `openreceive` 0.4.33.

## 0.4.32 - 2026-11-07

Release with the complete 0.4.32 package family. No Ruby runtime changes
from 0.4.31. The checkout fixes of 0.4.32 (a Try again button on a failed
Bitcoin invoice, one plain sentence when the wallet did not answer, a
"Total" row with the order's own amount) come with
`@openreceive/elements` and `@openreceive/react` 0.4.32 on the page.

## 0.4.31 - 2026-10-20

Release with the complete 0.4.31 package family. A reconcile pass now stops
once the wallet has listed every invoice it is looking for, unpaid ones
included, as the Node engine does. While a payer waits on an unpaid invoice,
a pass reads two pages of wallet history instead of three. An invoice the
wallet still lists as pending after expiry plus the grace still closes.

Requires `nwc-ruby ~> 0.4`. nwc-ruby 0.4.0 derives a connection's encryption
key once per client instead of on every wallet call and notification (about
33 ms of pure-Ruby work each time, twice per call). The engine keeps one
client per process, so every reconcile pass, wallet history page and the
`openreceive:notifications` worker reuses it. No API or wire-format change.

The gem's summary names the optional USDT and USDC swaps.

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

Release with the complete 0.4.27 package family. Fixed: a host without
ActiveJob (`rails new --minimal`, or an app that loads only the railties it
uses) could not boot in production, because eager loading reached
`OpenReceive::ReconcileJob` and stopped with `uninitialized constant
OpenReceive::ActiveJob`; so did `bin/rails generate openreceive:install`.
The engine now skips its `app/jobs` when ActiveJob is not loaded.

## 0.4.26 - 2026-10-14

Release with the complete 0.4.26 package family. No runtime changes from
0.4.25.

## 0.4.25 - 2026-10-13

Release with the complete 0.4.25 package family. The reconcile gate's
interval now also runs from the end of the last pass, not only from its
claim, as in every other engine. A pass slower than the interval used to
leave the gate open when it ended, so each request in a checkout's burst of
status checks ran a wallet scan of its own. The gate row stores
`finished_at`; older engines sharing the table ignore it. The bundled agent
skill adds directions for Flask and NestJS, and every server stack's
directions link the new guide for mobile apps.

## 0.4.24 - 2026-10-12

Release with the complete 0.4.24 package family. The gem's registry page
now links openreceive.org's Rails page, and its documentation link is the
Rails quickstart there. The bundled agent skill's Lovable directions need
`@openreceive/*` 0.4.24, whose Supabase functions no longer hang when two
requests write one order, and keep the app's own order flow. Its FastAPI directions run doctor through `dotenv run` and never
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

Requires `nwc-ruby ~> 0.3`. On 0.2.x a silent relay, or an offline wallet
behind a live relay, could block a checkout's `make_invoice` and the boot
preflight indefinitely, holding a web thread. 0.3 bounds every call by
`request_timeout`, retries only failures from before the request is written,
and tries each relay in the connection string. Relay failures now answer 503
`WALLET_UNAVAILABLE` (retryable) instead of 502 `OTHER`.

## 0.4.14 - 2026-10-04

Fixes two 0.4.13 reconciliation regressions. A host-clock attempt could be
skipped indefinitely: with one scan-window slot taken, selection moved its
cursor past the whole batch and dropped the batch's host-clock attempts. The
cursor now moves only past attempts it has queued. And a wallet that answers
only one history page per slice re-read the same overlap page forever; an
overlap answered alone is now spent, and the next slice reads the unseen page
first. Both are pinned by new `reconcile-progress.json` vectors. The bundled
integration skill also documents the plain-HTML checkout's way back to a swap
refund (`resume-payment-hash`, `resumable`, the `openreceive-state` event).

## 0.4.13 - 2026-10-01

Reconciliation no longer livelocks on a slow wallet. A wallet-history page
still in flight at the scan deadline (`Timeout` in the nwc-ruby adapter) failed
the whole pass and dropped its resume offset, so a long walk restarted at
offset 0 on every pass and logged `reconciliation failed (will retry):
OpenReceive::Server::WalletFailureError: execution expired` forever. A cut page
now ends the slice and keeps the completed pages' progress. A first page cut
before the wallet answers still fails the pass. Host-clock attempts (legacy
rows without `created_at_source`) get their own full-history cohort instead of
widening the window of every wallet-timed attempt pending with them. The gate
floor rises from 2 s to 3 s (`OpenReceive::MIN_RECONCILE_INTERVAL_SECONDS`).

## 0.4.12 - 2026-10-01

Release in lockstep with the 0.4.12 checkout fixes. The Rails Buy a Button
demo's checkout now returns to the method grid on every "Switch payment
method" click. No Rails engine API change.

## 0.4.11 - 2026-09-21

Reconciliation progress is durable and bounded. A capped wallet walk now
stores its window — attempt identities, page offset, view and page
fingerprint — in `OpenReceive::ReconcileScan`, so the next request or worker
resumes where the last one stopped instead of restarting the history, and a
resumed scan is never treated as proof that a payment is absent. Scans carry
a deadline into the wallet request, and fulfillment commits in the same
transaction as settlement.

The default repository maps an unexpected persistence failure to
`HostPersistenceError` (retryable 503, payer instructions withheld) rather
than letting it surface as an unrelated error.

## 0.4.10 - 2026-09-16

Release alongside the packaged checkout fix that shows one amount to send
on a USDT or USDC checkout: the payment breakdown and transaction details
express “You send” and the swap fee in the token and no longer show the
fiat valuation of the deposit, which read as the deposit amount with a typo.
Update `@openreceive/elements` and rebuild the frontend to receive this fix;
upgrading the gem alone does not update the checkout UI.

## 0.4.9 - 2026-09-14

Release alongside the packaged checkout fix that hides the Lightning pane
on “Switch payment method” and reuses the same invoice when Bitcoin is
selected again. Update `@openreceive/elements` and rebuild the frontend to
receive this fix; upgrading the gem alone does not update the checkout UI.

Refresh the bundled Rails integration directions with the method-switch
regression check and guidance to serve the compiled stylesheet without
importing it into the host Tailwind entry. No Rails engine API or settlement
changes.

## 0.4.8 - 2026-09-14

Release alongside the custom element's Lightning invoice loading indicator.
Rails hosts must also update their npm checkout dependencies and rebuild
JavaScript to receive it. No Rails engine API or settlement changes.

## 0.4.7 - 2026-09-13

Version alignment for the BTCPay plugin release; no Ruby behavior changes.

## 0.4.6 - 2026-09-11

Refresh installation and quickstart documentation and package metadata.
The Rails demo places the order id and return link below payment choices and
the Lightning wallet list on mobile, while keeping the desktop sidebar.
Release in lockstep with openreceive 0.4.6 and its live-price request fix;
no Rails engine API change.

## 0.4.5 - 2026-09-07

Release in lockstep with the Python/PHP publishing workflow fixes and complete
WooCommerce integration documentation. Shared HTTP golden fixtures now use
the canonical placeholder definitions. No Ruby public API change.

## 0.4.4 - 2026-09-07

Version lockstep with the 0.4.4 npm release (every checkout image now ships
inside the JavaScript; a Rails host no longer copies `dist/assets` or sets
`asset-base-url`, and the quickstart no longer says to). Ruby changes in this
gem:

- `OpenReceive::ApplicationController`'s header comment is corrected: the
  engine inherits `config.parent_controller` for forgery protection only and
  reads nothing else from it. The quickstart documents what that inheritance
  also brings (every global `before_action`, including redirect-to-login
  filters) and the two remedies.
- The bundled agent skill gains references for Django, FastAPI, Fastify,
  Laravel and Next.js beside Node, Rails and BTCPay Server.

## 0.4.3 - 2026-09-03

Version lockstep with the 0.4.3 npm release (container-query checkout
layout, themed pre-create screens, padded root, money caption).

The opportunistic reconcile pass logs one short line per status poll:
`[openreceive] payment.reconcile.completed: 1 pending attempt_count=1
window=<from>..<until>` — what the pass decided (zero counts dropped, `of N
attempts` when a truncated walk could not reach every hash), the same shape
as the Node engine's line. It replaces the sentence about batched
`list_transactions` windows. Rails' own request logging for the poll route
is unchanged; use `config.log_level` or `Rails.logger.silence` there.

## 0.4.2 - 2026-09-03

Version lockstep with the 0.4.2 npm release (the scoped frontend stylesheet).
No Ruby changes.

## 0.4.1 - 2026-09-02

Version lockstep with the 0.4.1 npm release. First version published from CI
through RubyGems Trusted Publishing (`.github/workflows/publish-gems.yml`)
instead of a maintainer's API key and OTP. No functional change in this gem.

## 0.4.0 - 2026-09-02

Version lockstep with the 0.4.0 npm release. The generated initializer's
`config.authorize` comment now states the resource guarantee:
`context[:resource][:reference]` is always a validated non-empty String
(200 characters or fewer) by the time the lambda runs, and `payment_hash` is
nil except on `payment.check`, `swap.read`, and `swap.refund`. No functional
change.

## 0.3.3 - 2026-09-02

### A missing migration says so, with the fix

When the `openreceive_meta` table is absent, the engine now raises
`OpenReceive::ConfigurationError` naming the exact commands —
`bin/rails generate openreceive:install`, then `bin/rails db:migrate` — and
linking the storage guide, instead of leaking a raw
`ActiveRecord::StatementInvalid` from the first query. The check runs only on
request-serving paths, so `db:migrate`, `db:prepare`, and the generator are
unaffected, and a healed database is retried rather than remembered as broken.

### NWC configuration errors reach Node parity

A missing `NWC_URI` explains the receive-only requirement and links the
get-a-code page (still starting with the pinned "Set NWC_URI"); a malformed
one is framed as "set, but not a valid NWC code" with the parse reason and the
same URL, instead of surfacing the bare parse error. `validate!` failures
(authorize, amount_for, on_paid, rate limiting, opportunistic reconcile) each
state their fix and link the owning guide, and the rate-limiting client-IP
warning links the rate-limiting guide.

### The gem carries the agent skills

At this release, `skills/` shipped in this gem (now supplied by the core
`openreceive` dependency; see Unreleased) — the integrate and debug playbooks for coding
agents, kept byte-identical to the repository tree by
`npm run generate:skills`.

## 0.3.2 - 2026-08-29

No changes to this gem in 0.3.2. The release is the overpaid-deposit refund
mapping in `openreceive-server` and the browser packages' `resumePaymentHash`
resume path; the engine, its generators and the doctor task are byte-identical
to 0.3.1 and ship to keep the one-version-for-everything rule.

The Rails demo at `examples/buttons/server/rails` gained a testkit mode and a
`/checkout/:reference` route in this release. Neither is part of this gem.

## 0.3.1 - 2026-08-28

### The generated allow-all `config.authorize` is no longer silent

`openreceive:install` writes a `config.authorize` that allows every request,
treating possession of the reference as the authorization. It is now the named
constant `OpenReceive::ALLOW_ALL_AUTHORIZE`, for the same reason
`LOGGING_ON_PAID` is a constant: the engine detects it at boot by identity and
warns that anyone holding an order id can mint invoices, poll status and request
refunds for it. Safe only while references are unguessable. The five-minute demo
still works; it just stops being quiet about what it is.

### `bin/rails openreceive:doctor`

Step 0 of the agent directions as one command. It reports credential PRESENCE
only — every line is `set` or `unset`, and no secret is printed, echoed or
partially shown, which is what makes it safe to run in a shared terminal or
paste into an issue. Alongside that: whether `OpenReceive.configure` ran, which
hooks are missing or still the generated placeholders, where the engine is
mounted, and a wallet preflight.

The wallet line is last and best-effort. It builds the service — the same eager
preflight production boot runs, so a missing `NWC_URI`, a dead relay or a
SPEND-CAPABLE connection all answer here rather than on a payer's first checkout
— and reports the failure sanitized rather than raising it, because a doctor
that dies at line six tells an operator less than one that finishes.

"Look for `NWC_URI` in this app's server environment" has a different answer on
every host shape, and in a containerised app grepping the repo finds the name in
a compose file and proves nothing about the value. This asks the process, which
is the only place that always knows.

## 0.3.0 - 2026-08-26

### `config.amount_for` may return a `:description` beside the price

One optional display string — what the payer is buying — returned from the same
hook that already answers the price:

```ruby
config.amount_for = lambda do |reference|
  order = Order.find_by(reference: reference)
  next nil unless order
  { currency: "USD", value: order.total.to_s, description: "#{order.line_items.size} items" }
end
```

The engine peels it off before the amount reaches the minting service, and the
handler echoes it on the prepare and create responses, where both shipped
checkout renderers draw it above the amount. Deliberately one string and not a
line-item schema: OpenReceive owns no orders. The install generator's
initializer documents it inline.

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

- The mounted engine inherits `openreceive-server`'s `POST /checkouts` change:
  the response now carries `payment_methods` alongside `checkout` (HTTP
  contract 0.4.1). No configuration change; hosts using `@openreceive/browser`
  see no difference.

## 0.2.2 - 2026-08-25

The Ruby gems release in lockstep with the npm workspace version. The full
release narrative lives in the repository-root
[CHANGELOG](https://github.com/openreceive/openreceive/blob/master/CHANGELOG.md);
entries here are scoped to this gem.

- **Fixed: the generated migration would not load.** `openreceive:install` wrote
  `class CreateOpenreceiveTables`, but the engine's own acronym inflection makes
  Rails resolve the file name to `CreateOpenReceiveTables`, so
  `bin/rails db:migrate` failed with `NameError` on every install. The template
  declares the class Rails looks for, and a new generator test registers the
  acronym and runs the migration for real.
- **`nwc-ruby` is now a runtime dependency.** Building the client from `NWC_URI`
  is this gem's DEFAULT wallet path, so installing only `openreceive-rails`
  used to boot fine and then 500 on the first checkout with
  `Install nwc-ruby or configure nwc_client.` `config.nwc_client` remains the
  override for hosts bringing their own client.
- **Fixed: the boot preflight failed `assets:precompile`.** An image build is a
  production boot with no wallet secrets mounted, so the eager preflight failed
  the build rather than the deploy. Asset builds are now detected
  (`SECRET_KEY_BASE_DUMMY`, or an `assets:precompile`/`clean`/`clobber` rake
  invocation) and skipped with a log line.
- **Added `config.eager_preflight`** (default `true`) — the supported opt-out
  for any other boot that must come up without wallet secrets. It disables the
  BOOT check only; the wallet is still checked on the first request, and a real
  production boot with no `NWC_URI` still fails closed.
- The generated migration's `payment_hash` check constraint hoists its adapter
  branch to a local, so the first file a developer opens after running the
  generator reads as ordinary Ruby.

## 0.2.1 - 2026-08-24

The Ruby gems release in lockstep with the npm workspace version. The full
release narrative lives in the repository-root
[CHANGELOG](https://github.com/openreceive/openreceive/blob/master/CHANGELOG.md);
entries here are scoped to this gem.

- Packaging only: `npm run release:gem:build` now names the built `.gem` with
  the version RubyGems actually mints, so prerelease versions build and push.

## 0.1.1 - 2026-08-18

- First packaged release of `openreceive-rails`: the mountable engine, the
  engine-owned `OpenReceivePayment` model and reconciliation, and the
  `openreceive:install` generator.
- `config.price_provider` defaults to the built-in live price feed, and swap
  providers auto-build from `LSC_URI_PRIMARY`/`LSC_URI_BACKUP` — matching the
  Node engine's `createOpenReceive` defaults.
