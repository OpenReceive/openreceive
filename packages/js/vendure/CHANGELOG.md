# Changelog

## 0.6.21 - 2026-12-30

Release with the complete 0.6.21 package family. No changes in this plugin's
own code.

## 0.6.20 - 2026-12-30

### Fixed

- The recovery pass reads every paid order of the last week, not the first 50.
- A paid order the shop would not take is tried again every hour for a week.
  After three failed tries it was left until a restart.
- `POST /openreceive/order` takes only `application/json`.
- Errors in the plugin's log lines are redacted.

## 0.6.19 - 2026-12-28

### Security

- A call to your swap provider no longer follows a redirect. The Node engine
  behind the plugin did, so a provider host that answered with one could have
  the signed request, with your API key and its signature, sent on to another
  address. The plugin's own code is unchanged.

## 0.6.18 - 2026-12-28

- No changes to the plugin's own code. Released with the complete 0.6.18
  package family.

## 0.6.17 - 2026-12-28

- No changes to the plugin's own code. Released with the complete 0.6.17
  package family.

## 0.6.16 - 2026-12-27

- No changes to the plugin's own code. Released with the complete 0.6.16
  package family.

## 0.6.15 - 2026-12-26

- No changes to the plugin's own code. Released with the complete 0.6.15
  package family.

## 0.6.14 - 2026-12-20

- No changes to the plugin's own code. Released with the complete 0.6.14
  package family.

## 0.6.13 - 2026-12-19

- No changes to the plugin's own code. Released with the complete 0.6.13
  package family.

## 0.6.12 - 2026-12-17

- **Security: an invoice made in one currency never pays the order after it
  moved to another.** On a channel that sells in more than one currency, a
  buyer could make the invoice while the order was in one currency, move the
  order back to the cart, switch it to another currency, and pay the first
  invoice. The plugin added the payment as the first currency's number of
  minor units, and Vendure counted that number in the order's new currency.
  The plugin now adds no payment when the order's currency is no longer the
  invoice's, and writes one error to the log with the payment and both
  currencies: the money is in the wallet and needs a refund or settling by
  hand. A channel with one currency was not affected.

## 0.6.11 - 2026-12-17

- No changes to the plugin's own code. Released with the complete 0.6.11
  package family.

## 0.6.10 - 2026-12-10

- No changes to the plugin's own code. Through `@openreceive/node` and
  `@openreceive/http` it picks up the 0.6.10 fix: a payment made more than a
  minute after its invoice was made is found on Alby Hub, and payments the
  earlier scan closed as not found are checked against the wallet again,
  once.

## 0.6.9 - 2026-12-09

- No changes to the plugin's own code. Released with the complete 0.6.9
  package family.

## 0.6.8 - 2026-12-02

- No changes to the plugin's own code. Through `@openreceive/node` and
  `@openreceive/http` it picks up the 0.6.8 server fixes: an unreadable
  wallet row no longer lets a paid order expire, an invoice for another
  amount is refused, price-feed and swap-provider reads time out, and a
  malformed `Host` header is the client's 400.

## 0.6.7 - 2026-12-02

- Fixed: an order in a channel's second currency (for example AUD in a USD
  channel) stays in that currency. Vendure prices an order again in the
  request's currency when it moves to payment, and the plugin's order route
  ran in the channel's default; it now uses the order's own currency, for
  the move and for the settled payment it adds.
- Changed: OpenReceive is offered only for an order in a currency the price
  feeds quote. The plugin registers the `openreceive-quoted-currency`
  eligibility checker, and `enable-openreceive` attaches it to the payment
  method (a method that already has a checker keeps its own); POST
  /openreceive/order refuses such an order with a message naming the
  currency. The plugin now prices every currency the feeds quote, the
  channels' own first, so a currency a channel starts selling in needs no
  restart.

## 0.6.6 - 2026-11-29

- No changes to the plugin's own code. Released with the complete 0.6.6
  package family.

## 0.6.5 - 2026-11-29

- Fixed: a payment check that answers "settled" now finds its order placed
  even while the scheduled task is adding that payment to the order; the
  routes wait for any order the plugin is placing before they answer.

## 0.6.4 - 2026-11-29

- No changes to the plugin's own code. Released with the complete 0.6.4
  package family.

## 0.6.3 - 2026-11-27

- No changes to the plugin's own code. Released with the complete 0.6.3
  package family.

## 0.6.2 - 2026-11-26

- No changes to the plugin's own code. Released with the complete 0.6.2
  package family.

## 0.6.1 - 2026-11-26

- No changes to the plugin's own code. Released with the complete 0.6.1
  package family.

## 0.6.0 - 2026-11-24

- No changes to the plugin's own code. Through `@openreceive/node` it picks
  up the 0.6.0 server fixes: a paid order is never handed a new invoice or
  swap deposit address, and only FixedFloat swap calls are counted locally.

## 0.5.0 - 2026-11-16

- No changes to the plugin's own code. Through `@openreceive/node` it picks
  up the swap request guard sized by the provider: with Lightning Swap, 30 new
  swaps and 400 API calls a minute per server process, where every provider
  was held to three new swaps a minute. A provider's 429 is obeyed for the
  wait it names.
- The breaking changes of 0.5.0 are in the API a custom headless checkout is
  built from. A storefront that renders the packaged checkout needs no change.

## 0.4.35 - 2026-11-12

- No changes to the plugin's own code. Released with the 0.4.35 package
  family, whose fixes are in the checkout UI packages.

## 0.4.34 - 2026-11-10

- No changes to the plugin's own code. It picks up `@getalby/sdk` 9 through
  `@openreceive/node`: a relay that accepts a wallet request and never
  acknowledges it now fails as `TIMEOUT` instead of `WALLET_UNAVAILABLE`. Both
  are retryable.

## 0.4.33 - 2026-11-09

- No changes to the plugin's own code. It picks up the engine fixes of 0.4.33:
  a checkout reopened for a paid order opens on its receipt, a relay handshake
  slower than 3 s no longer fails the checkout, and a relay that stops answering
  reaches the buyer as a retryable 503.

## 0.4.32 - 2026-11-07

- Added: this changelog now ships in the npm package, for Vendure's plugin
  directory, and the plugin class carries the `@category Plugin` tag the
  directory builds its docs from.
- Fixed: a wallet that was down when the plugin started no longer leaves a
  relay connection open on each retry. The wallet check now closes the client
  it built when it fails.
- Fixed (checkout): a failed Bitcoin invoice shows a Try again button, a
  wallet that did not answer shows the payer one plain sentence, and the swap
  breakdown's first row reads "Total" with the order's own amount.

## 0.4.31 - 2026-10-20

- Changed: new npm keywords, metadata only: `stablecoin`, `usdt`, `usdc`,
  `payment-gateway`, `self-hosted` and `bitcoin-payments`. USDT and USDC
  still arrive only through a configured swap provider, as BTC over
  Lightning in the merchant's wallet.

## 0.4.30 - 2026-10-19

- Added: `@openreceive/vendure`, a plugin and payment method
  handler for Vendure 3.3+ (Node 22.12+, PostgreSQL, MySQL or MariaDB). Add
  `OpenReceivePlugin` from `@openreceive/vendure/plugin` to vendure-config.
  The buyer pays at the storefront's checkout before the order is placed:
  `POST /openreceive/order`, with the buyer's Vendure session, moves the
  active order to ArrangingPayment and answers its reference, the order's
  code, currency and amount due, so a changed cart gets a new invoice. Only
  that session, or the signed-in customer who owns the order, may pay it.
  Once the payment settles, the plugin adds a settled Vendure payment (the
  payment hash as transaction id) under a lock on the order, and Vendure
  places it; the Shop API's `addPaymentToOrder` cannot add one. A scheduled
  task on the worker, every minute, places orders whose buyer left. The
  plugin keeps its attempts in Vendure's database over Vendure's own
  connection, and a migration creates the two tables when the server runs
  its migrations. `dist/enable-openreceive.js` creates the payment method
  through the Admin API. A refund made in the dashboard stays pending. Docs:
  the Vendure quickstart with the code for Vendure's Next.js starter, and
  agent directions (/agent-directions/vendure.md, `references/vendure.md`
  in the skill). A trial platform (trials/platforms/vendure) runs Vendure
  3.8, its worker and the Next.js starter, and a CI lane runs the plugin
  against a real Vendure server on PostgreSQL.
