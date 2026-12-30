# Changelog

## 0.6.21 - 2026-12-30

### Added

- **Checkout: an invoice that failed or expired says so.** The checkout shows
  "Invoice no longer valid" with Start over; the QR code, Copy and the
  countdown go. It showed the dead invoice as if it could still be paid.
  Headless: the model keeps `phase: "failed"`, and `ensureLightning()` makes a
  new invoice and does not hand back the failed one. React's screen-reader
  announcer no longer repeats the last countdown reading.
- **Checkout: `refund-only` on `<openreceive-checkout>` (`refundOnly` in React,
  Vue, Svelte and Angular) shows the refund of one swap on an order that takes
  no payment any more.** With `resume-payment-hash` it shows that swap's
  refund screens, and nothing when no refund is owed. It asks only
  `swaps/status`, every 15 seconds, never creates or checks a payment, and
  never reports one. `@openreceive/browser/headless` gains
  `openRefundOnlyCheckout`, `isSwapRefundState` and
  `OPENRECEIVE_REFUND_ONLY_POLL_INTERVAL_MS` for a custom UI. Its refund screens
  tell the payer to bookmark the page and show the page's address;
  `resumable="false"` keeps "Do not close this tab" for a page that will not
  open a second time.
- **PHP: `OpenReceive\Server\ReturnAttempts` tells a shop page which attempt
  to reopen and which swaps may still owe a refund** (30 days after the swap's
  expiry, at most three).
- **WooCommerce, Easy Digital Downloads: a payer who is owed a swap refund
  finds the refund screen again after the order was cancelled or paid another
  way.** On the order's pay link, its order-received page and the order under
  My Account (WooCommerce), and on the order's receipt (Easy Digital
  Downloads). Only someone with the order's link, or signed in as its customer,
  sees it; an order that belongs to an account shows it only to that customer,
  signed in. When a payer started more than one swap for an order, the pay page
  keeps the refund screen of the earlier ones above the checkout.
- **Magento, Shopware, Sylius, HikaShop, PrestaShop, thirty bees, LiteCart: the
  order's page reopens the payment a customer had started, and shows the
  refund screen of an earlier swap, also after the order is paid or
  cancelled.** Magento and Shopware: the pay page. Sylius: the pay page, the
  thank-you page and, once the order is paid or cancelled, the order's own
  page. HikaShop: the thank-you page and the order's page. PrestaShop and
  thirty bees: the order confirmation and the order's page in the customer's
  account; guest order tracking is unchanged and never shows a refund screen.
  LiteCart: the payment page, and for a paid order the order's own page.
- **Paymenter, FOSSBilling, Grav: the pay page reopens the payment a customer
  had started, and shows the refund screen of an earlier swap while the order
  is unpaid.** FOSSBilling: an admin who opens a client's invoice does not see
  the client's refund screen.

### Fixed

- **Checkout: a checkout inside a page's own form keeps its refund form.** On
  a page that prints `<openreceive-checkout>` inside a `<form>` of its own
  (HikaShop's order page, and any Vue, Svelte or Angular page that does the
  same), Chrome, Edge and Safari dropped the checkout's own form. "Review
  refund address" did nothing, so a payer owed a swap refund could not ask for
  it there. Firefox and the React checkout were not affected.
- **HikaShop: the checkout on an order's page sits below the order's details,
  outside HikaShop's form.**

## 0.6.20 - 2026-12-30

### Security

- **LiteCart: a backend user without the Modules permission could replace the
  shop's wallet code.** LiteCart asks a payment module for its settings on its
  storefront checkout pages too, where it has checked nobody's permission, and
  the module took a posted code from any signed-in backend user. The module now
  checks LiteCart's own user permission and form token before it accepts a
  code. Found by reading LiteCart 2.7.3; a full administrator was never at risk
  from another site.
- **Laravel: `OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC=no`, `off` or a typo no longer
  allows a wallet that can spend.** The shipped config cast the value to a
  boolean, and any text Laravel does not know reads as true. Only `true`, `1`
  and `yes` turn the override on now. A `config/openreceive.php` you published
  earlier keeps the old `(bool)`: remove it. WordPress had the same reading for
  `define('OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC', 'false')`; fixed too.
- **Grav: a page behind Login's access rules sells and opens nothing to a
  visitor who may not read it.** The plugin's own routes answered before Login
  checked the page.
- **Grav: two paywalls or downloads for the same thing at different prices no
  longer open with the cheaper payment.** The later one is not sold, and Doctor
  says which.
- **BTCPay Server plugin, .NET: a wallet that refuses the connection check for
  any reason other than "not supported" fails the wallet check.** A refusal
  such as "unauthorized" passed it.

### Fixed

- **Cloudflare Workers: a shop with a swap provider code now offers USDT, USDC,
  SOL and ETH.** On Workers the checkout showed Bitcoin only, and neither the
  payer nor the shop owner saw an error: no request ever reached the swap
  provider. This affected every JavaScript shop on Workers with
  `LSC_URI_PRIMARY` set; apps built with Lovable and Base44 run on Workers.
  Shops on Node were not affected, and Bitcoin payments worked throughout.
  Update the `@openreceive/*` packages and deploy again; nothing else changes.
  A shop that passes its own `fetch` as `priceFetch`, or as the `fetch` of a
  swap provider it builds itself, had the same failure on Workers and is fixed
  too. Workers refuses a `fetch` that is called as a method of another object,
  which Node allows, so no test on Node saw it. A Worker in our CI now gets its
  coin list and a USDT price from a test swap provider on every run.
- **Checkout: a paid order reopened on the shop's page shows the receipt.** A
  payer who paid and then came back to a page that carries the Lightning resume
  attributes (WooCommerce and Easy Digital Downloads render them) saw "Could
  not start checkout", and the settled event did not fire. The checkout now
  opens on the receipt and sends no create request for a paid order. A
  Lightning resume the server refuses opens the payment methods, not an error.
  Element, React, Vue, Svelte and Angular.
- **Shopware, Sylius, PrestaShop, thirty bees, HikaShop, Magento, nopCommerce:
  a payment for an older total no longer marks the order paid in full.** An invoice stays
  payable after the order behind it changed. The plugin now compares what the
  invoice was made for, amount and currency, with the order as it is when the
  payment arrives, as WooCommerce, Easy Digital Downloads and Vendure already
  did. When they differ the order is flagged for the shop owner
  (Shopware: Paid (partially); PrestaShop and thirty bees: Payment error;
  Magento: On Hold; Sylius, HikaShop and nopCommerce: left unpaid with a note)
  and the payment is still recorded.
- **Every engine: a wallet time with a fraction of a second is read as its
  whole second.** Node and .NET already did this. PHP, Python and Go refused
  such a row, so a payment from a wallet that reports `settled_at:
  1717171717.5` never settled there. Amounts must still be whole millisats;
  Ruby cut a fractional amount down and now refuses it.
- **Node, PHP, Python, Ruby, .NET: a payer no longer reads the wallet's own
  error text.** When a wallet call failed, the response carried the wallet's or the
  relay's words, which can name the relay. The payer now gets the fixed
  sentence for the error code, as in Go, and the words go to the server log
  with the request id.
- **Node: `typeOrmDb` on PostgreSQL returns rows for `UPDATE … RETURNING`.**
  TypeORM answers an UPDATE or DELETE with `[rows, count]`, so the guard the
  scaffold writes into `onPaid`, `if (claimed.length === 0) return;`, never
  fired.
- **Node: a body parsed by `express.raw()` is read as it was sent.** Every POST
  was answered 400 on a host that mounts the raw parser before OpenReceive.
- **Node: `payments/check` no longer carries `coverage_started_at`,** a field
  the API description does not have.
- **Medusa, Vendure: the recovery pass reads every paid order of the last
  week,** not the first 50.
- **Rails: the install migration works on MariaDB, and payments can be stored
  there.** The migration stopped at `REGEXP_LIKE` and left the tables without
  their checks, and the checkout data column was written in a form MariaDB
  refused. On MySQL and MariaDB the tables are now made in one statement each.
- **Rails, Django, SQLAlchemy on MySQL and MariaDB: order references that
  differ only by case are separate orders.** `ab3X` and `AB3x` were one order.
  Existing installs: see "References that differ only by case" in the
  [storage guide](docs/guides/storage.md); Django runs `manage.py migrate
  openreceive`.
- **Django: `ATOMIC_REQUESTS = True` no longer breaks checkout.** On MySQL and
  MariaDB every new checkout failed after the wallet had made an invoice. The
  OpenReceive views now run outside the request-wide transaction, and a call
  inside your own `transaction.atomic()` on those databases is refused before
  the wallet is asked.
- **Python: a relay that connects and never answers no longer uses up the
  whole call** when the wallet code names more than one relay.
- **Python, Go: a wallet check refused because of the wallet's info event
  passes once the wallet is corrected,** without restarting the app.
- **Rails, .NET: `payments/check` for an invoice seen unpaid carries the time
  it was observed.** It was `null`, against the API description.
- **.NET: a swap provider answer is refused when the HTTP client you supplied
  followed a redirect.** The engine cannot stop a client of yours from
  following one, so keep `AllowAutoRedirect = false` on it.
- **.NET: a price feed number with an exponent beyond ±40, or longer than 100
  characters, is refused at once,** as in Go.
- **ASP.NET Core: after a failed wallet check the next one waits 1 second,
  doubling up to a minute,** where every request asked the wallet again. The
  doctor still checks at once.
- **.NET: the engine checks the id and signature of every wallet event itself,**
  also in the BTCPay plugin's wallet client. The Nostr library's own client
  already dropped a forged event; another client passed to the engine did not.
- **WordPress: after the site's keys (salts) change, the settings page opens.**
  It says the saved code must be entered again and lets you save it; checkout
  hides OpenReceive until then.
- **WooCommerce, Easy Digital Downloads: an order in a currency other than the
  store's current one is priced in its own currency.** It got an error page.
  An order in a currency OpenReceive cannot price shows "payment method not
  available".
- **Laravel: `DB::transaction()`, Eloquent saves and `DB::afterCommit()` work
  inside `onPaid`.** An order whose `onPaid` opened a transaction was never
  marked paid.
- **Paymenter: the admin area saves a new wallet code only after the wallet
  answered as receive-only,** as `openreceive:configure` already did.
- **PHP: with the spend-capable wallet override on, the server logs a warning
  and `doctor` reports the wallet check as failed,** as on Node.
- **Magento: an order with only virtual or downloadable products gets its
  order and invoice emails.**
- **Shopware: a long-running message worker picks up a changed wallet code
  without a restart.**
- **PrestaShop: four fixes thirty bees already had.** The payment tables are
  always InnoDB, "Place order" is a POST and a double click makes one order,
  error text on the settings page is escaped, and a payment recorded on the
  order by hand is taken off what the checkout charges. PrestaShop and thirty
  bees record an order payment in the currency the customer was charged in.
- **React: a refund review or confirmation that fails shows the reason under
  the address field,** as the element does.
- **Element: "Payment received" and "Invoice expired" are announced to screen
  readers; `theme="system"` follows the system colour scheme** (it was always
  light); with two checkouts on one page, each theme toggle changes its own.
- **Copy invoice shows "Copy failed" when the browser refuses the clipboard.**
- **Starters (Next.js, Express, Hono, NestJS, Nuxt, Flask, ASP.NET Core): the
  order page hides the order's price while a swap is waiting to be paid.**
- **Docs.** The Next.js quickstart no longer prints the order total beside the
  checkout. The ASP.NET Core, Go, Laravel, Symfony and plain PHP quickstarts
  unpack the standalone checkout with `--strip-components=1`, so the script
  URL they give works. The plain PHP quickstart builds the engine only for
  `/openreceive` requests. Both .NET READMEs add `MapOpenReceive` after
  `openreceive install`. The API reference has a complete Node notifications
  worker, says where `onPaid` finds the paid amount, and no longer names
  `createSwapFeeBreakdown`. The storage guide has the `ALTER TABLE` for MySQL
  installs made before 0.6.8. The environment variables guide covers every
  engine. The README's first example needs only the packages its install line
  names. The WordPress.org readme says QR code and copy button, not "a wallet
  link".
- **LiteCart: a payment for an older total no longer marks the order paid.**
  The order stays in "Awaiting Bitcoin payment", and a staff comment says what
  arrived and what the order comes to now.
- **Paymenter, FOSSBilling: a payment made in another currency than the invoice
  has now is never recorded as the invoice's full amount.** Nothing is
  recorded, and the log names the invoice and what arrived.
- **BTCPay Server plugin: an invoice whose wallet gave no creation time is not
  closed as unpaid without one last full read of the wallet's history.** Such
  an invoice, paid after its first check, could be closed for good.
- **Every engine: a wallet reply to a history request that carries no result
  fails the check,** where it read as "nothing was paid" and could close an
  unpaid-looking order for good. **Node, .NET: a wallet row with `fees_paid:
  null` is read;** it was skipped as unreadable.
- **Swaps with a backup provider: the quote and the order go to the provider
  whose coins the payer was shown** (Node, PHP, Python, Ruby, .NET; Go and the
  BTCPay plugin already did). With the primary away they could still go to it,
  and the payer got an error for each coin.
- **Swaps: a provider that answers its rates address with a web page or an
  empty list counts as down, so the backup takes over** (every engine). **A
  provider outage answers 503 "try again", not 500** (Node, PHP, Python, Ruby,
  .NET), also while the failure is remembered. **BTCPay shows the backup
  provider's coins in the same answer when the first is down.**
- **.NET: the payment method list, and the checkout with it, no longer fails
  when every swap provider is down or a provider does not offer one of the
  coins.** It answered 500.
- **Node, .NET, BTCPay Server plugin: answers from swap providers and price
  feeds are read up to a fixed size** (4 MiB, 64 MiB for the rates list, 1 MiB
  for prices), as Go does.
- **A paid order is not offered a second invoice or a swap when the wallet's
  clock runs ahead of the server's** (Node, Go, Python, Ruby, and the PHP
  `Service`; the .NET and PHP engines already did). The check before a new
  invoice or swap stopped at the server's own time plus a minute; it now ends
  where the regular scan does, by the wallet's clock.
  `service.reconcilePayments` without `until` follows the same rule.
- **Go: `payments/check` no longer answers `pending` for a payment another
  process recorded while the request ran.**
- **PHP, Python: `payments/check` for an invoice seen unpaid carries the time
  it was observed,** as Rails and .NET above.
- **Node: `typeOrmDb` on SQLite runs payment transactions one at a time;** two
  at once could undo a committed payment write. **`knexDb` on SQLite returns no
  rows for a write.**
- **Every engine: a settlement pass that uses its whole time keeps its
  result.** The pass held its lease for 10 seconds, counted in whole seconds,
  against a pass of up to 9, so a pass that began late in a second lost its
  last save. The lease is now the pass's limit plus two seconds.
- **Medusa, Vendure: a paid order the shop would not take is tried again every
  hour for a week.** After three failed tries it was left until a restart.
  **Medusa: a session paid twice names the first payment.** **Vendure: `POST
  /openreceive/order` takes only `application/json`.** Errors in both plugins'
  log lines are redacted.
- **PrestaShop, thirty bees, HikaShop, LiteCart: the codes can be saved again
  after the shop's encryption key changed.** The settings page said "save the
  code again" and then refused the save with the same message.
- **Magento, PrestaShop, thirty bees, HikaShop, Sylius, LiteCart, Paymenter,
  FOSSBilling, Grav: a swap provider code that is not one is refused when it is
  saved.** Saved as typed, it stopped every checkout, Lightning too. The Sylius
  field named the wrong prefix (`lsc://`).
- **PrestaShop, thirty bees, HikaShop, Magento, LiteCart, Grav: `GET
  /rates?currencies=EUR,USD` answers for those currencies.**
- **Grav: a tag may be priced in any supported currency, whatever the site's
  own is.** Such a tag failed at checkout, and Doctor's price check failed on a
  site that prices in sats.
- **Laravel, Symfony: a new wallet code is checked afresh even when it is for
  the same wallet and relay as the old one.** **Symfony: a long-running worker
  uses a changed wallet code from the next request or message.**
- **PHP: a relay that never finishes a message is disconnected instead of
  filling memory; a dropped MySQL connection no longer hides what a payment
  transaction did.**
- **Every engine: a wallet that sends sub-second times on a new invoice can
  make invoices;** Node, PHP, Python and .NET refused the reply. **A wallet
  code whose public key is in capital letters is read in lower case.**
- **Python: a relay that sends a cut-short message, or hangs up right after
  connecting, no longer fails the call. SQLAlchemy on a `mariadb://` address
  creates the same columns as on MySQL.**
- **FastAPI and the Flask recipe: a missing or malformed wallet code is named
  in the server log, no longer in the response.**
- **Django: the notifications worker replaces a database connection the server
  dropped.** **Rails: the worker refuses an interval of 0 or less,** which ran
  passes back to back or stopped them.
- **Rails: a refused request is answered without a wallet check, and a host
  that is not fully configured answers the JSON error,** with the reason in
  the Rails log.
- **PHP, Python, Ruby, .NET: a `memo` that is not text is ignored,** as in
  Node and Go. **Python, Ruby: the wallet fee is kept in settlement details.**
  **Ruby: `metadata` that is not an object answers 400,** where it made an
  invoice or ended as a 500.
- **ASP.NET Core: the notifications worker keeps trying when the wallet is down
  at startup.** **nopCommerce: while the wallet is unreachable the store asks
  again after a growing wait, not on every page view; a changed store currency
  takes effect without a restart.**
- **Every engine, and the Odoo module: one pending payment row that cannot be
  read no longer stops the others from being checked.** It is skipped and named
  in the log by its payment hash. In Node, PHP, Python and Rails it failed
  every settlement pass for as long as the row stayed pending.
- **PHP, Python, Rails, .NET on MySQL: a connection lost while the order lock
  is released no longer hides what the payment transaction did.**
- **PHP on MySQL and MariaDB: order references are compared exactly,** as in
  the other engines: `Order-1` and `order-1` are two orders. New tables are
  made that way, and lookups check it on existing ones. **.NET on MySQL: the
  same, also for a trailing space.**
- **.NET: a payer who leaves during a swap provider lookup no longer fails it
  for others.**
- **BTCPay Server plugin: a settings request refused for its swap fields no
  longer saves the wallet first; settled invoices are not re-read every hour.**
- **Checkout: "Pay with Lightning instead" on a swap screen shows the invoice
  it creates,** where the payer was sent back to the method list. **"Switch
  payment method" on an expired swap shows the methods,** not an empty
  checkout (element).
- **Checkout: a swap slows its status checks when the server is unreachable or
  asks it to wait, and the error reaches `onError`,** as for Lightning.
  Headless: `createStatusFetcher` rejects on a swap when every status request
  of a poll failed.
- **Checkout element: a reopened unpaid Lightning invoice is asked for once,
  and a fresh invoice is not replaced by the old one. A screen reader hears
  "Payment received" once. A wallet walkthrough open when the payment arrives
  is closed, so Android's Back works. Refund errors and addresses do not carry
  over to the next order.**
- **React `<Checkout>`: one failure reaches `onError` once,** not twice.
- **Vue, Svelte, Angular: a snapshot whose attempt is a swap opens that swap.**
  **`@openreceive/svelte` compiles in projects with `runes: true`.**
- **`polling={false}` no longer shows an endless "Loading currencies…". The
  theme toggle works where the browser blocks site storage.**
- **Per-address limit, every engine: an IPv4 client written as IPv6 in hex
  (`::ffff:cb00:7109`) is counted as that IPv4 address.** **Node: a
  `trustProxyIpHeader` that is not a header name is refused at start.**
- **Node: a start-up that fails after the wallet answered closes its wallet
  connection.**
- **Docs.** The agent directions and both skills no longer name
  `createSwapFeeBreakdown`. The Laravel and plain PHP quickstarts unpack the
  checkout into `public/openreceive-checkout/`: a `public/openreceive/` folder
  made every `/openreceive/…` request a 404 under `php -S`. If you followed the
  old text, move the folder and change the two tags. The Ruby gems' and the
  WordPress plugin's READMEs use full links.

### Changed

- **BTCPay Server plugin 0.4.17.** The plugin keeps its own version and
  changelog (`packages/dotnet/CHANGELOG.md`). It has the BTCPay fixes listed
  above. It reaches the BTCPay plugin directory through Plugin Builder, apart
  from this release.
- **The .NET test wallets refuse a request whose `params` is `null` or
  missing,** as a strict wallet does (`OpenReceive.TestkitNwc` and the test
  suite's scripted wallet).
- **The checkout asks for the payment status at once when the payer comes back
  to the tab,** where it waited for the next poll.
- **`@openreceive/node` exports `walletErrorMessage(code)`,** the fixed
  sentence the HTTP layer sends for a failed wallet call.
- **The Python package ships a `py.typed` marker,** so mypy and pyright read
  its type annotations in your code.
- **The release gate waits up to five minutes for CI to be listed on a new
  commit,** where a publish started right after the push was refused.
- **The three publish workflows keep no checkout token after checkout,** and
  `check:workflows` requires that of every job with an environment or an OIDC
  token.
- **Test and trial lockfiles: tar 8.2.3 and a current node-forge,** for
  advisories published this week. Nothing that is published depends on them.
- **`npm run lint`, `format:check` and `scan:secrets` leave out files git
  ignores,** so they pass in a checkout that holds local notes.

## 0.6.19 - 2026-12-28

### Security

- **Node, .NET, Laravel and Symfony: a swap provider call no longer follows a
  redirect.** These clients followed one by default, so a provider host that
  answered with a redirect could have the signed request, with your API key and
  its signature, sent on to another address. The redirect is now an error, as
  it already was in plain PHP, WordPress, Python, Ruby and Go. FixedFloat's own
  host does not redirect. In .NET, Laravel and Symfony the price feeds use the
  same client: if you set your own price feed URL, set the one that answers
  directly. A .NET app that passes its own `HttpClient` in `ServiceOptions.Http`
  should turn `AllowAutoRedirect` off, and a PHP app with its own PSR-18 client
  should do the same there. Reported by Ugur Celik (ucsurf).

### Changed

- **BTCPay Server plugin 0.4.16.** The plugin keeps its own version and
  changelog (`packages/dotnet/CHANGELOG.md`). It has the redirect fix above,
  and what 0.4.15 was to bring: one Lightning invoice it could not read no
  longer makes BTCPay switch the plugin off for the whole server. It reaches
  the BTCPay plugin directory through Plugin Builder, apart from this release.

## 0.6.18 - 2026-12-28

### Added

- **Go.** A native engine as a Go module,
  `github.com/OpenReceive/openreceive/packages/go`, for Go 1.26 and newer: a web
  shop, an API, a bot, or a program with no web pages. It takes Lightning
  payments into your own wallet, and optionally USDT, USDC, SOL and ETH, which a
  swap provider you configure converts to BTC over Lightning. Records go into
  your own SQLite, PostgreSQL, MySQL or MariaDB database through any
  `database/sql` driver, and your code marks the order paid in the same
  transaction. `openreceivehttp` serves the checkout's routes in `net/http`,
  chi, Gin, Echo and Fiber, and `testkit` has a wallet, a swap provider and a
  clock for your tests. Start with the
  [Go quickstart](docs/guides/quickstart-go.md).

### Fixed

- **Deploying guide: an order in `attention` is not looked at again by itself.**
  The guide said that the next pass records it. It now links the reviewed
  requeue that does.

## 0.6.17 - 2026-12-28

### Fixed

- **`openreceive doctor --db` verifies Supabase with `SUPABASE_CA_CERT`**, from
  the environment or an env file, the way the Supabase guide has your app do
  it. It used to fail with `self-signed certificate in certificate chain` on a
  URL with `sslmode=require`.
- **React: a site's CSS reset no longer strips the checkout's buttons and
  fields.** On a page with Tailwind 3, or with any plain `button { padding: 0 }`,
  "Copy invoice" and "How To Pay" came out as bare text. A rule that names
  elements only no longer changes them. A rule with a class, an attribute or an
  id still does, so a checkout you styled yourself keeps your styles. The filled
  main button still takes its fill and text colour from such a reset, because
  Tailwind 3 before 3.4.2 would otherwise leave white text on white.

### Security

- **PHP: `phrity/websocket` 3.8.3** in our PHP packages and store plugins, for
  two advisories
  ([GHSA-8rjc-p5gq-rxrc](https://github.com/sirn-se/websocket-php/security/advisories/GHSA-8rjc-p5gq-rxrc),
  [GHSA-g3p9-pm9f-r69x](https://github.com/sirn-se/websocket-php/security/advisories/GHSA-g3p9-pm9f-r69x)).
  The library comes with `swentel/nostr-php`. OpenReceive's own connection to
  your wallet does not use it, so no shop was exposed. The store plugins leave
  out the `symfony/polyfill-php82` it now asks for: they need PHP 8.2 anyway,
  and prefixing that package breaks PHP's own `Random` classes.

### Changed

- **Agent directions: the rule against listing the environment is in the first
  lines**, with a safe way to check that one name is set. An agent that read
  only the first part missed it.
- **Two new platform guides: [Base44](docs/guides/base44.md) and
  [Emergent](docs/guides/emergent.md)**, each from a shop built there that took
  a real payment.

## 0.6.16 - 2026-12-27

### Fixed

- **Supabase over HTTPS: checkouts work with Supabase's new defaults.**
  On new projects since 30 May 2026, and on all projects since 30 October 2026,
  Supabase [stopped giving its API roles access to new tables](https://supabase.com/changelog/45329-breaking-change-tables-not-exposed-to-data-and-graphql-api-automatically),
  the server's own `service_role` included. Our migration relied on that, so
  on such a project every checkout answered "Payment storage is not ready",
  and the log blamed the key. The migration now grants the access itself, and
  the log gives the missing statement. If you have this, run
  `grant select, insert, update on table public.openreceive_payments, public.openreceive_meta to service_role;`
  in the SQL Editor, and the same for your own orders table. Tables made
  before the change keep their access, so a shop that takes payments today
  needs nothing.

### Changed

- **Agent directions for Lovable, Bolt and TanStack Start** grant the server
  key access to the app's own orders table, and say why a Cloudflare Worker
  builds the payment stack in each request: a wallet connection kept from an
  earlier request times out.
- **Agent directions no longer tell an agent to stay silent about a wallet
  code pasted into a chat.** Whether to replace it is the owner's choice.

## 0.6.15 - 2026-12-26

### Fixed

- **Ruby: a checkout no longer hangs when a wallet scan reaches its time
  limit.** A checkout and a payment check first read the wallet's recent
  payments, for at most 10 seconds. Reaching that limit while a relay
  connection was in use could leave the request waiting forever: the payer saw
  no answer, and the web server lost that thread until a restart. A slow or
  recovering relay makes it likelier: in a stress test, 8 of 582 scans cut
  short never returned. The scan now ends at its limit every time. This affects
  Rails and Rack shops up to 0.6.14. A Rails shop updates with
  `bundle update openreceive-rails`.
- **Guides and agent directions: a payment time is Unix seconds.** The Astro,
  SvelteKit, Nuxt, React Router, TanStack Start, NestJS, FastAPI and Lovable
  guides stored `paidAt` without saying so. In a shop whose column is a date,
  the write failed and no order turned paid. If you followed one of them with
  such a column, convert the value, for example with `to_timestamp($1)`.
- **Grav plugin: the bundled WebSocket library is 4.1.1.** An advisory covers
  the server part of 4.1.0. The plugin uses only the client part.

### Changed

- **Agent directions offer the `.env` file first for wallet and swap codes**,
  tell the agent to rebuild the running shop and check that one, and keep
  helper functions out of Laravel's route files.
- **BTCPay Server plugin 0.4.15.** The plugin keeps its own version and
  changelog (`packages/dotnet/CHANGELOG.md`). One Lightning invoice it could
  not read no longer makes BTCPay switch the plugin off for the whole server.
  It reaches the BTCPay plugin directory through Plugin Builder, apart from
  this release.

## 0.6.14 - 2026-12-20

### Added

- **A thirty bees module.** `openreceive-thirtybees-<version>.zip` adds an
  OpenReceive payment option to a thirty bees 1.7.0 store, on PHP 8.2 or 8.3.
  The customer pays by Bitcoin Lightning, or by an optional swap from USDT,
  USDC, SOL or ETH, on thirty bees' own order confirmation page; the payment
  is recorded on the order in the same database transaction that settles it,
  and the order moves to "Payment accepted". Store credit is taken off what
  the checkout charges, and a back-ordered product's order is paid too. thirty
  bees' own scheduler records a payment whose customer left the page. The
  module's `cli.php` installs, configures and checks it, since thirty bees has
  no console. Guide: [thirty bees quickstart](docs/guides/quickstart-thirtybees.md);
  agent directions at `/agent-directions/thirtybees.md`.

- **A LiteCart module.** `openreceive-litecart-<version>.zip` adds an
  OpenReceive payment option to a LiteCart 2.7 store, on PHP 8.2 or later. The
  customer places the order in LiteCart's checkout and pays on the next page,
  by Bitcoin Lightning or by an optional swap from USDT, USDC, SOL or ETH. The
  payment page has its own link, so it opens again later and on another device,
  and it keeps working when the customer's session has ended. LiteCart stores
  module settings as plain text; the module keeps the wallet and swap codes out
  of them, encrypted under a key outside the database. LiteCart's own jobs
  record a payment whose customer left the page. Guide:
  [LiteCart quickstart](docs/guides/quickstart-litecart.md); agent directions
  at `/agent-directions/litecart.md`.

- **A Grav plugin.** `openreceive-grav-<version>.zip` lets a page of a Grav 2
  site take payments, with no shop and no other plugin: a pay button, a paid
  download, or a paywall that opens the rest of the page, each written as a tag
  in the page. Visitors need no account. They pay by Bitcoin Lightning, or by
  an optional swap from USDT, USDC, SOL or ETH, and what they paid for opens in
  the same page, stays open in their browser, and opens on their other devices
  through a link. What is sold is never in the page, its Markdown version, feeds
  or the cache before it is paid for. Guide:
  [Grav quickstart](docs/guides/quickstart-grav.md); agent directions at
  `/agent-directions/grav.md`.

### Fixed

- **PHP: OpenReceive works where the host turns `allow_url_fopen` off.** Many
  shared hosts do. The PHP engine reached the wallet's relay, the price feeds
  and the swap provider through PHP's URL wrapper, which that setting closes,
  so saving a wallet code failed with "Configured NWC relays are unavailable"
  in every PHP package and store plugin. The engine now opens the relay
  connection on a plain socket there, and makes its other requests through the
  curl extension. Nothing changes where the setting is on.
- **PrestaShop: a back-ordered order can be paid.** In a shop with PrestaShop's
  backorder status turned on (it is off by default), an order with a product
  out of stock moves to "On backorder (not paid)" as it is placed, and its
  confirmation page showed no checkout. The module now takes its payment
  there, then moves the order through "Payment accepted" to "On backorder
  (paid)", as PrestaShop does for an order paid at checkout.
- **FOSSBilling's extension directory accepts the module ZIP again.** The
  directory now takes only manifest version 1 and refuses any other key, so
  `openreceive-fossbilling-module-<version>.zip` carries its `manifest.json`
  in that form. FOSSBilling 0.8 does not read it in full: after an install
  from the directory, its Extensions page shows "by Array" and no icon.
  `openreceive-fossbilling-<version>.zip`, the ZIP installed by hand, keeps
  the form 0.8 reads and shows both. Both state FOSSBilling 0.8.0 up to, not
  including, 0.9: the module does not load on 0.9's unreleased code, which
  renames the core classes modules use. The release build fails if the directory
  would refuse the manifest or the ZIP's size.

### Release notes

- **Two advisories cleared in development lockfiles.** `action_text-trix`, the
  rich text editor that comes with Rails, goes to 2.1.21 in the root, Rails
  example and Rails trial fixture `Gemfile.lock` (2.1.19 and below allow stored
  XSS). It does not ship inside a package: Bundler resolves it for each app.

## 0.6.13 - 2026-12-19

### Added

- **`@openreceive/hono`, Hono middleware.** `app.use("/openreceive/*",
  openReceiveHono({ wallet, storage, amountFor, authorize }))` serves the
  OpenReceive routes in a Hono app over `@openreceive/http`, with the Hono
  Context as `native`. A body that earlier middleware read through
  `c.req.json()` still reaches the routes. On Cloudflare Workers, pass a
  function of the Context: it builds the stack for one request and the
  middleware closes it before the response returns. Hono 4.6 to 5. Tested on
  Node (`tests/hono.test.mjs`, `tests/hono-node.test.mjs`) and on workerd in
  the js-workers lane, which now also runs the new `examples/hono-starter`
  shop end to end. `npm run test:hono-runtimes` runs it on Bun and Deno too.
  Guide: [Hono quickstart](docs/guides/quickstart-hono.md); agent directions
  at `/agent-directions/hono.md`.
- **The Workers test harness gives each Worker its own devtools port**, so two
  Workers under test at once no longer both bind the default one.
- **Both agent skills link openreceive.org.** `integrate-openreceive` and
  `debug-openreceive-payment` name the site, where every supported framework
  and platform is listed, and its guides as web pages for the person the
  agent is helping, near the top. The skills shipped in `openreceive` (npm),
  the `openreceive` gem, the PyPI package and the PHP engine carry the same
  text.

### Fixed

- **The amount under the QR keeps each amount whole.** The caption under the
  QR is held to the QR's width (148 px), and the caption of an order priced
  in money, such as "19,174 sats / $12.00 USD", is wider than that. It filled
  the first line and left "USD" alone on the second, on every platform and at
  every page width; it was reported from Odoo at 1280 px. The caption now asks
  the browser for two even lines (`text-wrap: balance`), so the break falls
  beside the slash and the money amount stays with its currency code. A
  browser without `text-wrap: balance` (before Chrome 114, Firefox 121 and
  Safari 17.5) draws it as before.

### Release notes

- **Dependabot opens fewer pull requests.** A version update now waits until
  the release is seven days old (`cooldown`), and the root npm and Ruby
  lockfiles get one security pull request for all open advisories, not one
  per advisory. The other lockfiles (tests, examples, trial fixtures) get one
  per ecosystem only while the repository setting "Grouped security updates"
  is on; the file says why they are not listed in it.
- **Test and trial-fixture lockfiles: the advisories with a clean fix are
  cleared.** The Bolt fixture pins vite 7.3.8 and react-router 7.18.7, the
  Lovable fixture vite 8.3.8. The Nuxt test app and fixture override
  `tar` to 8.0.2 (it came in at 7.5.24 under `@mapbox/node-pre-gyp`), and
  the Vendure test server and fixture override the `ws` that
  `@nestjs/graphql` pins exactly, to 8.23.2. Every version taken is at
  least seven days old. No released package changes.
- **Two advisories cleared in development lockfiles.** `paragonie/sodium_compat`
  goes to 2.6.0 in the Laravel example's, the Laravel adapter's and the PHP
  engine's `composer.lock` (2.5.2 and below accept non-canonical base64), and
  `crass` to 1.0.10 in the root, Rails example and Rails trial fixture
  `Gemfile.lock` (CSS sanitizer bypasses). Neither ships inside a package:
  Composer and Bundler resolve these for each app.

## 0.6.12 - 2026-12-17

### Security

- **PHP: the bundled Guzzle is 7.19.1.** The plugin ZIPs for WordPress,
  PrestaShop, Paymenter, FOSSBilling, HikaShop and Magento carry their own
  copy of Guzzle, which the wallet connection uses, and it was 7.15.5. Six
  advisories published between 2026-11-17 and 2026-12-17 name that version,
  one of them rated high (a `Proxy` request header taken as the HTTP proxy on
  CLI application servers), and one more names `guzzlehttp/psr7` 2.x before
  2.13.4. The ZIPs now carry Guzzle 7.19.1, psr7 2.13.8 and promises 2.6.2.
  Updating the plugin is the whole fix on those six. A Laravel, Symfony,
  Sylius, Shopware or plain PHP site resolves Guzzle in its own
  `composer.lock`: run `composer update guzzlehttp/guzzle guzzlehttp/psr7`.
- **Vendure: an invoice made in one currency never pays the order after it
  moved to another.** This held only on a channel that sells in more than one
  currency. A buyer could make the invoice while the order was in one
  currency, move the order back to the cart, switch it to another currency,
  and then pay the first invoice. The plugin added the payment as the first
  currency's number of minor units, and Vendure counted that number in the
  order's new currency: an invoice for 1,500.00 of a cheap currency settled
  an order of 1,500.00 of a dear one. The plugin now adds no payment when the
  order's currency is no longer the invoice's. It writes one error to the
  shop's log with the payment and both currencies, because the money is in
  the wallet and needs a refund or settling by hand. A channel with one
  currency was not affected. Update `@openreceive/vendure`.

### Fixed

- **PHP and .NET: swaps work with a FixedFloat code from FixedFloat's own host
  (`ff.io`).** These two engines sent their signed requests to a swap provider
  with no `Accept` header, and FixedFloat's host answers such a request with
  403 and an HTML page. The shop could not read the provider's coin list
  ("FixedFloat ccies returned invalid JSON."), so with an `ff.io` code alone
  checkout offered no coins, and as the first of two codes it was skipped on
  every checkout. This held on every PHP host and in the BTCPay Server plugin,
  ASP.NET Core and nopCommerce. A Lightning Swap code was not affected, and
  neither were the Node, Ruby and Python engines, whose HTTP clients add the
  header themselves. Every engine now sends `Accept: application/json`.
- **Python: the wallet check asks the wallet what this connection may do.**
  The Python engine (Django, FastAPI, Flask, Odoo) read only the wallet
  service's public info event and never sent a request under the code's own
  secret. Two things followed. A hub that serves many apps lists spend
  methods in that event for all of them, so a receive-only code from such a
  hub was refused as able to spend. And a code with a wrong secret passed the
  check and the doctor, then failed at the first checkout. The check now
  sends `get_info`, as the Node, PHP, Ruby and .NET engines do, and reads
  the method list from its answer. The event still chooses the encryption,
  and stands in for the list only when the wallet has no `get_info`.
- **.NET: a wallet history page with an unreadable row no longer counts as
  proof that an invoice is unpaid.** When a page of the wallet's history
  held a row the engine could not read, the scan that feeds the BTCPay Server
  plugin still counted the walk as complete. A watched invoice past its
  expiry was then dropped from the watch, and the plugin's recovery pass
  closed it as unpaid for good, though the unreadable row could have been
  that invoice, paid. Such a walk now proves nothing, and the invoice stays
  watched. The check that answers a checkout already worked this way.
- **.NET: only the wallet's own info event is read.** The engine took the
  newest event a relay returned for its info request without checking who
  signed it, so a relay could choose the encryption for the connection. It
  now takes only a kind 13194 event signed by the wallet, as the PHP engine
  does. No reply or payment could be forged this way.
- **Magento: `openreceive:doctor` on a new install says when the first cron
  run is due.** Seconds after `bin/magento cron:install` it printed "Last cron
  run: never, so set up Magento's cron", which read as a failure. It now says
  the first run comes within three minutes, and what it means if the line has
  not changed after that.
- **Shopware: `openreceive:doctor` on a new install says when the scheduled
  task first runs.** It printed "status queued, last run never" beside
  "OpenReceive is ready." It now says the first run comes within five minutes
  once Shopware's scheduled tasks run, and names the two ways to run them.

### Changed

- **The checkout has the same size on every theme.** The checkout's
  stylesheet was written in `rem`, and `rem` is the font size of the page's
  root element, which a component cannot change. Magento's Luma theme sets
  that to 62.5%, so the whole checkout was drawn at 62.5% there: text,
  spacing, buttons and the QR code. The build now writes every length in
  pixels, at the browser's default of 16 pixels per `rem`. A page at the
  default looks as it did. The browser's zoom still scales the checkout; a
  larger default font size set in the browser no longer does.
- **"Payment received" stays for two seconds on every platform, then the
  platform's own page takes over.** WooCommerce and Easy Digital Downloads,
  Magento, Shopware, PrestaShop, Sylius, HikaShop, Paymenter, FOSSBilling and
  Odoo left the screen at once, nopCommerce after a second and a half. On
  Shopware the customer now goes on to Shopware's own page for a finished
  order in place of the same pay page loaded again. On PrestaShop the page
  that follows opens at its top.
- **Odoo: the payment page shows the amount once.** The page had a heading
  with the order's total and its reference above the checkout, which shows
  both itself. On a swap screen that put the shop's total beside the amount
  to send in the chosen coin. The heading is gone.
- **Agent directions: the download is saved to a file.** The first block of
  each directions file told the agent to print the file with `curl`, and a
  shell tool cuts output that long. It now saves the file as
  `openreceive-directions.md` and tells the agent to read it in parts and
  delete it at the end. The cover page each `/agent-directions/<stack>.md`
  serves gives the same command.
- **Shopware: the install commands are one per line** in the site contract,
  so the integration page shows three commands in place of one long sentence.

### Release notes

- **How the `ff.io` defect shipped, and what now stops it.** Every swap test
  ran against the test swap provider in this repository, which answered any
  request. Three changes. The test swap provider now turns away a request
  with no `Accept` header with the same 403 and HTML page. Each engine has a
  read-only check against the real swap services (`npm run test:live:swap`
  and its PHP, Python and Ruby twins): it reads the coin list and one price
  and makes no order. `npm run test:live:gate` runs all four, and the first
  run is what found this defect.
- **The live wallet gate runs on GitHub for every release.** Release Dry Run
  now calls a Live Wallet Gate workflow, the only workflow that holds a wallet
  or swap code. The codes are secrets of a `live-wallet` environment that only
  `master` and `v*` tags can reach, and `npm run check:workflows` refuses any
  other workflow that names them. A release tag whose gate is red is not
  published. The release run passes the environment's codes on with
  `secrets: inherit`, which the same check requires on that one job and
  refuses on every other: without it a called workflow reads them as empty
  strings. This release's first tag run failed that way, before anything was
  published, and the tag was moved to the commit that added the line.
- **The gate takes only `pending` as proof, and the stamp checks every step.**
  A wallet step passed on any status word after "Initial payment status:",
  and the smokes print `scan_incomplete` and exit 0 when the walk through the
  wallet's history did not finish. The proof is now `pending`, the one answer
  that shows the wallet was asked about the invoice just made and found it.
  `release:stamp` checked the record's version and source only; it now also
  requires every step of today's gate in the record, and the source it
  compares includes the gate's own scripts and the protocol vectors.
- **No registry is published to from a red commit.** Only the npm workflow
  checked that CI and Release Dry Run had passed on the tag's commit; the
  gems, PyPI, Composer and NuGet workflows published on approval alone. All
  four now start with a job that waits for both and fails if either failed,
  and the approval is asked for only after it passes. A manual run of the
  gems or PyPI workflow off a tag is refused, as the other three already were.
- **CI builds a new WordPress shop on every push.** The `wordpress / new-shop`
  job installs the plugin ZIP on a brand-new WordPress and saves a code from
  the strict test wallet, the wallet that refuses a malformed request. Until
  now that ran only on the release machine.
- **BTCPay Server plugin 0.4.14.** The plugin keeps its own version and
  changelog (`packages/dotnet/CHANGELOG.md`). 0.4.14 holds everything since
  0.4.13 of 2026-10-01, the three .NET fixes above among them, and was run
  through its full browser suite on BTCPay Server 2.5.1. It reaches the
  BTCPay plugin directory through Plugin Builder, apart from this release.
- **The new-shop test installs the ZIP itself.** It ran the plugin from the
  build folder. It now installs the built ZIP with `wp plugin install`, so a
  file the packaging leaves out, or one it should have left out, fails the
  test.
- **Vendure's tests switch an order's currency after its invoice is made**,
  against a real Vendure server, and check that nothing is added to the
  order.
- **A test fails if a `rem` length is left in a built stylesheet.**
- **CI audits what the ZIPs carry.** A new `php-bundled-audit` job runs
  `composer audit` over the seven PHP packages whose dependencies ship inside
  a ZIP, without their development dependencies, and fails on any advisory.

## 0.6.11 - 2026-12-17

### Fixed

- **PHP: a shop can connect a wallet that checks the request's shape, such as
  Rizful.** Since 0.6.8 the wallet check that runs when a code is saved, and
  again whenever its ten-minute cache runs out, sent `get_info` with
  `"params":[]`. NIP-47's `params` is an object, and PHP writes an empty array
  as a list. Rizful refused the request ("Invalid request format"), so saving
  a Rizful code failed on every PHP host: WooCommerce, Easy Digital Downloads,
  Magento, Shopware, PrestaShop, Sylius, HikaShop, Laravel, Symfony, Paymenter,
  FOSSBilling and plain PHP. A shop that already had a Rizful code stopped
  creating checkouts within ten minutes of updating to 0.6.8, 0.6.9 or 0.6.10.
  A command with no params is now sent as `"params":{}`. The Node, Python,
  Ruby and .NET engines always sent an object and were not affected, nor were
  wallets that do not check the shape, such as Alby Hub. Rizful has read an
  empty `[]` as no params since 2026-12-16, so a shop on 0.6.8 through 0.6.10
  connects to it again without updating.
- **PHP: a wallet's refusal is reported, not a relay timeout.** The PHP client
  read only a reply labelled with the request's own method. Rizful labelled
  the refusal above `error`, so the client skipped the answer it had received,
  waited out its 8 seconds and reported `WalletUnavailableError: NWC request
  could not complete within its total relay budget`. A reply that carries an
  error is now the answer under any label, raised at once with the wallet's
  code and message. As before, a reply is read only after its signature by the
  wallet and its tie to the request have been checked.
- **WordPress: a save the wallet refused says what the wallet answered.** For
  the failure above the settings notice said "the wallet's relay did not
  answer in time ... Press Save again", and pressing Save again could not
  work. The notice now quotes the wallet's message and its code.

### Changed

- **Examples: lockfiles updated for advisories published since 0.6.10.** The
  Laravel example takes Symfony 7.4.27 and Guzzle 7.19.1, the Django example
  Django 6.1.4, and the Rails example protocol-rack 0.23.1. No released
  package changes.

### Release notes

- **How this shipped, and what now stops it.** Every wallet the test suites
  and the agent trials used was one written in this repository, and each
  answered whatever it was sent. The one check against a wallet we did not
  write, the live smoke, was optional and was not run for 0.6.8, 0.6.9 or
  0.6.10; the PHP one fails on each of them in eight seconds. Three changes:
  the test wallets (the scripted ones in the PHP, Python and .NET suites, and
  the testkit wallet service the trials use) now refuse `params` that is not
  an object, as a strict wallet does, and six PHP tests that were already
  there fail on the 0.6.10 client; `npm run test:live:wordpress` installs the
  plugin ZIP on a brand-new WordPress and saves a real wallet's code the way a
  merchant does; and `npm run release:stamp` refuses to date a release until
  `npm run test:live:gate` (every engine's live smoke, then that new shop) has
  passed on the same source. The gate reads each step's output for the line
  that step prints only after the wallet made an invoice and answered the
  scan, because a step that skips also exits 0: on its first run the Ruby
  step passed that way, with no wallet library installed.
- The live wallet gate passed for this release against a Rizful wallet: the
  Node, Ruby, Python and PHP engines each made an invoice and found it through
  the production reconcile path, and a new WordPress 7.2 shop with WooCommerce
  11.1.0 and Easy Digital Downloads 3.7.2 saved the code, passed the doctor
  and made an invoice.

## 0.6.10 - 2026-12-10

### Fixed

- **A payment made more than a minute after its invoice was made is found on
  Alby Hub.** The scan that looks for a payment asked the wallet for
  transactions in a time window that ended 60 seconds after the invoice was
  made. Alby Hub applies that window to the time a transaction last changed,
  so it lists a paid invoice at the time it was paid. A payment made later
  than those 60 seconds was in no answer: the checkout kept showing "Waiting
  for payment", the order stayed unpaid, and 15 minutes after the invoice
  expired the paid attempt was closed `expired` with the reason
  `not_found_after_expiry`, with the money in the wallet. A payer who paid
  within the first minute was not affected. A swap, where the provider pays
  the invoice minutes after it is made, was missed the same way. The window
  now ends at the invoice's expiry plus the 15-minute grace, the moment the
  attempt may be closed. Affects every engine (Node, PHP, Ruby, Python, .NET)
  and every store plugin built on them, in all versions from 0.4.11 through
  0.6.9, when the wallet is Alby Hub v1.15.0 (March 2025) or later: that Hub
  release changed its transaction list to filter by update time. Wallets that
  filter by the time the invoice was made were not affected. Reported in
  [#210](https://github.com/OpenReceive/openreceive/issues/210).
- **Attempts the old window closed are checked against the wallet again,
  once.** The first reconciliation pass after the upgrade takes the attempts
  closed as `not_found_after_expiry` in the last 90 days (wallet-timed ones,
  the newest 100), sets them back to `pending` and asks the wallet about them
  with the new window. A paid attempt settles and is fulfilled the normal way;
  an unpaid one closes again. In the WordPress plugin a WooCommerce or Easy
  Digital Downloads order that is still pending is completed, an order that
  is already paid is left as it is, and a cancelled order gets a note about
  the payment. The check needs no step from you and runs once per database.
  The Odoo module's scheduled pass no longer skips a database with nothing
  pending until this check has run there. See
  [Attempts closed as not found before 0.6.10](docs/guides/payment-safety-upgrade.md#attempts-closed-as-not-found-before-0610).
- **.NET: a `ScanMemo` walk that starts over after a failed first page ends at
  the new refresh, not the old one.** The walk for a payment hash of unknown
  age keeps the upper bound it started with. One whose first page failed
  started again on a later refresh with the old bound, so on Alby Hub a
  payment made in between was left out of a walk that then counted as proof
  the hash was absent. `ScanMemo` is what the BTCPay Server plugin scans
  with; the plugin itself is released separately.

### Changed

- **Examples: Laravel 12.77.0 in the Laravel example's lockfile**, for a
  framework advisory published since 0.6.9. No released package changes.

## 0.6.9 - 2026-12-09

### Security

- **WordPress: an order is completed only by a payment made for what it costs
  now.** Easy Digital Downloads rebuilds a pending order that a customer
  resumes from their purchase history ("Complete Purchase") from the cart they
  then check out: new items, new total, same order. The invoice made for the
  first cart stayed payable, and the plugin completed the order when any of
  its invoices was paid, so a signed-in customer could check out a cheap
  download, resume the order with expensive ones and pay the first invoice.
  The plugin now writes the price each paid invoice was made for on the order
  and completes the order only if it still costs that. Otherwise the payment
  is recorded, the order stays unpaid, and an order note tells the merchant
  what arrived and what the order costs. An Easy Digital Downloads order that
  has an invoice is also no longer rebuilt at another total: the changed cart
  becomes a new order. WooCommerce starts a new order when the cart changes,
  so no customer could do this there, but the same check now covers a pending
  WooCommerce order that a merchant or another plugin changes while its
  invoice is open. Affects Easy Digital Downloads shops on 0.4.28 through
  0.6.8. To review past orders: an affected order has the Easy Digital
  Downloads note "Payment recovery processed" and a wallet payment, found by
  the payment hash in the order's transaction id, for less than the order's
  total.

### Changed

- **WordPress: tested with WordPress 7.2.** The plugin's integration and
  browser tests now run on WordPress 7.2, and its readme says so.

### Documentation

- The [Security](docs/guides/security.md) guide states the rule for every
  host: keep an order's price fixed while it can be paid, and give a changed
  order a new reference.

## 0.6.8 - 2026-12-02

### Security

- **PHP: wallet events from the relay must carry the wallet's signature.**
  The PHP engine's relay client and notification listener read an event once
  its author field named the wallet, without checking the event's id and
  signature. A relay could then attach an older wallet reply to a newer
  request, such as an invoice for a smaller amount to a larger order, or forge
  the wallet's info event. Every event is now checked against the wallet's key
  before any of its fields is read, as the Python, Ruby, Node and .NET engines
  already did, and the notification listener reads only the notification kind
  of the negotiated encryption. This affects every PHP integration (WooCommerce,
  Easy Digital Downloads, Magento, Shopware, PrestaShop, Sylius, Laravel,
  Symfony, Paymenter, FOSSBilling and HikaShop).
- **Every engine: an invoice for another amount is refused.** The order is
  bound to the invoice's payment hash, so `createCheckout` now refuses a
  wallet invoice whose amount differs from the one requested (502
  `UNSUPPORTED_METHOD`, logged as `checkout.invoice_amount.rejected`) before
  any payer sees it.

### Fixed

- **An unreadable wallet row no longer lets a paid order expire.** Before an
  unpaid attempt closes as expired, the engine walks the wallet's history to
  prove it was never paid. A history row the engine skipped as unreadable
  could be that payment, yet the walk still counted as proof. Now a skipped
  row blocks closing anything by absence unless its payment hash is readable
  and belongs to none of the attempts being checked; rows that were read still
  settle. Four shared cases in `wallet-scan-truncation.json` hold every engine
  to the rule.
- **A settlement whose delivery failed is read again.** The Rails, PHP, Python
  and .NET reconcile scans recorded a payment as settled before `onPaid` ran, so
  a delivery that failed or ran past the pass's deadline was skipped by later
  passes until the scan window wrapped. Only a delivered settlement is
  recorded now, as in the JS engine.
- **Price feeds and the swap provider can no longer hold a request open
  forever.** The Ruby, Python, PHP and .NET fallback price feeds had no timeout, the
  Laravel and Symfony HTTP clients had none at all, and the JS feeds and
  FixedFloat reads stopped timing once the headers arrived. Every price-feed
  and swap-provider call now has a total timeout (5 s for the primary feed,
  10 s for the fallback feed and FixedFloat), body included.
- **A swap provider failure on a quote is the retryable 503.** In the JS, Ruby,
  Python and PHP engines the quote called the provider outside the error
  mapping, so an outage or rate limit reached the payer as an opaque 500.
- **Garbage requests are refused before the database is read.** The Rails,
  Python, PHP and .NET handlers ran the opportunistic reconcile pass (a database
  read and a gate claim) before the cheap request checks. They now check
  `Sec-Fetch-Site`, the content type, the JSON, the declared fields and the
  reference first, in the JS handler's order. PHP also reads a request body to
  its end; a short PSR-7 read could truncate it.
- **Laravel and Symfony: a relay that does not answer no longer takes the site
  down.** Under PHP-FPM the boot preflight runs on every request, so one relay
  timeout with a cold cache made every page of the site answer 500. A bad
  code, a spend-capable wallet or a wallet that cannot receive still stops the
  app; a wallet or relay that does not answer is logged, and only the
  OpenReceive routes answer a retryable 503 until it does. Laravel's engine
  also follows a database reconnect (Octane, queue workers) instead of keeping
  a dead connection.
- **PHP and .NET: receive-only is proven from the connection's own
  `get_info`.** Both clients took the method list from the wallet service's
  shared info event, so a hub that lists spend methods for the whole service
  refused a receive-only connection. They now ask `get_info`, as the JS engine
  does, and a `get_info` that lists spend methods still fails. PHP also reads a
  wallet reply whose `e` tag carries a relay hint instead of timing out.
- **.NET: an unreadable `make_invoice` reply is not sent again.** A reply that
  decrypted but could not be read made the client send `make_invoice` a second
  time, which could create a second invoice. It now fails the request.
- **.NET: relay sockets close at shutdown.** The engine, the ASP.NET Core
  runtime and the nopCommerce plugin now dispose the wallet client and its
  relay connections, and a client whose preflight failed is closed at once.
- **Doctors exit 1 when a check fails.** `rake openreceive:doctor`,
  `php artisan openreceive:doctor` and `bin/console openreceive:doctor` always
  exited 0. They now also check that both OpenReceive tables exist, and exit 1
  when configuration, a required hook, the tables or the wallet preflight
  failed, so a deploy script can stop on them.
- **Symfony, Shopware and FOSSBilling: "the OpenReceive tables have not been
  migrated"** now shows for a missing table through Doctrine DBAL too, instead
  of DBAL's raw `TableNotFoundException`.
- **Python: the notifications worker resubscribes when a relay closes its
  subscription.** A `CLOSED` frame (relay limits, restarts, auth) left the
  worker on a socket that would never deliver again; it now reconnects on its
  usual back-off.
- **`sequelizeDb(sequelize, "sqlite")` works.** Every statement failed with
  `SQLITE_RANGE`, because Sequelize's `bind` reads only `$1` placeholders.
  SQLite now gets replacements, like MySQL.
- **Node: an app started before its migration recovers without a restart.**
  The schema-version check cached its refusal forever; only a completed read
  is remembered now.
- **Node: unexpected 500s are logged, and a bad `amountFor` price is named.** A
  request that ended in `500 INTERNAL` logged nothing on the server; it now
  logs one redacted line with the method, path and request id. An `amountFor`
  that returns `undefined`, a fraction, `NaN` or a negative is a logged 500
  naming `amountFor`, not a 400 that blames the payer.
- **Express: `app.use("/openreceive", openReceiveExpress(...))` serves the
  routes.** Every route answered 404, because Express strips the mount path
  and the default prefix was still expected. A mount path ending with the
  prefix now counts as the prefix.
- **Express and Fastify (and Medusa and Vendure): a malformed `Host` header is
  the client's 400, not a 500.**
- **Next.js: `cors` works.** `openReceiveNextHandlers()` now also returns
  `OPTIONS` for the browser's preflight; see Upgrading.
- **The Node scaffold's `onPaid` records an outbox row instead of shipping.**
  The generated wiring guide called `shipOrder()` inside the transactional
  `onPaid`, which runs again after a rollback.
- **Checkout: an expired swap shows one "New payment address" button.**
  Reopening a checkout could serve an expired or failed swap address again; it
  never does now.
- **Checkout: the refund screens.** The element's refund confirmation keeps the
  address in an editable, labelled field, locks its button while the request
  runs, and shows a short error inline; React's refund form does the same.
  Their text meets WCAG AA contrast in the light theme (it was as low as
  1.7:1).
- **Checkout: a swap status the provider cannot report shows "Status
  unavailable"** and clears on the next good poll. A failed swap start no
  longer repeats its title as the detail.
- **Checkout: Copy works without the clipboard API** (a selection fallback) and
  shows a check mark.
- **Checkout: screen readers and keyboards.** A polite announcer reads swap
  status changes and the countdown at a few marks, focus moves to the new
  step when the screen changes under the payer, and the tutorial dialog keeps
  Tab inside it. React's checkout matches the element.
- **React: swap deposit and refund transactions link to a block explorer.**
- **Vue, Svelte and Angular forward `slot="order"` content** into the
  checkout's order slot, as React's children do. The element also no longer
  clears its own children while it has nothing to show, which removed
  Angular's projected content.
- **MySQL: large reconcile checkpoints fit.** A checkpoint may reach 128 KiB,
  and the Rails, SQLAlchemy, PHP and .NET schemas gave it a `TEXT` column, which
  MySQL caps at 64 KiB: a strict-mode server refused the write. New installs
  get `MEDIUMTEXT`, as the JS engine already did; see Upgrading for existing
  ones.

### Changed

- **PHP requires `swentel/nostr-php` directly**, at the locked 1.9 line. The
  engine signs and verifies wallet events with it, and reached it only through
  `dsbaars/nostr-php-nwc`.

### Docs

- The guides index lists every guide and agent-directions file, the API
  reference documents the .NET engine, and the host-testing guide covers .NET
  and gives the reconcile gate's floor as 3 s.
- The rate-limiting guide warns that most proxies append to `X-Forwarded-For`
  rather than replace it, so its first entry can still be forged.
- The agent skill names `openReceiveNextHandlers()` and installs
  `@openreceive/nuxt` for Nuxt.

### Upgrading

- **MySQL, existing installs.** Postgres, SQLite and the JS engine need
  nothing; Magento applies the change on `bin/magento setup:upgrade` and
  nopCommerce when the plugin updates. Otherwise run once on MySQL.

  Rails and SQLAlchemy:

  ```sql
  ALTER TABLE openreceive_meta MODIFY value MEDIUMTEXT NOT NULL;
  ```

  PHP (Laravel, Symfony, Sylius, Shopware, WordPress, PrestaShop, HikaShop,
  FOSSBilling, Paymenter) and ASP.NET Core, with your platform's table prefix
  (`wp_` on WordPress):

  ```sql
  ALTER TABLE openreceive_payments
    MODIFY checkout_data MEDIUMTEXT NOT NULL,
    MODIFY swap_data MEDIUMTEXT NULL;
  ALTER TABLE openreceive_meta MODIFY value MEDIUMTEXT NOT NULL;
  ```

- **Next.js with `cors`:** export the new handler too:
  `export const { GET, POST, OPTIONS } = openReceiveNextHandlers(...)`.
- **Deploy scripts that run a doctor** (`rake`, `artisan` or `bin/console
  openreceive:doctor`) now stop when a check fails.

## 0.6.7 - 2026-12-02

### Fixed

- **Checkout: the network chooser comes into view when a coin tile opens it.**
  On a 1280x800 window, tapping USDT on a $5 order opened "Choose USDT
  network" under the coin tiles, below the fold, and nothing scrolled: a payer
  who did not scroll saw nothing happen. The element and React's checkout now
  scroll the panel a coin tile opens (the network chooser, or a one-network
  coin's amount and Continue) into view when it is not all on screen, and
  only then: smoothly unless the payer prefers reduced motion, inside a shop's
  scrolling dialog rather than the page behind it, never against a payer
  already scrolling, and with the keyboard left on the tile. Vue, Svelte and
  Angular wrap the element and get the same. Checked in Chromium, Firefox and
  WebKit and in Chrome on Android.
- **`createTransactionDetailsElement` returns a styled receipt.** Every rule
  in `styles.css` is scoped under `data-openreceive-root`, and the element
  came back without it, so a receipt mounted on an order page was unstyled
  until wrapped. It is its own style root now, with a resolved `data-theme`
  (a new `theme` option, else the stored checkout theme, else the system's).
- **Paymenter: Admin → Extensions → Upload Extension installs OpenReceive.**
  Paymenter loads an uploaded extension from a temporary folder, deletes that
  folder, and installs it in the same request, so 0.6.6 and earlier opened
  their bundled `vendor.phar` from a folder that no longer existed: the
  install failed with a `phar error`, left no tables, no gateway and no
  `openreceive:*` commands, and the admin area reported success. The
  extension now opens the archive when it first needs a class, from wherever
  it then lives. Checked on Paymenter 1.5.9's official image, both a first
  upload and an upload over 0.6.6.
- **`@openreceive/next` and `@openreceive/express` accept the frameworks they
  document again.** A dependency bump in 0.6.0 narrowed their peer ranges to
  the versions this repository builds with (`next ^16.4.6`, `express
  ^5.3.0`), so `npm install` refused Next 15, Next 16 before 16.4.6 and
  Express 4 with ERESOLVE. The ranges are `^15.0.0 || ^16.0.0` and `^4.18.0 ||
  ^5.0.0` again, and a test pins them.
- **PHP: no log line for every wallet client.** The PHP engine logged a
  DEBUG line ("receive-only wallet transport configured") each time it built
  a wallet client, which hosts do on every request and every scheduled pass.
  On Paymenter's official image, whose scheduler runs as root, a line a
  minute could create the day's log file as root and turn every web request
  into a 500.
- **WooCommerce and Easy Digital Downloads: the settings page's Doctor says
  "not set yet" before the first save.** It showed "Credentials: FAILED" with
  a WP-CLI command and "Wallet preflight: FAILED" to an owner who had just
  pasted a code. WP-CLI's `wp openreceive doctor` still fails without a code.
- **FOSSBilling: the payment page leads with the checkout.** FOSSBilling's
  "Processing Payment... Thank you for your patience." header above the
  checkout is hidden while the client chooses how to pay. The module ZIP's
  `composer.json` now states PHP `^8.3`, FOSSBilling 0.8's own floor, which
  the extension directory shows as its compatibility.
- **Doctors say what they checked.** `LSC_URI codes: 1 (format checked; the
  swap provider is not contacted)` replaces `LSC_URI connections: 1` (JS,
  Python), the wallet line says none of a receive-only wallet's methods can
  send, and the agent-skills hint says it is not part of setup.

- **Vendure: an order in a channel's second currency stays in that
  currency.** Moving the order to payment ran in the request's currency,
  which is the channel's default when the request names none, so Vendure
  priced an A$20.00 order again as a US dollar order before OpenReceive
  quoted it. The plugin now moves the order, and adds its settled payment,
  in the order's own currency.
- **Odoo: a website pricelist in another currency can be paid.** The module
  priced only the companies' currencies, so a USD company selling through an
  AUD pricelist refused the payment. It now prices every active currency the
  price feeds quote, the companies' first, builds a new engine when that list
  changes, and hides the provider in a currency the feeds do not quote.

- **A currency the price feeds do not quote gets a clear answer.** An
  amount in a currency outside the feeds' 45 (KES, say) used to fail as a
  retryable 503 "Exchange rates are temporarily unavailable", which no retry
  could fix. All five engines now answer 400 `INVALID_REQUEST`: "The price
  feeds do not quote KES, so OpenReceive cannot price an amount in it." A
  currency on the list still gets the 503 during an outage, and a custom
  price provider that quotes another currency keeps working.
- **Store plugins hide OpenReceive in a currency the feeds do not quote.**
  PrestaShop, Magento, Shopware, Sylius, HikaShop, Paymenter, FOSSBilling and
  Vendure leave the method out of checkout for such an order, through each
  platform's own availability hook; Medusa, which has none, refuses the
  payment step with the reason. Their currency lists keep only quoted
  currencies, so the `doctor` price-feed check no longer fails because one
  store currency is unquoted, and it names those currencies on a line of
  their own. Magento charges an order in the base currency when the
  shopper's display currency is unquoted, as nopCommerce already did.
- **Medusa and Vendure price every quoted currency**, the store's or
  channels' own first, so a currency added after the server started works
  without a restart.

### Added

- **A Currencies guide** (`docs/guides/currencies.md`): how OpenReceive turns
  an order total in the store's currency into an invoice, the 45 currencies the
  price feeds quote (generated from `spec/data/rates/price-sources.json`), and
  which currencies each store plugin accepts.
- **Tests in Australian dollars for every store.** The static test prices add
  BTC/AUD `80000.00` beside BTC/USD `50000.00` in all five engines. WooCommerce,
  Easy Digital Downloads, Medusa, Vendure, Odoo, nopCommerce, Shopware, Sylius,
  Paymenter and FOSSBilling price an AUD order through the plugin and the
  engine; PrestaShop, HikaShop and Magento test their currency lists and
  amounts with an engine quote. The WooCommerce browser suite buys an A$5.00
  item and checks the invoice is 6,250 sats.

## 0.6.6 - 2026-11-29

### Fixed

- **Symfony: the bundle installs on Symfony 8.** It required
  `doctrine/doctrine-bundle ^2.11`, and DoctrineBundle 2 does not support
  Symfony 8; it now accepts `^2.11 || ^3.0`. The bundle's suite passes on
  Symfony 8.2 with DoctrineBundle 3.4, ORM 3.8 and DBAL 4.6, and the Flex
  recipe installs it on a fresh Symfony 8 skeleton.
- **Magento: the module names a version range for each Magento package.**
  The Adobe Commerce Marketplace refuses a `magento/module-*` requirement of
  `*`; each one now names the version that Magento 2.4.7 ships and newer
  (for example `magento/module-sales ^103.0.7`), and the build fails if a
  bare `*` comes back.

## 0.6.5 - 2026-11-29

### Fixed

- **Magento: the module declares PHP 8.5 support.** Its composer.json now
  allows `~8.2.0 || ~8.3.0 || ~8.4.0 || ~8.5.0`; the Adobe Commerce
  Marketplace refuses a module whose PHP range leaves out the newest PHP
  that Magento 2.4 supports. The engine and module suites pass on PHP 8.5.
- **Symfony: the bundle requires `doctrine/orm`.** A bare Symfony skeleton
  with the Flex recipe failed `cache:clear` because DoctrineBundle's ORM
  config needs the ORM package.
- **Vendure: a payment check that answers "settled" finds its order
  placed.** The scheduled task could take a settled payment off the queue
  and still be adding it to its order while the checkout's own poll
  answered "settled"; the routes now wait for any order the plugin is
  placing before they answer.
- **Shopware: the Store's code checks.** No repository calls inside loops,
  `getEntities()->first()`, and the reconcile task runs every five minutes.

## 0.6.4 - 2026-11-29

### Added

- **Symfony: the `openreceive/symfony-bundle` Composer package.** One
  bundle mounts the payment routes under `/openreceive` (a route import of
  type `openreceive`) over the app's own Doctrine DBAL connection, and your
  `authorize`, `amountFor` and `onPaid` live on one autowired service.
  `bin/console openreceive:install` writes the config, the route import,
  `src/OpenReceive/Host.php` and one Doctrine migration whose DDL comes from
  the engine; the bundle hides the engine's two tables from Doctrine's schema
  tools, so `doctrine:migrations:diff` never proposes dropping them.
  `openreceive:doctor`, `openreceive:reconcile`, `openreceive:notifications`
  and `openreceive:skills` match the Laravel commands. The wallet's info event
  and the price and swap catalogs are kept in `cache.app` between requests,
  and in `prod` the first request of each process checks the wallet. Symfony
  6.4, 7 and 8 on PHP 8.2 or newer. Guide:
  https://openreceive.org/guides/quickstart-symfony, with agent directions
  and the `examples/symfony-starter` shop.
- **Sylius: the `openreceive/sylius-plugin` Composer package** (Sylius 2.2
  and newer). A "Bitcoin Lightning (OpenReceive)" payment method on Sylius's
  Payment Request API: the customer pays on the order's own pay page, and the
  settled payment completes the Sylius payment. The admin form checks the
  wallet code before saving it encrypted; `openreceive:configure` reads codes
  from stdin. Guide: https://openreceive.org/guides/quickstart-sylius.
- **Shopware 6: the `openreceive/shopware-plugin` Composer package**
  (Shopware 6.6.5 and newer, and 6.7). The order's transaction is marked paid
  when the payment settles, and a scheduled task settles payments whose
  customer left the pay page early. Each release also attaches
  `openreceive-shopware-<version>.zip` for the administration's upload and the
  Shopware Store. Guide: https://openreceive.org/guides/quickstart-shopware.
- **Magento Open Source: the `openreceive/magento2-module` Composer package**
  with its prefixed engine, `openreceive/magento2-engine` (Magento 2.4.7 and
  newer, Luma checkout). The settled payment invoices the order and moves it
  to Processing. Each release attaches both packages as ZIPs. Guide:
  https://openreceive.org/guides/quickstart-magento. Magento through BTCPay
  Server stays as the other route.
- **nopCommerce: a payment plugin for 5.00 and 4.90.** Each release attaches
  `openreceive-nopcommerce-<version>.zip` (5.00) and
  `openreceive-nopcommerce-4.90-<version>.zip` (4.90) for **Configuration →
  Local plugins → Upload plugin or theme**. A scheduled task settles payments
  whose customer left the pay page early.
- **.NET: the OpenReceive engine for C#, and OpenReceive.AspNetCore**
  (`AddOpenReceive<THost>()`, `MapOpenReceive()`), ported from the PHP engine,
  with PostgreSQL, MySQL, SQLite and a new fourth database, SQL Server. The
  `openreceive` commands (`install`, `doctor`, `reconcile`, `notifications`,
  `skills`) run through `app.TryRunOpenReceiveCommandAsync(args)`, and an EF
  Core `DbContext` can join the settlement transaction in `OnPaidAsync`. The
  BTCPay Server plugin now uses the same engine. NuGet publishing is set up;
  the packages appear on nuget.org once the maintainer's account is ready.

### Fixed

- **Magento:** a pay link opened in a browser without Magento's `form_key`
  cookie (from the order email, on another device, or coming back for a
  refund) refused the checkout's second request. The pay page now sets the
  cookie to the session's key.
- **Symfony and Vercel Functions starters:** the order page no longer shows
  the order's price beside a swap's deposit amount. The Symfony starter's
  `.env` with its defaults is now committed, so a fresh copy boots.

## 0.6.3 - 2026-11-27

### Changed

- **HikaShop:** the payment plugin ships its prefixed dependencies as plain
  files in `vendor/` instead of `vendor.phar`, so a Joomla Extensions
  Directory reviewer can read every file, and every one of the plugin's own
  PHP files exits unless Joomla is running. Upgrading removes the old
  `vendor.phar`.

## 0.6.2 - 2026-11-26

### Added

- **HikaShop for Joomla: an OpenReceive payment plugin.** Each release
  attaches `openreceive-hikashop-<version>.zip`, a Joomla package that
  Joomla's **System → Install → Extensions** or `php cli/joomla.php
  extension:install` installs: HikaShop's payment plugin and its commands for
  Joomla's console (`openreceive:configure`, `doctor`, `test-invoice [--new]`
  and `reconcile`). Joomla 5 and 6 with HikaShop 6; the free Starter edition
  is enough. The package is GPL-2.0-or-later, as the Joomla Extensions
  Directory requires, and bundles the MIT engine prefixed inside its
  `vendor.phar`. The customer picks the method at checkout and pays on
  HikaShop's thank-you page, or from the order's page in their account; only
  the order's customer, or a browser HikaShop showed the order to, may pay
  it, and each write needs Joomla's form token. A settled payment is written
  in the order's history inside the settlement transaction, on Joomla's own
  database link, then the order moves to "Confirmed" through HikaShop's order
  class. Codes are saved on the payment method's page in HikaShop or from
  stdin, sealed with a key from the site's secret. A cron line runs
  `openreceive:reconcile` for customers who leave the page, and the payment
  method's page warns until it runs. The package registers an update server
  (https://openreceive.org/assets/updates/hikashop.xml), so Joomla offers
  later releases in **System → Update → Extensions**. See the
  [HikaShop quickstart](docs/guides/quickstart-hikashop.md).

### Docs

- **Nuxt:** `examples/nuxt-starter`, a Nuxt 4 shop on Postgres with the
  `@openreceive/nuxt` module, is the Nuxt row's example. The quickstart's
  checkout section shows the page before its API route. Nuxt passed three
  agent trials on the published 0.6.1 module.

## 0.6.1 - 2026-11-26

### Added

- **`@openreceive/nuxt`, a Nuxt module.** Add it to `modules` in
  `nuxt.config.ts` and it mounts the payment routes as a Nitro server route
  and registers `<OpenReceiveCheckout>`, the `@openreceive/vue` checkout with
  its stylesheet. The three hooks and the database handle go in
  `server/openreceive.ts`, as the default export of `defineOpenReceive` from
  `@openreceive/nuxt/server`, where `native` is the request's `H3Event`. The
  routes are built on the first request, so `nuxt build` and prerendering
  never connect to the wallet. Options: `prefix`, `config`, `css`. Nuxt 4.
  The Nuxt recipe is now the [Nuxt quickstart](docs/guides/quickstart-nuxt.md),
  and /guides/nuxt-recipe redirects to it. A new CI lane (`npm run
  test:nuxt`) builds a Nuxt 4.7 app on the module and pays an order through
  it, in Chromium too.
- **PrestaShop:** the module's settings page warns when the cron line has
  not run in the last 15 minutes, and shows this shop's line to add. Without
  it, a customer who pays and leaves the page gets their order only when the
  next checkout runs a pass. `openreceive:reconcile` records each pass it
  finishes, and `doctor` shows when the cron line last ran. `doctor` reports
  this without failing, so it still passes before the line is added.

### Documentation

- A new section in the deploying guide, "When the payer leaves the page",
  says what happens to a payer who pays and leaves. They are settled by the
  next request to a payment route from anyone, which on a quiet site can be
  hours later, and `onPaid` waits until then. The guide gives two backstops:
  the notifications worker, or a scheduled pass every minute, with the command
  for Rails, Laravel, plain PHP, Django, FastAPI, Flask, Node and serverless
  hosts. Every framework quickstart and recipe, the serverless, Vercel,
  Supabase, Lovable and Bolt guides, and the agent directions now point to it,
  where they used to say no cron job is needed.

## 0.6.0 - 2026-11-24

A site that uses the packaged checkout needs no code change, and the new
response fields are optional, so older checkouts ignore them. **One change may
need a change on your side:** a custom swap provider for the Python, PHP or
Ruby server that states its own limits. The Lightning Swap limits profile
added in 0.5.0 is gone; use the provider-only profile in its place (see
"Custom swap providers" under Changed). The JavaScript names were never
exported from a package entry point.

### Fixed

- **A paid order is never handed a new invoice or a swap deposit address.**
  Before minting a new attempt for an order that already has unpaid ones, the
  server checks those with the wallet and answers 409 "already paid" if one
  was paid. A payer who paid, had the page reload before the shop's next
  wallet scan, and picked a coin was given a deposit address for a paid order.
  All four server engines (Node, Python, PHP, Ruby).
- **A swap deposit screen shows the receipt when the order is paid by
  Lightning.** `payments/check` now answers `paid` (the attempt that paid the
  order) on every attempt of a paid order, and the checkout switches to the
  receipt on it.
- **A page reloaded after paying shows the receipt without another pick.**
  `checkouts/prepare` names the order's newest unpaid attempt as
  `pending_payment_hash`, and the method picker watches it.
- **A reload while an invoice or swap is being created no longer shows
  "This payment changed".** The second request may mint too; it is refused
  with 409 and the checkout asks once more, getting the attempt that won. The
  extra invoice or provider order is never shown and expires unused.
- **Checkout requests have time limits** (25 s, status polls 15 s), so a
  request that never answers offers Try again instead of a spinner forever,
  and a stuck poll no longer stops polling.
- **After an outage the receipt comes within seconds**: a failed status poll
  waits at most 6 s, not 60 s.
- **Phones:** Android's Back closes the wallet walkthrough (Chromium 126 and
  later), the walkthrough opens on screen on older Chromium, buttons are at
  least 44 px on touch screens, Copy invoice no longer jumps when the
  countdown ticks, the wrong-network warning reads at full contrast on any
  theme, and wallet names wrap instead of being cut off.
- **iPhones** (found by the new on-demand iOS Safari lab, `tests/ios/`):
  - **A refund address keeps the letters the payer typed.** The keyboard
    capitalized the first letter of the empty field, so a Solana address
    typed as `v2Ua…` was sent as `V2Ua…`, a different account that still
    passed validation (Solana addresses carry no checksum). The refund field
    now turns off auto-capitalization, autocorrect and spellcheck.
  - **"Review refund address" takes the first tap with the keyboard up.** It
    now follows the field directly, with the warning above the field. On an
    iPhone SE with iOS 27 it sat in the strip above the keyboard where
    Safari's minimized address bar takes taps: the first tap only closed the
    keyboard.
  - The read-only copy fields (deposit address, amount, order id, checkout
    link) are at least 44 px tall on touch screens.

### Added

- `openCheckoutModal` in `@openreceive/browser/headless`, the walkthrough
  behaviour above for a custom checkout's own modal.
- `paid` on `POST /payments/check` and `pending_payment_hash` on
  `POST /checkouts/prepare`. Both are optional fields; older clients ignore
  them.
- The rate-limiting guide has a new section, "If you take coin
  payments", with the two limits per payer one production shop runs: a cap on
  a payer's open swaps in the rate-limit hook, and a cap on swap starts per
  hour in the app's own middleware.
- A new HTTP golden vector shows a rate-limit hook refusing with its own
  message in every engine.

### Changed

- **Swaps:** OpenReceive no longer counts calls to a swap provider
  itself, except for FixedFloat. Lightning Swap, a provider the library does
  not know and a test provider are never refused locally, however many swaps a
  site starts; the provider limits its own account. Before, an unknown host was
  held to FixedFloat's three new swaps a minute, and Lightning Swap to 30, so a
  site could refuse payers the provider would have accepted. A provider's 429
  is still obeyed for the wait it names (`Retry-After`, or the wait in the
  response), between 1 second and 5 minutes, and a minute when it names none.
  A 429 that answered a new swap stops new swaps only; status and refund calls
  for swaps already started keep working. While new swaps are stopped, a new
  swap is still refused before an invoice is made for it.
- **Swaps:** with FixedFloat (`ff.io`), status and refund calls may use
  only 50 of the 200 weight a minute each server process allows itself, so open
  swap screens checking their status can no longer use up the room for new
  swaps. At least three new swaps a minute always fit, four when nothing else
  ran. A new swap may now fill the whole 200, where it stopped at 150.
- **Custom swap providers:** the limits a provider may state have a
  local budget (none for a provider that is not counted) in place of the soft
  cap, create gate and create limit, and the Lightning Swap profile added in
  0.5.0 is gone. Its replacement is the provider-only profile: Python
  `PROVIDER_ONLY_LIMITS`, PHP `SwapProviderLimits::providerOnly()`, Ruby
  `PROVIDER_ONLY_SWAP_PROVIDER_LIMITS`. A provider that states no limits is
  no longer held to FixedFloat's; it is not counted at all.
- **npm packages are published from GitHub Actions** with npm Trusted
  Publishing, so every version from 0.6.0 on carries a provenance statement
  linking it to the commit and workflow run that built it.

## 0.5.0 - 2026-11-16

**This release has breaking changes.** They are in the API a custom
("headless") checkout is built from. A site that uses the packaged checkout
needs no code change: the `<openreceive-checkout>` element, the React, Vue,
Svelte and Angular components, the standalone checkout, and the WordPress,
Paymenter, FOSSBilling, PrestaShop, Odoo, Medusa and Vendure plugins all
follow the new behaviour by themselves. The server engines (Node, Ruby,
Python, PHP) have no breaking API change.

### Breaking changes (custom headless checkouts)

- **A coin tile no longer starts a swap.** `resolveWizardSelection` returns
  `review_swap` where it returned `start_swap`. A custom checkout that started
  the swap on `start_swap` now starts none until it is changed. Call the
  session's new `quoteSwap(payInAsset)` when a coin or network is chosen, show
  `continueTarget.amountText`, and call `startSwap` only from Continue. The
  headless checkout guide has the steps.
- **`MethodGridGroupDisplay.startPayInAsset` is removed.** Read the asset to
  start from `continueTarget.payInAsset`. `MethodGridContinueDisplay` gains
  `amountText` and `quoting`.
- **`SwapFeeBreakdown.cartTotal` and `checkoutLabels.cartTotal` are removed.**
  A custom checkout that drew the "Total" row of the payment breakdown should
  delete the row. A swap screen shows one amount, the one to send.
- **Element markup:** a one-network coin tile no longer carries the
  `data-or-swap-start` attribute. This matters only to a page or test that
  reaches inside the element's own markup.

### Changes that may need a change on your side

- Changed (rate limiting): the opt-in per-IP limit never counts a loopback or
  private address. That address is the site's own proxy, not a payer: counting
  it put every payer in one bucket and refused the whole site's 61st checkout
  of the hour. Such a request is allowed and the server log says so once. A
  site that relied on the limit with a private client address must pass the
  payer's address; see the rate limiting guide.
- Fixed (Rails): the default client address, used by `config.rate_limiting`
  and stored on each payment, now follows
  `config.action_dispatch.trusted_proxies`. It was Rack's `request.ip`, which
  ignores that setting, so an app behind a load balancer or CDN with a public
  address counted the proxy as every payer even after listing it. When the
  peer that connected is a trusted proxy, the address is the one it forwarded;
  otherwise it is the peer itself, whatever the forwarding headers say. A
  `config.client_ip` of your own still wins.

### Everything else

- Changed (checkout): choosing a coin now shows the amount to send before a
  swap is started. A click on SOL or ETH used to start the swap at once, so a
  payer who looked at several coins opened several unpaid orders with the swap
  provider, and a provider account that allows only a few open orders stopped
  taking swaps for everyone. A coin tile now only selects the coin. The
  checkout shows the estimate (`≈ 0.0421 SOL`, or `≈ 12.50 USDT · Tron` once a
  network is chosen), and Continue starts the swap. That is one more tap for
  SOL and ETH; USDT and USDC already had Continue. The estimate comes from the
  quote route, which starts nothing at the provider. The element and the React
  checkout behave the same.
- Changed (checkout): a swap screen now shows one amount, the one to send.
  The payment breakdown no longer has a "Total" row, and the transaction
  details leave out the order's fiat amount until the payment has settled. A
  $36.00 order paid in USDC showed "$36.00" next to "37.04 USDC", and a payer
  who sends 36 has not paid. The checkout UX guide states this as the best
  practice for a host's own page: take the order total off the page while a
  swap is waiting to be paid (`state.rail === "swap"`).
- Changed (WooCommerce): the pay page hides WooCommerce's own order total
  ("Total: $12.00", above the checkout) while the payer's current attempt is a
  swap, for the same reason. That includes the method picker a payer goes back
  to from a swap. The total returns when they choose Lightning.
- Changed (checkout): the estimate for a coin pegged to a currency (USDT,
  USDC) is to the cent, `≈ 7.48 USDT · Solana`, where it was four significant
  digits, `≈ 7.477 USDT · Solana`.
- Fixed (demos): in the Rails and Next.js demo checkout, a network the order
  is too small or too large for is now greyed and says why ("Minimum amount
  $15.13"). It looked like any other network and ignored the click. Every demo
  also hides its own order total while a swap is on screen.
- Changed (swaps): the request guard that keeps a site inside its swap
  provider's API limits is now sized by the provider. With Lightning Swap it
  allows 30 new swaps and 400 API calls a minute per server process. Every
  provider used to be held to FixedFloat's numbers, three new swaps a minute,
  so a site on Lightning Swap refused a fourth payer in the same minute for no
  reason. FixedFloat, and any provider the library does not know, keep the
  three a minute. The provider is read from the host in the `LSC_URI_*` code.
- Changed (swaps): a provider's 429 is obeyed for the wait it names
  (`Retry-After`, or `retry_after` in the response), not always for 60
  seconds. With Lightning Swap a refused new swap stops new swaps only, for
  that wait and five minutes at most; swaps already started keep updating,
  where every provider call used to stop for a minute.
- Changed (swaps): a new swap the guard would refuse is now refused before
  anything is made for it.
- Added (swaps): one `swap.provider.rate_limited` warning a minute in the
  server log says whether the library's own guard refused a swap call or the
  provider answered 429, and until when. The WordPress plugin does not write
  it yet: it gives the engine no logger.
- Added (rate limiting): a refusal names the refused address, the count and
  the limit in the server log, at most once a minute, so a limit that is
  counting a load balancer or CDN can be seen for what it is.
- Changed (PHP, WordPress): a provider's 429 wait is now remembered between
  requests, in the cache the engine already uses for prices. PHP starts a new
  process for each request, so the wait was forgotten at once and the next
  payer's swap was sent to the provider and refused again. Only the wait is
  kept, not a count, so no new limit applies. The WordPress plugin also reads
  the provider's `Retry-After` header, which it used to drop.
- Docs: the rate limiting guide says who limits what, how to check which
  address is counted before turning the limit on, where a per-user limit
  belongs, and what the swap provider's own limits are. It no longer says a
  swap quote calls the provider: a quote is answered from a cached price list.
- Dependencies: development tools, the demo applications and the trial
  fixtures only, among them shakapacker 10 and webpack-cli 7 in the Rails demo
  and puma 8.1.1 and laravel/framework 12.72.0 for their advisories. No
  dependency range of a published package changed.

## 0.4.35 - 2026-11-12

- Fixed (checkout): a checkout element that is already on the page when its
  script defines it now prepares its order once. Every server-rendered page
  loads the checkout as a module script, which runs after the page's markup, so
  WooCommerce, Easy Digital Downloads, plain PHP and the other hosts that print
  both `reference` and `prefix` sent `POST /checkouts/prepare` twice and
  aborted the first. So did markup inserted with `innerHTML` (htmx, Turbo,
  Livewire) and the first mount of the Vue, Svelte and Angular wrappers. On a
  paid order reopened just after paying, the aborted request could leave the
  payer on the payment screen instead of the receipt. Reported in #137.
- Fixed (Vue): a `prefix` prop now reaches the checkout when the component
  renders in the browser. Vue set it as a DOM property, and every element
  already has a read-only `prefix` property, so the assignment failed with
  `Failed setting prop "prefix"` and the checkout asked `/openreceive` instead.
  A server-rendered page was not affected. The wrapper now sets every checkout
  input as an attribute. A host that patched `Checkout.js` to force attributes
  itself, as nuxt-openreceive does, keeps working: an input it already marked
  is left as it is. Reported in #132.
- Fixed (React): a host that keeps the swap's payment hash from `onState` and
  passes it back as `resumePaymentHash`, as the refund steps say, no longer
  sends the payer's deposit screen back to "Creating checkout..." and prepares
  the order again the moment the swap starts. The checkout reads the resume
  props when it opens, as the custom element does.
- Fixed (checkout element): the checkout's borders, focus rings and shadows
  now draw on every page. Tailwind gives them their starting values through
  `@property`, which browsers ignore inside a shadow root, so on most pages the
  element drew its payment tiles and panels with no border at all; they only
  appeared on a page that ran Tailwind v4 itself. This is every host that uses
  the element: WooCommerce, Easy Digital Downloads, PrestaShop, FOSSBilling,
  Paymenter, Odoo, the standalone checkout, and the Vue, Svelte and Angular
  wrappers. React's checkout was not affected and already looked this way.
- Fixed (checkout element): a host theme's text size, weight, letter spacing
  or capitalisation no longer reaches inside the checkout. A WordPress block
  theme with a 20px body made every unsized text in the checkout larger. A rule
  on the `openreceive-checkout` tag itself still restyles it.
- Fixed (checkout, Angular): a checkout given `reference` and then `prefix`
  one at a time after it is on the page, as the Angular wrapper sets them, now
  prepares once under its own prefix. It first asked
  `/openreceive/checkouts/prepare`, a path a shop mounted elsewhere does not
  serve, then aborted that and asked again. The element now waits for the
  caller to finish setting attributes before it prepares.
- Tests: the checkout and its Vue, Svelte, Angular and React wrappers now run
  in real Chromium, WebKit and Firefox on every push (`npm run test:browsers`,
  and in `npm test` where the browsers are installed), including inside a
  Tailwind, Bootstrap, WordPress-theme and CSS-reset host page. Every browser
  spec fails on a script error, a console error or an abandoned checkout
  request; the trial payer walk reports the same; and a weekly job builds and
  tests nuxt-openreceive against the current packages.

## 0.4.34 - 2026-11-10

- Changed (Node): `@openreceive/node` now depends on `@getalby/sdk` 9.
  OpenReceive's API is unchanged. One difference a host can see: a relay that
  accepts a wallet request and never acknowledges it now fails as `TIMEOUT`
  instead of `WALLET_UNAVAILABLE`. Both are retryable, so the checkout still
  offers Try again.

## 0.4.33 - 2026-11-09

- Removed (Browser, React, Vue, Svelte, Angular): **breaking.** `openWallet`,
  `OpenWalletOptions`, the controller's and `useCheckout`'s `openWallet()`, the
  `open` option, React's `OpenWalletButton` and `components.OpenWalletButton`,
  `classNames.openWalletButton`, the `onOpenWallet` handler,
  `checkoutLabels.openWallet` and the `openreceive-open-wallet` event. Cash App
  cancels an invoice opened from a link and pays the same invoice scanned or
  pasted, so a wallet button fails for every payer using Cash App. Show the QR
  code and Copy invoice. Agent directions now say not to build one.
- Fixed (all languages): `doctor` now fails when the wallet will not accept the
  code. A wallet publishes its methods for anyone to read, so a code with a wrong
  secret could pass and then fail every checkout. Doctor now sends one signed
  request, reading one history row, and names a refused or silent wallet. In PHP,
  a `$walletCheck` closure should return the `Service` it builds to get this.
- Fixed (checkout): a browser that refuses the clipboard no longer strands the
  payer in a wallet's tutorial. The copy falls back to the browser's older copy
  command, and if that is refused too, the steps open and step 1 becomes the
  invoice, selected, to copy by hand.
- Fixed (swaps): the Total on a swap screen is the order's own price even when
  the attempt comes back from the server without its quote. It could show the
  provider's valuation instead, a different figure from the one the payer saw.
- Fixed (Easy Digital Downloads): a failed save no longer shows "Settings
  updated." beside the reason it was not saved.
- Fixed (PHP): `doctor` no longer prints a NUL byte for an anonymous `Host`, which
  made tools such as `grep` treat its output as binary.
- Docs: the Rails, Laravel and plain PHP guides give the Alpine packages. Debian's
  package names do not exist there.
- Fixed (WooCommerce, Easy Digital Downloads): a payment that arrives on an order
  the merchant already cancelled or revoked now adds a note to that order. The
  order stays as the merchant left it, but nothing used to say the money had
  arrived.
- Fixed (Easy Digital Downloads): fifty revoked orders holding a completion marker
  no longer stop the repair pass from reaching later paid orders.
- Fixed (PHP): a wallet reply too large for one network read no longer fails the
  whole reconcile pass. PHP's websocket reader gave up with "Empty read" when a
  frame arrived in pieces, so once a wallet's page of twenty recent transactions
  grew large enough, every pass failed and paid orders stayed unpaid. Affects
  WordPress, Laravel, plain PHP and the PHP billing panels.
- Fixed (PHP): a relay that drops the connection during a request no longer
  prints a PHP warning into the checkout's response. On a host with
  `display_errors` on, the warning went out ahead of the headers, so the payer's
  browser got a 200 with broken JSON instead of the error it could retry.
- Fixed (Python, PHP, Ruby): a wallet-reported `failed` or `expired` invoice no
  longer closes while a wallet scan is still running. If a later page of that
  scan failed, the row stayed closed even though the scan had not completed.
  Only a settled payment is committed as it is found, as in JavaScript.
- Fixed (Node): a relay that cannot be reached now reads as the wallet being
  unavailable on bundled hosts too. Next's bundler renames the SDK's error classes,
  so the payer saw "Failed to connect to wss://..." and a 502. Failed publishes
  and reply timeouts are now classified the same way on every bundler.
- Changed (agent directions): a project's own rules now win over the directions,
  so an agent asks and waits when one forbids a step such as running migrations.
  Shops with no bundler are told to use `renderTransactionDetailsHtml`, because
  the standalone file has no `createTransactionDetails` and one bad import stops
  the whole checkout page.
- Changed (Rails): `openreceive-rails` now requires `nwc-ruby ~> 0.5`. Each
  connection's encryption key is derived in OpenSSL instead of pure Ruby, about
  58x faster, and the `ecdsa` gem is no longer installed. A Ruby whose OpenSSL
  cannot use secp256k1, as in FIPS mode, cannot use 0.5.
- Changed (provider data): Cash App is now first in the Lightning wallet list,
  above Rizful, so its copy-and-paste walkthrough is the first one payers see.
- Changed (Browser, React, Vue, Svelte, Angular): a wallet's pay tutorial is now
  one dialog with numbered steps. Step 1 is a large **Copy invoice** button at
  the top whenever there is an invoice, and the wallet's steps stay greyed out
  until it has worked. Then every step shows at once with its screenshot,
  because a payer on one phone can't flip between the page and the wallet for
  each step. `checkoutLabels` loses `tutorialIntroPrefix`,
  `tutorialIntroCopy`, `tutorialCopiedContinue`, `tutorialExit` and
  `tutorialNext`, and `OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES` loses
  `providerTutorialIndex`.
- Changed (Odoo): the Lightning invoice memo is now only the order reference.
  It also carried the Odoo company name, which every payer's wallet app saw.
- Fixed (all engines, checkout): a checkout reopened for an order that is
  already paid now opens on its receipt. `POST /checkouts/prepare` used to
  answer the price and the payment methods, so a payer on another device was
  offered to pay again, and the method they picked answered an error. Prepare
  now answers a `paid` object for a paid reference, without asking the host for
  a price, and the checkout shows the receipt and fires its settled event.
  `POST /checkouts` and `POST /swaps` now refuse a paid reference with 409
  before asking for a price, so a host whose `amountFor` returns null for paid
  orders no longer turns it into 404 "Unknown reference.". Reported in issue
  #122.
- Fixed (Python): the wallet-history pages of one reconcile pass now share one
  relay connection instead of opening one each, so a checkout costs two
  connections, not three to six. With every relay handshake delayed by 3.24 s,
  a FastAPI checkout answered in about 8.3 s instead of 12 s. The connection
  belongs to one thread and closes when the pass ends. Only `list_transactions`
  shares it: `make_invoice` always opens its own.
- Fixed (React): `<Checkout checkout={...}>` with a snapshot from
  `prepareCheckout` now mints when the payer picks Bitcoin. It showed a wallet
  list with no invoice and no QR, because a snapshot with no payer invoice ran
  as an already-minted checkout. It now runs as create mode, as the element does.
- Added (Node): `openreceive doctor --scan-build <dir>` searches a production
  build, source maps included, for the `NWC_URI` and `LSC_URI_*` codes in the
  environment and env files. It prints only the code's name and the relative
  file, never any part of a value, and exits 1 on a hit.
- Fixed (Node, PHP): a new invoice's first wallet check no longer waits for
  the older invoices' slower pace. When only invoices older than five minutes
  were pending, the checkout's own reconcile pass ran just before the new
  row existed and set a 12 s interval, and later claims kept the larger of
  that and their own, so a payment could take about 16 s to show as paid.
  Each claim now uses the interval for what is pending at that moment (3 s
  while any invoice is under two minutes old), as Ruby and Python already did.
  Node reads the pending list before claiming, and a request with nothing
  pending no longer writes to the gate. Custom repositories: Node no longer
  passes `intervalSeconds` to `checkpointReconcileGate`.
- Changed (Node): the `ready` promise on `createStack`, `@openreceive/express`
  and `@openreceive/next` rejects only for what trying again cannot fix: no
  NWC code, a malformed one, or a wallet that can spend. A relay that did not
  answer at start now resolves it, so `await ready` before `listen()` no
  longer stops a shop during a relay outage. Checkouts answer a retryable 503
  and the next request after a short wait checks again, as on Python and
  Ruby. `ready` therefore does not prove the wallet answered; run
  `openreceive doctor` for that. `ConfigError` has a new `retryable` field.
- Changed (checkout): a shop that only takes Lightning no longer tells the
  payer to "Choose how you want to pay." above its one button.
- Changed (checkout): the "Keep this order id" note no longer calls the id
  "the way back to this payment", which shops that tie an order to the browser
  could not honor from another one. It now says the shop can find the payment
  with it, and that the link brings the payer back on this browser.
- Added (WordPress): `wp openreceive test-invoice --new --amount=20.00` sets
  the Easy Digital Downloads test order's amount, as the Paymenter,
  FOSSBilling and PrestaShop commands do. The EDD directions use it, so the
  test order is large enough for every payment method.
- Changed (WordPress): the plugin's short description names ETH and SOL.
- Docs (agent directions): the top of each file says how to save the
  directions and read them in parts when a tool cuts long output.
- Fixed (Vue): a Nuxt or Vite app without TypeScript, or with TypeScript 7,
  now builds with `@openreceive/vue`. The package shipped `Checkout.vue` as
  source, and its props name an imported type
  (`defineProps<WrapperCheckoutComponentProps>()`), so the shop's own Vue
  compiler had to resolve that type across packages with TypeScript. In all
  three Nuxt agent trials `docker compose up -d --build` stopped at
  "[@vue/compiler-sfc] Failed to load TypeScript, which is required for
  resolving imported types"; with TypeScript 7 installed it stopped at "No fs
  option provided to compileScript", and the shop never started. Agents got
  past it only by pinning or removing TypeScript, or by copying the component
  into the app. The package build now compiles the component itself:
  `@openreceive/vue/checkout.vue` is plain JavaScript with runtime props and a
  render function, so any Vue 3.4+ build (Vite, Nuxt, webpack with
  vue-loader) imports it like any other module, with or without TypeScript.
  The import path, the props and their defaults, `styles.css` and the
  TypeScript types are unchanged. The optional `typescript` peer is gone.
- Fixed (Python): a FastAPI or Flask shop restarted while its wallet's relay
  refused connections now starts. The wallet check at start-up raised
  `WalletPreflightError` ("could not read wallet info …"), so Uvicorn logged
  "Application startup failed. Exiting." and gunicorn's worker exited with
  code 3, and the shop stayed down although the relay was back seconds later.
  Now a relay that refuses, drops or does not answer the check does not stop
  the start: the service logs one line, checkouts answer `503
  WALLET_UNAVAILABLE`, retryable, "The payment service is not available.
  Please try again shortly.", and the first checkout after a short wait checks
  the wallet again and is served if it answers. The wait starts at 1 s and
  doubles after each failure, up to 60 s; there is no timer or thread, so an
  idle process makes no wallet calls. A code that is wrong still stops the
  start: a malformed code, a wallet that does not advertise `make_invoice` and
  `list_transactions` or speaks no supported encryption, and a spend-capable
  wallet without the override. A later check that finds such a wallet refuses
  it the same way and takes no payments. Django, which builds the service on
  the first request, now follows the same schedule instead of checking again
  on every request. `openreceive reconcile` still exits 1 when it cannot reach
  the wallet, `OPENRECEIVE_PREFLIGHT=1 manage.py check` still reports it as
  `openreceive.E002`, and the `openreceive notifications` worker subscribes
  only once the check passes. Found by the agent trials' new restart check.
- Fixed (Ruby): the same for the Rails engine and `openreceive-server`. A
  production boot with the relay refusing connections raised
  `WalletPreflightError` (`NwcRuby::NotSentError: not sent: relay … failed
  before the request was written`) from the engine's eager preflight, and the
  app never answered. It now boots and behaves as above.
  `bin/rails openreceive:doctor` still reports the relay as FAILED, and
  `bin/rails openreceive:notifications` subscribes once the check passes.
- Fixed (Ruby): a relay that accepts the connection and never answers costs a
  Rails checkout 12 s before its 503, not 30 s. The engine built its nwc-ruby
  client with the gem's default budget of 30 s per call, which covers the info
  fetch, the relay handshake and the wallet's reply. It now passes 12 s
  (`OpenReceive::NwcRubyReceiveClient::REQUEST_TIMEOUT_SECONDS`), which still
  leaves a slow wallet room: relay handshakes measured 0.6 to 3.2 s, and the
  wallet's `make_invoice` reply takes a few seconds more. Python gives up at
  10 s, Node at 8 s and PHP at about 6 s.
  `OpenReceive::NwcRubyReceiveClient.from_uri` builds the same client for a
  Rack host.
- Fixed (Node, Python, Ruby): the start-up error for a relay that could not be
  reached no longer says "Use a receive-only NWC connection advertising
  make_invoice and list_transactions", which sent operators after a code that
  was never checked. Node's `createOpenReceive` now rejects with
  `WALLET_PREFLIGHT_FAILED`, "OpenReceive could not reach the wallet's relay
  at start-up (Failed to connect to wss://…).", and a hint that the code was
  not checked; the stack's boot line still adds when it tries again. Python
  and Ruby log "wallet.unreachable: OpenReceive could not reach the wallet's
  relay at start-up (…). The first checkout after 1 s tries again." The
  receive-only advice stays on real capability failures.
- Fixed (Node): a wallet relay that accepts the connection and then never
  answers (or refuses new connections while the app runs) now reaches the
  buyer as `503 WALLET_UNAVAILABLE`, retryable, so the checkout shows its
  payer sentence and Try again. It answered `502 OTHER`, not retryable, with
  "Failed to connect to wss://…" as the text: @getalby/sdk throws
  `Nip47NetworkError` with code `OTHER` and never sets the error's name, so
  the engine now reads the error's class. SDK reply and publish timeouts are
  `TIMEOUT` the same way. Found by the agent trials' new chaos phase.
- Fixed (Node): a relay handshake slower than 3 s no longer fails the
  checkout. @getalby/sdk's connection pool gave a relay connection 3 s and
  every request waits on the one its subscription opened; from a shop
  container, one of eight handshakes to Rizful's relay took 3.24 s. The
  engine now gives it 8 s. A relay that refuses still fails at once. The PHP
  engine got the same fix in 0.4.32.
- Fixed (Python, PHP, Ruby): a swap the provider refuses no longer shows the
  buyer "Internal server error.". When the provider said no to an order,
  `POST /openreceive/swaps` answered `500 INTERNAL` and the payer read that
  text; now it answers `502 INTERNAL` "The swap provider refused this
  request.", the Node engine's answer. A provider 429 or outage on that call,
  or on swap status and refunds, is `503 INTERNAL`, retryable, with "The swap
  provider is rate limited. Please try again shortly." or "The swap provider
  is temporarily unreachable. Please try again shortly." The provider's own
  words go to the shop's log as a warning. The
  WordPress, PrestaShop, FOSSBilling and Paymenter plugins bundle the PHP
  engine and carry the fix, as do the Django, FastAPI, Flask and Rails mounts.
- Fixed (Python, PHP, Ruby): a buyer who presses Try again on a swap a few
  times no longer ends at "Internal server error.". Each try spends the
  process's own budget of provider calls, so the third or fourth press within
  a minute was refused before it reached the provider, as a 500. It is now
  the same retryable `503` "The swap provider is rate limited. Please try
  again shortly." that a provider 429 gives, and the budget refills after a
  minute.
- Fixed (Django): a checkout right after the shop starts with the wallet
  relay down answers OpenReceive's JSON `503 WALLET_UNAVAILABLE`, retryable,
  "The payment service is not available. Please try again shortly.", like the
  Node mounts. It answered Django's own HTML "Server Error (500)" page, which
  the checkout cannot read, and nothing was logged. The same holds for a
  missing or malformed `NWC_URI`. The cause goes to the log, redacted, and a
  later request tries again (on the schedule above for a relay that is down).
- Fixed (Django): with `DEBUG = True`, Django's error page no longer prints
  `NWC_URI`, `LSC_URI_PRIMARY` and `LSC_URI_BACKUP` in full. `manage.py
  runserver` copies the environment into `request.META`, and Django's filter
  hides only names with API, AUTH, TOKEN, KEY, SECRET, PASS or SIGNATURE in
  them. The app now installs `openreceive.django.debug.OpenReceiveExceptionReporterFilter`
  as `DEFAULT_EXCEPTION_REPORTER_FILTER` when the project has not set its own;
  it also hides the NWC and LSC names and any value holding a
  `nostr+walletconnect:` or `lightning+swapconnect:` code. A project with its
  own filter gets system check warning `openreceive.W003` while `DEBUG` is on
  until that filter subclasses OpenReceive's.
- Fixed (Django): `manage.py openreceive_install` prints `"RATE_LIMITING":
  True` under "Recommended for public web shops", not `False`, and says to set
  it to `False` for point-of-sale and to put a trusted-proxy middleware first
  behind a reverse proxy. It no longer prints `export NWC_URI=<receive-only
  NWC code>`, a code on a shell line: it says to write `NWC_URI` into the
  project's `.env` with a file editor and load that file (django-environ, or
  Compose's `env_file`), or to set it in the server's environment.

- Fixed (Rails): an unexpected error inside OpenReceive's routes now leaves a
  line in the Rails log, "[openreceive] unexpected <class> (request_id=…) at
  <file:line>", as it did without Rails. With `Rails.error` present the engine
  reported only there, and a default app subscribes nothing to it, so the log
  showed "Completed 500 Internal Server Error" and nothing else. The report to
  `Rails.error` is unchanged; neither carries the error's message.
- Fixed (Node): an `onPaid` that throws on every retry is now visible in
  the shop's log. The opportunistic reconcile warned only "One or more
  settlement transactions failed; pending attempts will be retried.", so a
  shop whose orders never turned paid gave its developer nothing to go on. The
  warning now ends with "Cause:" and the first three failures, redacted like
  every other OpenReceive log line. In the trial that found it, the agent wrote
  `paidAt` into a Postgres `TIMESTAMPTZ` column.
- Docs (Node): `paidAt` in `onPaid` is Unix seconds; its type and the ORM
  guide now say so and show `to_timestamp($1)` (Postgres) and
  `FROM_UNIXTIME(?)` (MySQL) for a timestamp column.
- Docs (agent directions), from the 2026-11-08 trial reviews: SvelteKit 3
  takes the shop's origin from `paths.origin`, set from `ORIGIN` at build
  time, never a literal host:port and never a widened CSRF check. The Next.js
  quickstart's `rateLimiting` and `trustProxyIpHeader` are commented out:
  only behind Vercel or a proxy that replaces `x-forwarded-for`. FastAPI's
  doctor runs without `dotenv run`, inside the container under Compose. The
  PrestaShop and FOSSBilling closings hand over a whole crontab entry. Node
  guest cookies are signed with the app's own secret, never a wallet or swap
  code, and a swap's `payment_hash` stays on the order row. A line about
  coming back to pay or for a refund shows only while the order is unpaid.

- Changed (checkout): the paid screen's badge reads "Paid" (and "Expired"),
  not the engine's "settled", and the waiting screen says "Keep this page
  open while we confirm your payment." instead of "… while we verify
  settlement.". The `data-state` attribute still carries `settled` and
  `expired` for hosts and stylesheets. Every reviewer of the 2026-11-08 trial
  round read "settled" on a payer's screen as jargon.
- Fixed (checkout): a payer whose browser does not own the order no longer
  reads the server's text for the developer. A PrestaShop trial's payer saw
  "Not authorized for this action. The application's authorize hook denied
  it; if this is unexpected, check that the payer's session reaches the
  checkout routes." under "Could not start checkout.", and a field error
  ("payment_hash is required.") or a 409's "The selected payment attempt is
  not a reusable pending checkout." could reach the screen the same way. The
  element and React (and the Vue, Svelte and Angular wrappers, through the
  element) now pick the payer's sentence by error code and status, on the
  "Could not start checkout." screen, beside the invoice's Try again and in
  the swap address panel: a 403 or 401 reads "This payment can
  only be opened from the browser or account that placed the order. If you
  placed it here, reload the page and try again."; a 404 "This order could
  not be found. Check the link, or open it from the browser or account that
  placed the order."; a 409 "This payment changed while the page was open.
  Reload the page and try again."; a bad request, a server bug or a code the
  checkout does not know "Something went wrong with this payment. Please try
  again."; a retryable 5xx or a proxy's 502/503/504 "The payment service did
  not answer in time. Please try again.". The sentences the engines write for
  the payer are kept: the exchange-rate and swap-provider sentences, the 429
  text (host-configurable), and the PrestaShop and FOSSBilling "security
  token" refusal. A failure that never reached a server ("Failed to fetch")
  shows the screen's own "Please try again." sentence. The original text and
  code still go to `onError` and the `openreceive-error` event, and a reworded
  failure logs one `checkout.error.reworded` warning to the console with
  `error_code`, `status` and `error_message`. `payerErrorMessage` takes the
  same rules, and an optional third argument for that warning. The agent
  trials' payer walk now fails a screen that names the authorize hook, the
  payer's session, the checkout routes, a wire field name or a bare error code
  such as `FORBIDDEN`.

- Docs (Python): the install guides now say Python 3.10 to 3.13. On 3.14 the
  install stops with "Failed to build `coincurve`", because that library has no
  3.14 build yet. The guides used to say "3.10 or newer".

## 0.4.32 - 2026-11-07

- Fixed (Node): one failed wallet check at start-up no longer takes payments
  down until the process restarts. `createStack` (and so every
  `@openreceive/express`, `/fastify` and `/next` mount built from an `nwc`
  code) kept the first boot's failure for the life of the process: after one
  relay timeout every request answered `503 WALLET_UNAVAILABLE` in no time,
  although the relay was fine seconds later. Now the first request after a
  short wait boots again and is served if the wallet answers. The wait starts
  at 1 s and doubles after each failure, up to 60 s; there is no timer, so an
  idle process makes no wallet calls. `ready` still reports the first boot. A
  service the host passes in is the host's promise and is not retried.
  `createOpenReceive` now closes the wallet client it built when the wallet
  check fails, so a retry leaves no relay socket open, and it reads every
  local setting before it touches the relay.
- Fixed (PHP): one slow relay handshake no longer fails a checkout, a swap
  address or a settings save. Each handshake had at most 1 s and each relay
  one try, so a wallet code naming one relay (Rizful's) failed whenever its
  handshake took longer; from a shop container, two of eight took 1.71 s and
  3.24 s. A handshake now gets up to 4 s, never more than a fair share of
  the request's 8 s budget, and a failed one is retried, cycling the relays,
  after a short pause that doubles each round, until too little time is left
  to use. Nothing reaches the wallet before a handshake succeeds, so the
  retry is safe for an invoice too. A relay that is down now takes about 6 s
  to fail instead of about 1 s. The WordPress, PrestaShop, FOSSBilling and
  Paymenter plugins bundle the PHP engine and carry the fix.
- Fixed (WordPress): a failed price or wallet lookup no longer hides
  OpenReceive from checkout. WooCommerce's `is_available` and Easy Digital
  Downloads' gateway filter called the price feed (and, with a cold cache,
  the wallet) on every page that lists payment methods, and dropped the
  method on any error, so a store with no other gateway said "There are no
  payment methods available" for a while. They now check only local state:
  a wallet code is saved and parses, the payment tables exist, and the store
  currency is one the price feeds quote. A failure at pay time shows the
  payer the error with Try again.
- Fixed (WordPress): a settings save the wallet's relay did not answer says
  so: "OpenReceive settings were not saved: the wallet's relay did not answer
  in time. Your codes were not checked. Press Save again." It used to tell
  the shop owner to check codes that were fine. Other save failures now add
  the redacted reason, as Easy Digital Downloads already did.
- Fixed (checkout): a failed Bitcoin invoice shows a Try again button. The
  element showed the error as bare text over the method list, with no way
  forward; React showed nothing at all. Both now show the message and a Try
  again that requests the invoice again. When the wallet or its relay did not
  answer (`WALLET_UNAVAILABLE`, `TIMEOUT`), the payer reads "The payment
  service did not answer in time. Please try again." instead of the engine's
  own text ("Configured NWC relays are unavailable."), on the invoice, the
  swap address and the "Could not start checkout." screens. Every other
  server message is kept. `payerErrorMessage` is exported from
  `@openreceive/browser/headless` for custom UIs.
- Fixed (checkout): the swap breakdown's first row reads "Total", not "Cart
  total", which was wrong for a donation or an invoice, and shows the
  checkout's own fiat amount. It showed the swap provider's valuation of the
  payout, rounded on the provider's rate, so a $49.00 order could read
  $48.99. The fee is measured from the same total. The provider's figure is
  still used when the checkout's amount is in another currency. The
  `cartTotal` field and label key keep their names.
- Changed (checkout): a settled payment reads "Payment received / Thank you.
  Your payment is confirmed." instead of "Backend settlement verified.".
- Fixed (doctor): `openreceive doctor --db <file.sqlite>` on Node 22.5 to
  22.12, where `node:sqlite` is behind a flag, reads the file with the app's
  own better-sqlite3 instead of failing a check the app passes.
- Docs (agent directions): a donations and pay-what-you-want rule in every
  library stack's directions. The amount enters through the host's own route
  and is saved on a row before checkout, with a floor, a cap and two decimal
  places, refused rather than rounded. "Both codes set, skip to step 5" no
  longer skips covering `.env` in `.gitignore`. The Node quickstart says a
  plain-HTML page installs `@openreceive/elements` and links its standalone
  build steps, the Node guides say `node:sqlite` needs Node 22.13, and the
  API reference names the `pay_in_asset` / `pay_asset` difference on
  `/swaps/quote`.
- Added (Vendure): `@openreceive/vendure` now ships its own `CHANGELOG.md`
  (Vendure entries only), which Vendure's plugin directory requires and
  displays, and the plugin class carries the `@category Plugin` tag the
  directory builds its docs from. `release:prepare` and `release:stamp`
  handle its headings with the gem changelogs, and `check:release` checks it.
- Changed (WordPress): the WordPress.org listing says what store owners search
  for. The plugin is now "OpenReceive – Crypto Payments for WooCommerce & Easy
  Digital Downloads (Bitcoin, USDT, USDC)", in both the readme and the plugin
  header; its tags are crypto, bitcoin, usdt, woocommerce and payment gateway;
  and the short description and the Plugins screen's description read "Accept
  crypto in WooCommerce or Easy Digital Downloads: Bitcoin, USDT and USDC, paid
  to your wallet in Bitcoin. No approval necessary, no API key." USDT and USDC still
  arrive only through a configured swap provider, as BTC over Lightning.
- Added (Odoo): the module is ready for the Odoo Apps store. It has a store
  page (`static/description/index.html`) that names the outside services it
  contacts, a cover image, and a 256-pixel icon. The provider form now says
  what the module contacts once a code is saved: the wallet through the relay
  in its code, the BTC price feeds, and, with a swap code, the swap provider.
  `npm run release:odoo-apps:publish` pushes each release's module to the
  `19.0` and `20.0` branches of `OpenReceive/odoo`, the repository the store
  scans, with the version under each Odoo series (`19.0.<version>`).

## 0.4.31 - 2026-10-20

- Fixed (Ruby, Python, PHP): a reconcile pass now stops once the wallet has
  listed every invoice it is looking for, unpaid ones included, as the Node
  engine and the BTCPay Server plugin already did. While a payer waited on an
  unpaid invoice, each pass read three pages of wallet history: the empty
  settled view, the unpaid page that lists the invoice, and an empty page
  after it. It now reads two, one wallet call fewer per pass. A pass that
  stops there still closes an invoice the wallet lists as pending after
  expiry plus the 900-second grace, as a pass that read on to the empty page
  did. A new `spec/test-vectors/reconcile-progress.json` vector pins both in
  all four engines. The WordPress, PrestaShop, FOSSBilling and Paymenter
  plugins bundle the PHP engine, so their 0.4.31 ZIPs carry the fix; the
  Odoo module gets it from the `openreceive` Python package.
- Changed (Rails): `openreceive-rails` now requires `nwc-ruby ~> 0.4`.
  nwc-ruby 0.4.0 derives a connection's encryption key once per client
  instead of on every wallet call and notification; the pure-Ruby derivation
  took about 33 ms on a laptop, more on a server vCPU, twice per call. The
  engine keeps one client per process, so reconcile passes, wallet history
  pages and the `openreceive:notifications` worker all reuse that key. The
  client API and the wire format are unchanged.
- Changed (registries): new keywords and descriptions, metadata only. Every
  published npm package and the `openreceive/openreceive` and
  `openreceive/laravel` Composer packages add the keywords `stablecoin`,
  `usdt`, `usdc`, `payment-gateway`, `self-hosted` and `bitcoin-payments`.
  `@openreceive/medusa` adds `medusa-v2` and `medusa-plugin-integration`,
  the keywords Medusa's integrations page lists plugins by. The Python
  package names Flask in its description, adds the `Framework :: Flask`
  classifier and the keywords `flask`, `payment-gateway` and `self-hosted`.
  The gem summaries name the optional USDT and USDC swaps, and the core gem
  names Rails. USDT and USDC still arrive only through a configured swap
  provider, as BTC over Lightning in the merchant's wallet.

## 0.4.30 - 2026-10-19

- Added (PrestaShop): a native payment module for PrestaShop 9, built as a
  release ZIP, `openreceive-prestashop-<version>.zip`, with one `openreceive`
  folder for the back office's **Upload a module** or for `modules/` and
  `php bin/console prestashop:module install openreceive`. Its dependencies
  are prefixed inside the module's `vendor.phar`, and the checkout's script
  ships in `views/assets`. The customer picks the option at checkout;
  PrestaShop creates the order in the module's "Awaiting Bitcoin payment"
  state and its order confirmation page shows the checkout, as do the order's
  page in the customer's account and guest order tracking. A settled payment
  is recorded as an order payment whose transaction id is the payment hash,
  in the settlement transaction on PrestaShop's own database connection;
  after the commit the order moves to "Payment accepted", with PrestaShop's
  invoice and email, and every checkout request and reconcile pass finishes
  an order that missed that step. Only the order's customer, or a browser
  PrestaShop showed the order's page to, may pay it, and every write needs
  the page's token. Codes are saved on the module's Configure page or from
  stdin with `bin/console openreceive:configure`, encrypted with the shop's
  key; `openreceive:doctor`, `openreceive:test-invoice [--new]` and
  `openreceive:reconcile` (a cron line every five minutes, since PrestaShop
  has no scheduler) complete the commands. PrestaShop's integration page now
  shows this module; the BTCPay Server route stays as its own guide.
- Added (Vendure): `@openreceive/vendure`, a plugin and payment method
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

- Added (Odoo): a payment provider module for Odoo 19 and 20, self-hosted or
  on Odoo.sh. Each release attaches `openreceive-odoo-<version>.zip`, the
  module folder `payment_openreceive`; its Python side is the `openreceive`
  package at the same version. The customer picks OpenReceive on Odoo's
  payment step, at checkout or on an invoice's payment link, and pays on the
  module's checkout page; only the browser session that started the payment
  may pay it. The amount is the payment transaction's, read on the server.
  Settlement marks Odoo's transaction done and runs Odoo's post-processing in
  the same database transaction, so the order is confirmed when the checkout
  reports the payment; a post-processing failure leaves the transaction done
  for Odoo's cron. The payment tables live in Odoo's own PostgreSQL, through a
  repository on Odoo's cursors that switches each transaction to READ
  COMMITTED for the per-reference lock. Codes are saved from the provider form
  or `odoo openreceive configure` (stdin), in the module's own table, only
  after the wallet answers as receive-only. `odoo openreceive doctor`,
  `test-invoice` and `reconcile`, and a one-minute scheduled action for
  customers who left. Odoo's integration page is now this module; Odoo through
  BTCPay Server stays a guide that the quickstart links. Tested on Odoo 19 and
  20 with the live payment checks; a trial platform, `odoo`, and a CI lane on
  both series.
- Changed (Python): `openreceive` accepts `cryptography` 41 and newer (was 42),
  so it installs beside the system packages of Odoo's official Docker image,
  whose Ubuntu ships 41. The library uses nothing newer.
- Fixed (Medusa): the quickstart's storefront route for the Next.js starter
  now serves the checkout's stylesheet in a production build. Next's webpack
  build replaced the route's imported `createRequire`, so `next build` gave a
  route that answered 500 and an unstyled checkout; the route now imports
  `node:module` natively. Existing storefronts: replace the route file with
  the quickstart's. CI now runs `@openreceive/medusa` in a real Medusa 2 on
  every push, and the trials have a Medusa shop.
- Docs: a review of openreceive.org corrected the guides. The WordPress
  hosting page covers Easy Digital Downloads; the BTCPay plugin's safety
  upgrade link works (branch `master`); the deploying guide installs the
  WordPress plugin from WordPress.org and lists every integration's runtime;
  the BTCPay plugin reference names version 0.4.13 and the setup page's real
  buttons; the authorization and automated-swaps guides cover Python and PHP;
  the FastAPI quickstart's API links land on their sections; the Security
  guide says what to search browser bundles for; the Vercel guide has a path
  for an existing Next.js app without v0, and v0 no longer carries a Tested
  badge earned on Vercel; the guide index lists every integration.

## 0.4.29 - 2026-10-19

- Added (FOSSBilling): the module installs its own payment gateway, so
  FOSSBilling's extension directory can install OpenReceive with one click.
  The module now carries the gateway (`modules/Openreceive/Gateway`) and
  writes it into `library/Payment/Adapter/OpenReceive` each time it is
  activated, replacing only OpenReceive's own gateway files from another
  version; any other file there stops the activation with a message. Each
  release attaches a second ZIP, `openreceive-fossbilling-module-<version>.zip`:
  the module alone, its files at the top, the shape FOSSBilling's directory
  unpacks into `modules/Openreceive`. The whole-extension ZIP is unchanged.
  Deactivating the module now turns its gateway off, since a deactivated
  module serves no checkout, and activating it again turns the gateway back on
  when a wallet code is saved; uninstalling leaves the gateway off and keeps
  its row, files and the payment tables. Doctor has a new line, `Payment
  gateway files`. Tested with FOSSBilling 0.8.8's own Install and Activate
  buttons in the admin area, then the live payment checks; on FOSSBilling
  0.8.0, install, activation, the doctor and a test invoice.

## 0.4.28 - 2026-10-18

- Added (WordPress): Easy Digital Downloads. The WordPress.org plugin now adds
  an EDD gateway beside its WooCommerce one and runs with either store, or
  both, so it no longer declares `Requires Plugins: woocommerce`, and its
  WordPress.org listing is now "OpenReceive – Bitcoin Lightning Payments for
  WooCommerce & Easy Digital Downloads", tagged for both stores. The
  customer picks the method at EDD's checkout; EDD records a pending order and
  its purchase confirmation page shows the checkout. The payment's completion
  marker commits with the settled payment row, then EDD completes the order
  with the payment hash as its transaction id, which sends the receipt and
  opens the downloads; interrupted completions finish on the next request or
  scheduled pass. EDD references are `edd-<order id>`, so they never meet a
  WooCommerce order id. The codes are the same encrypted settings, saved from
  Downloads → Settings → Payments → OpenReceive or with
  `wp openreceive configure`; `--enable` also turns the gateway on in EDD,
  and `wp openreceive test-invoice --new` mints an invoice for a pending test
  order. Doctor's first line is now `Store:` and names the active stores. On a
  site without Action Scheduler the reconcile pass runs on WP-Cron. The
  engine's warnings now reach the store's log (WooCommerce's, else EDD's debug
  log). Docs: the Easy Digital Downloads quickstart and agent directions
  (/agent-directions/edd.md, `references/edd.md` in the skill). The WordPress
  CI shop runs EDD beside WooCommerce: an EDD integration script and a guest
  purchase in Chromium run on every push.
- Added (Node): MySQL and MariaDB for the payment tables. `createHost({ db })`
  takes a mysql2 Pool or Connection (promise or callback API), and `knexDb`,
  `prismaDb`, `typeOrmDb` and `sequelizeDb` take `"mysql"`.
  `npx openreceive scaffold payments --dialect mysql` writes the migration for
  every supported ORM, and `paymentsSchemaSql("mysql")` /
  `paymentsSchemaStatements("mysql")` render the DDL: InnoDB tables with a
  binary collation. Each order is locked by a row in `openreceive_meta` held
  until commit, not by `GET_LOCK`, which Vitess databases such as PlanetScale
  restrict; PlanetScale itself is not tested. References compare exactly even
  in a table an ORM made with a case-insensitive collation. CI runs the
  repository contract on MySQL 8.4 and MariaDB 11.8 through mysql2, Knex,
  TypeORM and Prisma (`@prisma/adapter-mariadb`). Sequelize 6 on both servers
  was checked by hand once; CI covers its MySQL mapping with unit tests.
- Added (Paymenter): a gateway extension for Paymenter 1.5+, the open-source
  billing panel for hosting companies. Each GitHub release attaches
  `openreceive-paymenter-<version>.zip`, one `OpenReceive` folder for
  Paymenter's `extensions/Gateways/` with the engine and the checkout script
  bundled. The client pays from the invoice's own payment dialog; the payment
  is recorded on the invoice with Paymenter's own call, in the transaction
  that settles it, with the payment hash as its transaction id. Artisan
  commands save codes from stdin (`openreceive:configure`), check the install
  (`openreceive:doctor`), mint a test invoice (`openreceive:test-invoice`) and
  run a reconcile pass, which Paymenter's scheduler also runs every minute.
  Docs: the Paymenter quickstart and agent directions
  (/agent-directions/paymenter.md, `references/paymenter.md` in the skill).
- Added (Medusa): `@openreceive/medusa`, a plugin and payment provider for
  Medusa 2 (Node 22.12+). The buyer pays at the storefront's checkout before
  the order is placed: the provider answers a settled payment as captured and
  an unsettled one as pending, so Medusa will not complete the cart before it
  settles. Each Medusa payment session is the payment's reference, and the
  plugin keeps its attempts in Medusa's own database over Medusa's own
  connection. A payment settled after the buyer left is placed through
  Medusa's process-payment workflow by the plugin's job, every minute. The
  checkout's routes sit under `/store/openreceive` behind the publishable key;
  `npx medusa db:migrate` creates the tables, and
  `npx medusa exec ./node_modules/@openreceive/medusa/dist/enable-openreceive.js`
  offers the provider in every region. A refund made in the Medusa admin is
  recorded only, as for Medusa's manual payments. Docs: the Medusa quickstart
  with the code for Medusa's Next.js starter, and agent directions
  (/agent-directions/medusa.md, `references/medusa.md` in the skill).
- Added (FOSSBilling): an extension for FOSSBilling 0.8+, the other
  open-source billing panel. Each GitHub release attaches
  `openreceive-fossbilling-<version>.zip`, which unzips into FOSSBilling's own
  folder: a module (`modules/Openreceive`: encrypted settings page, routes,
  console commands, a cron hook) and a payment gateway
  (`library/Payment/Adapter/OpenReceive`), with the engine and the checkout
  script bundled. The client pays on FOSSBilling's own payment page. A
  settled payment is recorded as FOSSBilling's gateways record one: a
  transaction with the payment hash as its id and the amount on the client's
  balance, in the transaction that settles it; the balance then pays the
  invoice. `php modules/Openreceive/activate.php` activates the module from a
  shell, and console commands save codes from stdin
  (`openreceive:configure`), check the install (`openreceive:doctor`), mint a
  test invoice (`openreceive:test-invoice`) and run a reconcile pass, which
  every FOSSBilling cron run also runs. FOSSBilling's official Docker image
  lacks GMP; the quickstart adds it with a two-line Dockerfile. Docs: the
  FOSSBilling quickstart and agent directions
  (/agent-directions/fossbilling.md, `references/fossbilling.md` in the
  skill). The Paymenter and FOSSBilling builds share one bundling step
  (`tools/release/php-extension-bundle.mjs`).
- Docs: a Bolt guide (/guides/bolt), agent directions for Bolt
  (/agent-directions/bolt.md, and `references/bolt.md` in the skill), and a
  Supabase Edge Functions recipe. Bolt apps are Vite React pages on one site
  with Supabase Edge Functions on another: one server function, `openreceive`,
  serves the payment routes with 0.4.27's `cors` option, letting through
  Bolt's preview hosts and `bolt.host` sites; the page's React `<Checkout>`
  sends the buyer's Supabase token, and `authorize` checks it. Because Bolt
  pages insert orders themselves, a trigger takes each order's price from the
  products table. The Supabase guide's Edge Functions section now links the
  recipe for its code. Agent trials run a Bolt-shaped shop on a local Supabase
  stack, with a real browser as the buyer. Bolt's own agent and Supabase's
  hosted gateway are not tested.

## 0.4.27 - 2026-10-15

- Added (Node): a `cors: { origins }` option on `createStack` and the
  `@openreceive/http` handler, for routes on another site than the shop's
  pages, as on a Supabase Edge Function. A listed origin passes the
  `Sec-Fetch-Site: cross-site` check and its preflights are answered; every
  other origin is refused as before. Credentials are never allowed across
  sites, so the page sends a token (the React `<Checkout fetch>`) and
  `authorize` checks it. The Supabase guide gains an Edge Functions section,
  and CI runs the engine in Supabase's edge-runtime on both storage routes.
  Supabase's hosted platform and Bolt are not tested.
- Changed (Express): the adapter reads the request body itself when no
  Express body parser ran before it, so a checkout no longer answers 500 when
  `express.json()` is missing or mounted after OpenReceive. NestJS no longer
  needs `app.useBodyParser("json")` before the mount. The body is read only
  when a route needs it, after the cross-site and content-type checks, and
  under the same 64 KB cap; a larger one answers 413. When something else
  already drained the body without setting `req.body`, the adapter still
  answers the 500 that names the missing body parser. The NestJS quickstart
  and directions drop the rule; the API reference describes the behaviour
  under `openReceiveExpress`.
- Docs: agent directions for mobile apps (React Native or Expo, Flutter,
  Swift, Kotlin), at /agent-directions/mobile.md and in the skill as
  `references/mobile.md`. They check what the app sells against the store
  rules, find the app's server and add OpenReceive there with that stack's
  own directions, then make the app open the checkout page and ask the server
  whether the order is paid. They have no Tested badge: the trial harness
  cannot run a phone app.
- Docs: Odoo, Magento and PrestaShop through BTCPay Server, each with a merchant guide
  and a Tested badge from `npm run trial:btcpay-route`, which runs the store's
  own BTCPay module against BTCPay 2.4.5 with the published OpenReceive plugin
  end to end. Site contract v11 adds these `via-btcpay` rows.
- Docs: agent directions for SvelteKit, Nuxt, Astro, React Router and
  TanStack Start on Node, each with its recipe inlined as the quickstart, and
  agent trials that pass 3 of 3 on each. Site contract v10: a recipe row may
  carry agent directions. The Node, Fastify, Next.js, NestJS, TanStack Start,
  FastAPI, Django and Flask directions gain an "If the database is Supabase"
  branch in their database step: the transaction pooler, Supabase's
  certificate authority, and closing OpenReceive's tables to the Data API.
- Fixed (Node): when the wallet was unreachable at boot, a stack built with
  `createStack` (and every adapter's all-in-one form) answered each request
  with the 503 `WALLET_UNAVAILABLE`, and then the process exited: the
  stack's `ready` promise rejected with no handler, unless the host awaited
  it. A Deno isolate ended the same way, before it could answer. `ready`
  still rejects for a host that awaits it.
- Fixed (Rails): a host without ActiveJob (`rails new --minimal`, or an app
  that loads only the railties it uses) could not boot in production. Eager
  loading reached `OpenReceive::ReconcileJob`, a subclass of
  `ActiveJob::Base`, and stopped with `uninitialized constant
  OpenReceive::ActiveJob`; so did `bin/rails generate openreceive:install`.
  The engine now skips its `app/jobs` when ActiveJob is not loaded.
- Fixed (Node): `npx openreceive doctor --url` passed an Express app with no
  JSON body parser in front of the OpenReceive middleware, and every checkout
  then answered 500. Doctor now also POSTs a JSON body to its probe path and
  fails with the adapter's own fix (`app.use(express.json())`).
- Fixed (Node): the `OPENRECEIVE_PAYMENTS.md` that `openreceive scaffold
  payments` writes marked the order paid with the ORM's own connection and
  said plain ORM calls were fine. Its first `onPaid` example now uses the
  `query` it receives, inside the settlement transaction, as the agent
  directions and the [ORM guide](docs/guides/node-orms.md) say.
- Changed (Node, Python, PHP): doctor no longer says to install the agent
  skills when the project already has them. A merchant who had installed the
  Claude Code plugin was told to run `npx openreceive skills install`. Doctor
  now reports `installed` when it finds `integrate-openreceive` in
  `.agents/skills/` or `.claude/skills/`, or the `openreceive` plugin enabled in
  `.claude/settings.local.json`, `.claude/settings.json` or
  `~/.claude/settings.json`. Otherwise it calls the install optional.
- Docs: the Claude Code plugin's description lists every stack the skill
  covers, as Claude Code's install screen shows it. Flask, NestJS, Fastify,
  Next.js, the recipe stacks and Lovable were missing. The skill's own
  description adds Flask, Lovable and Supabase. /agents puts each install
  command in its own block with a copy button.
- Docs (Rails): the quickstart and directions say to add `<%= csrf_meta_tags %>`
  to the layout that renders the checkout when it is missing, since without
  it every checkout answers 403, and never to skip forgery protection to get
  past that.
- Docs (Rails): slim images also need `libssl-dev`. `nwc-ruby`'s connection
  libraries need a newer `openssl` gem than Ruby ships, and Bundler compiles
  it against the OpenSSL headers.
- Docs (PHP): `$engine->doctor()` runs the wallet preflight only when it gets
  the same factory `Doctor::report()` takes; without it the preflight line
  reads `skipped`.
- Site contract v9: every framework row says what kind of integration it is
  (`package`, `plugin`, `guide`, `recipe` or `via-btcpay`) and carries a
  capability record: the runtime and databases it is tested on, where its
  secrets live, what a refund can do, and what a mobile app may assume. The
  SvelteKit, Nuxt, Astro, React Router and TanStack Start recipes join the
  table, so each gets an `/integrations` page. A recipe row has no agent
  directions and no example app, and its page links the recipe. NestJS and
  Flask are `guide` rows: each is a quickstart over another package.

## 0.4.26 - 2026-10-14

- Fixed (PHP): a plain PHP app's checkout was 5–10 times slower than
  Laravel's. `Service::fromEnvironment()` kept nothing between requests. So
  every route asked the wallet for its info event (about 0.5 s) and fetched
  the BTC price and the swap provider's currencies and rates again
  (0.5–1.5 s). Routes that slow also kept the reconcile gate open, so most of
  them ran a wallet scan too. Under a web server, `fromEnvironment()` now
  keeps all of it in `OpenReceive\Support\FileSharedCache`: a directory under
  the system temp dir that only the PHP user can open, named from a hash of
  the codes and the install path, so a new code is checked live. Command-line
  runs (doctor, the notifications worker) still ask the wallet. Pass
  `sharedCache:` to use your own cache or `false` for none, and
  `walletInfoCacheSeconds: 0` to keep the preflight live. The info cache is
  `OpenReceive\Nwc\CachedWalletInfo`, the core twin of the Laravel adapter's.
  On an agent-built plain PHP shop with the trial wallet, the second
  `checkouts/prepare` went from 5.0 s to 6 ms, a swap quote from 6.2 s to
  5 ms, and the 13 routes of a checkout and a reload from 34 s to 12 s. The
  price feed is also asked far less often, which avoids its 503 "Exchange
  rates are temporarily unavailable" when several shops share an address.
- Fixed (Laravel): `php artisan openreceive:notifications` stops on SIGTERM.
  The wallet-info wrapper did not pass the stop on, so the listener kept
  running until its relay connection ended.
- Changed (PHP): `Doctor::report()` heads its output `OpenReceive doctor`, as
  the Node doctor does, instead of the artisan command name
  `openreceive:doctor`, which a plain PHP app's `bin/doctor` also printed.
- Docs: four new recipes mount `@openreceive/http` as a web-standard route
  on Node: [SvelteKit](docs/recipes/sveltekit.md) (an endpoint, with
  `@openreceive/svelte`), [Nuxt](docs/recipes/nuxt.md) (a Nitro server route,
  with `@openreceive/vue`), [Astro](docs/recipes/astro.md) (an on-demand
  endpoint, with the `<openreceive-checkout>` element) and
  [React Router](docs/recipes/react-router.md) (a resource route, with
  `@openreceive/react`). Each builds one stack per process on its first
  request and reads the framework's own session and client address. Each was
  checked by building a fresh app on the current major (SvelteKit 3.0, Nuxt
  4.6, Astro 7.3, React Router 8.4) and running it on Node in Docker with
  Postgres and the trial wallet: the buyer's page showed the invoice in
  Chromium, a stranger got 403 and a 404 page, a payer-supplied amount got
  400, and a settled invoice ran `onPaid` once. SvelteKit 3 and Astro keep
  `.env` out of `process.env` in development, where OpenReceive reads the
  swap settings, so those two recipes say how to load it. The Node and
  Next.js directions link the four recipes.
- Docs: the agent directions say that a paid order's page shows that it is
  paid and no checkout. A checkout that settles on the page updates the
  page's status line and stays mounted as the payer's receipt. The 0.4.25
  starters already do this; an app built from the directions did not, and
  its paid order's page showed a checkout that could not start. Under Docker
  Compose the directions now recreate the container after writing `.env`,
  because `docker compose restart` keeps the old environment. The Supabase
  guide says that only the React `<Checkout>` takes a `fetch`.

## 0.4.25 - 2026-10-13

- Fixed (all engines): the reconcile gate's interval now also runs from the
  end of the last pass, not only from its claim. A pass slower than the
  interval used to leave the gate open when it ended, so every request in a
  checkout's back-to-back burst ran a wallet scan of its own. On the PHP
  checkout a scan took about 3 s, so each click cost 3–4 s and a reload took
  15 s. The gate row stores `finished_at`; older engines ignore it. The gate
  only gets stricter: it still refuses every scan the old rule refused, and a
  refused request answers from the host's row without waiting. So the wallet
  and its relay see fewer scans, about half as many under steady traffic. A
  payment can take up to one scan longer to show as paid.
- Fixed (PHP): a reconcile pass reuses one relay connection for its history
  pages instead of a TLS handshake per page (about 0.4 s each). A mint
  (`make_invoice`) still opens its own connection.
- Added (PHP): `Service` takes an optional `sharedCache`
  (`OpenReceive\Support\SharedCache`) that keeps the BTC price and the swap
  provider's currency list and rates between requests. PHP builds the engine
  for every request, so each route used to fetch them again (0.5–1.5 s).
  `openreceive/laravel` passes the app's default cache store and the
  WordPress plugin its transients. Measured on the trial wallet's public
  relay with the engine rebuilt per request, a reload went from five scans
  (14 s) to one (2 s).
- Added (React): `<Checkout fetch>`, the fetch every checkout request goes
  through: prepare and create, the status poll, and the swap quote, start,
  status and refund calls, in create and snapshot mode alike. An app whose
  sign-in is a bearer token kept in the browser (plain supabase-js keeps it in
  localStorage) passes a fetch that adds the `Authorization` header, and its
  `authorize` sees the same user on every call. The old prop, `createFetch`,
  covered only prepare and create, so the poll and the swap calls went out
  with cookies alone and such an app's `authorize` refused them. `createFetch`
  still works, now covers every request too, and is deprecated.
  `useCheckout` and `CheckoutProvider` take the same `fetch` for the poll and
  the refund calls. The Supabase guide shows the token route. The custom
  element and the Vue, Svelte and Angular wrappers keep using the page's own
  fetch.
- Added (docs): Flask is a directions target. /guides/quickstart-flask
  replaces the Flask recipe (/guides/flask-recipe redirects to it), and
  /agent-directions/flask.md hands it to a coding agent, with Flask on
  openreceive.org/integrations. Flask still has no adapter package: the app
  copies one file from the quickstart, `openreceive_flask.py`, a Blueprint
  over the engine. The quickstart keeps Flask-WTF's CSRF protection on the
  payment routes (the checkout sends `X-CSRFToken`), serves the checkout's
  script and stylesheet from the installed `openreceive` package, and names
  the object `openreceive doctor --app app:openreceive` reads.
  examples/flask-starter is the quickstart as a one-product shop, and the
  agent trials gain a Flask 3.1 shop (`npm run trial -- --platform flask`).
  The trials' live buyer now sends Flask-WTF's `csrf_token` form field.
  Three agent trials in a row passed on these directions, two with Codex and
  one with Cursor, so /integrations/flask shows Tested.
- Added (docs): a NestJS quickstart (/guides/quickstart-nestjs), agent
  directions for NestJS, and an /integrations/nestjs page. A Nest app mounts
  `@openreceive/express` with `app.use()` in `main.ts`, with
  `app.useBodyParser("json")` right before it: Nest adds its own JSON parser
  only when the app starts listening, after anything `main.ts` mounts, so
  without that line every checkout request failed with a 500. Nest's guards do
  not run for middleware, so `authorize` makes the guard's check itself. The
  hooks reach the app's services and its TypeORM `DataSource` through
  `app.get()`.
- Added (examples): examples/nestjs-starter, a one-product NestJS 12 shop on
  Postgres with TypeORM migrations, sessions and Handlebars views, built on
  the published packages. Checked in Docker against a test wallet: an order
  gets a Lightning invoice, another browser is refused, and a paid invoice
  marks the order paid.
- Added (docs): a guide for mobile apps (/guides/mobile-apps). The app opens a
  checkout page on its own server in a browser tab, through a one-time link
  the server turns into a cookie for that order, and asks its server whether
  the order is paid; the wallet code never ships in the app. A table says what
  the App Store and Google Play allow by kind of purchase, and where digital
  goods may link out to the web (US, EU, Japan, Brazil) and at what
  commission, from the stores' own pages as of October 2026. It has snippets
  for Expo, Flutter, Swift and Kotlin. The Node, Fastify, Next.js, FastAPI,
  Django, Rails, PHP and Laravel directions link it.
- Added (docs): Supabase is a Tested platform, and the Supabase guide says
  what is tested and what is not. Coding agents following the Express
  directions added checkout to an Express shop whose data is in a real
  Supabase project, reached through Supavisor's transaction pooler with
  Supabase's certificate: 3 of 3 runs passed on 0.4.24. Each created
  OpenReceive's tables, closed them to Supabase's Data API, issued a real
  invoice, refused a stranger and marked a paid order paid.
  /platforms/supabase is published. The agent trials gain
  `--platform supabase`, which runs on a real project named in the repo-root
  .env, empties its public schema before each run, keeps the database
  password out of reports and fails a run that shows it to the agent.
- Changed (docs): the Lovable guide says what is tested and what is not. The
  route runs in CI as a Cloudflare Worker against Supabase's database and
  PostgREST 14, the storage has run against a real Supabase project, and
  coding agents pass the guide's prompt on a shop built with Lovable's build
  setup. Lovable's own agent, Lovable Cloud and its migration approval are
  not tested, and the guide asks for an issue when Lovable does something it
  does not describe. Step 1 links Lovable's Secrets docs.
- Fixed (examples): the Next.js and Express starters' order pages say "Paid,
  thank you." as soon as the checkout shows the payment received. The status
  line came from the server render alone, so it said "Awaiting payment" under
  a settled checkout until a reload. The Next.js page refreshes on
  `onSettled`; `onPaid` has already marked the order paid by then. The Express
  page updates the line on `openreceive-settled`. An order page opened after
  the order is paid shows only the paid status. It used to show the checkout
  too, which said "Could not start checkout." because `amountFor` has no
  price for a paid order. A payment made on the page keeps its checkout and
  receipt.
- Security updates in the lockfiles: rbsecp256k1 6.0.2, which allows
  rubyzip 3.7.0 (the root and Rails demo bundles), and puma 8.0.2 in the Rails
  trial shop, whose Gemfile now asks for `puma >= 5.0` as `rails new` writes
  it. rbsecp256k1 6.0.2 builds libsecp256k1 v0.8.0 from bitcoin-core's release
  archive, checked against a pinned SHA-256. The Rails demo's bundler-audit
  ignore for the rubyzip advisory is gone. Apps on `openreceive-rails` take the
  same fix with `bundle update rbsecp256k1`; the gems already allow it.
- Tests (trials): a NestJS 12 trial shop (`npm run trial -- --platform nestjs`):
  TypeORM on Postgres, express-session sessions and server-rendered views.
  Three agent trials in a row passed on the NestJS directions, so
  /integrations/nestjs shows Tested.
- Tests (trials): the live check makes four `payments/check` calls in a row
  and fails when more than one of them ran a wallet scan
  (`live_one_scan_back_to_back`). The evidence lists each call's time.

## 0.4.24 - 2026-10-12

- Added (docs): a guide for serverless hosts (/guides/serverless): Netlify,
  AWS Lambda, Google Cloud Run and Google AI Studio, beside the Vercel guide.
  It covers pooled connection strings for Neon, Supabase, Cloud SQL and RDS
  Proxy (Aurora DSQL is not supported: it has no advisory locks), a 30-second
  function timeout (Lambda's default is 3), and why a serverless app needs no
  cron job or worker. The Node, Next.js, Fastify, FastAPI and Django
  directions link it.
- Tests (Python): CI runs the SQLAlchemy repository through PgBouncer in
  transaction mode too, with a new test of sustained concurrent checkouts.
  Through a transaction pooler, psycopg's default prepared statements fail
  under load with `prepared statement "_pg3_0" already exists`; the engine
  needs `connect_args={"prepare_threshold": None}`, as the Supabase and
  serverless guides say. Django's defaults need no change.
- Changed (packages): registry pages link the matching openreceive.org page.
  `@openreceive/express`, `@openreceive/fastify`, `@openreceive/next`, the
  three gems, the Python package, `openreceive/openreceive` and
  `openreceive/laravel` set their homepage to their `/integrations/` page
  (Rails for the gems, Django for Python, which also links FastAPI).
  `openreceive-rails`, the Python package and both Composer packages link
  their quickstart as documentation. The WordPress plugin's Plugin URI is
  `/integrations/woocommerce`.
- Fixed (JS): Supabase storage over HTTPS no longer hangs when two requests
  write the same order at once. The migration's write functions raised
  SQLSTATE 40001 when the order changed since the read, and PostgREST 14,
  which Supabase runs, retries a 40001 transaction at once and forever: the
  request timed out after 15 seconds, and the retries kept a PostgREST
  connection busy about 250 times a second after the client gave up. Two
  checkout requests for one order at once were enough. The functions now
  raise `PT409`, which PostgREST answers with a 409 and never retries, and
  the repository reads again. This is functions version 2: apply the
  migration again (`npx openreceive scaffold payments --supabase`, or the
  SQL on /guides/supabase-migration). Until then the payment routes answer
  503 and the log names the fix. CI now runs PostgREST v14.18, the version Supabase
  serves; v16.4 does not retry, which hid this. Found by
  `npm run test:live:supabase`, a new opt-in run against a real Supabase
  project: Supavisor with Supabase's certificate authority, the API gateway
  with an `sb_secret_` key, and the publishable key refused.
- Fixed (docs): the Lovable directions keep the app's own order flow. They
  said to create orders in a server function, and one 0.4.23 agent trial
  replaced the shop's order form route with one, so the shop's form stopped
  creating orders. The directions now say to call that function where the app
  already creates orders, and to keep those routes, forms and redirects.
- Fixed (examples): the Next.js + Postgres starter's preview starts in v0.
  v0 writes the project's variables to `.env.development.local`, and the
  starter's table script read only `.env.local`, so `npm run dev` stopped
  with "No database URL" before Next started. The script now loads env files
  with Next's own loader, `@next/env`, so it reads the files `next dev` and
  `next build` read. The Vercel guide also says what to do when Vercel asks
  for a Pro plan for an organization repository, or the starter's project
  name is taken.
- Fixed (examples): the Express + Postgres starter's `.replit` has a Replit
  workflow. It had only a `run` command, and current Replit runs an app
  through a workflow: an imported copy showed no Run button, and Preview said
  the shop had crashed while it listened on port 5000. The workflow is the
  one Replit Agent wrote on a real import: `npm start`, waiting for port
  5000.
- Fixed (JS): `openreceive doctor` reads the env files Next.js reads, in
  Next's order: `.env.development.local`, `.env.local`, `.env.development`,
  then `.env` (the production files when `NODE_ENV=production`). It read only
  `.env.local` and `.env`, so in a v0 project, whose codes live in
  `.env.development.local`, it reported `NWC_URI: missing`.
- Fixed (Python): `openreceive doctor` and `debug-report` read `.env` in the
  working directory, as `uvicorn --env-file .env` does, for variables the
  environment does not set, and before `--app` is imported. They read only
  the process environment, so an agent following the FastAPI directions got
  `NWC_URI is not set` and loaded the file into its shell. Sourcing it split
  each code at its `&` and printed the pieces in the transcript. Doctor prints
  the file name, never a value. `--env-file <path>` names another file, and
  `reconcile` and `notifications` read one only when it is given.
- Fixed (docs): the FastAPI directions and quickstart run doctor as
  `dotenv -f .env run -- openreceive doctor …`, which works on 0.4.23 too,
  and say never to `source`, `export` or `cat` `.env`. The quickstart also
  names the standalone checkout files for Jinja templates and where to copy
  them from: npm's `@openreceive/elements/dist/standalone/` or the PyPI
  package's `openreceive/django/static/openreceive/`.
- Changed (examples): every demo product costs $5.00 or more, so a payer can
  pick USDT, USDC or SOL. The starters' sticker was $1.00 and the buttons ran
  $1 to $10, below the swap providers' minimums (USDT $2.63, USDC $2.39,
  SOL $2.60 on 2026-10-12), so those coins showed greyed out with "Minimum
  amount". The sticker is now $5.00 and the buttons $5, $7, $9, $12, $15 and
  $20. ETH's minimum is near $20, so it can still be greyed out. A new step
  in the Rails, Django, Node and plain-PHP buttons demos reprices a database
  that was seeded at the old prices.
- Fixed (examples): the Express buttons demo's Angular tab no longer goes
  blank when a payer picks a coin. Starting a swap remounts the checkout to
  resume that attempt, and the demo had given Angular its own React-owned
  div as the component's host element. Destroying the old component removed
  that div from the page, so the new one mounted into a detached node. The
  demo now gives Angular a child element of its own. The weekly Demos run
  had failed on this since 2026-09-28. The Vercel guide also says that
  Neon's database gets a random name.

## 0.4.23 - 2026-10-11

- Added (JS): Supabase storage over Supabase's HTTPS API, for servers that
  cannot open a Postgres connection to Supabase. A Cloudflare Worker (and so
  every Lovable app) cannot: Supabase's database certificate comes from a
  private authority, and a Worker's sockets accept none. Pass
  `storage: { supabase: { url, key } }` to `createStack`, or `supabase` to
  `createHost`, with the project's secret key or `service_role` key.
  `npx openreceive scaffold payments --supabase` writes the Supabase
  migration: the same two tables, locked away from the Data API, and SQL
  functions that take the reference lock, check that the rows the library
  decided on are unchanged, and write. Fulfillment is the host's SQL function
  `openreceive_on_paid`, which runs inside the settlement transaction for the
  first settled attempt, so a failure there records nothing. Before serving,
  the repository checks the database and answers 503 if the functions are
  missing or another version, `openreceive_on_paid` is missing or still the
  placeholder, row level security is off, or `anon` or `authenticated` can
  reach any OpenReceive table or function. A new CI lane runs it against
  Supabase's Postgres image and PostgREST, including concurrent creates and
  settlements. Guide: /guides/supabase#supabase-over-https.
- Changed (JS): the SQL repository's reconcile gate and row parsing moved into
  modules shared with the Supabase repository. Behaviour is unchanged.
- Added (docs): a Lovable guide (/guides/lovable) with the prompt to paste
  into Lovable, and agent directions for Lovable's agent
  (/agent-directions/lovable/full.md). Lovable's agent has no terminal, so
  these directions ask for each code with Lovable's secure secret input,
  never for a command, and send it to /guides/supabase-migration, a new page
  that publishes the scaffold's Supabase migration as SQL to copy. The
  TanStack Start recipe gains its Supabase route, and the skill lists the
  Lovable directions. openreceive.org/platforms/lovable becomes a guide page
  with that prompt; it has a local agent trial and no Tested badge yet.
- Changed (JS): Supabase storage accepts a plain `http://` URL for a private
  host only: localhost, a private IP, or a one-word name such as
  self-hosted Supabase's `http://kong:8000`. A public host still needs
  `https://`, so the server key never crosses the internet in clear text.
- Added (release): the WordPress plugin is published to the
  [WordPress.org plugin directory](https://wordpress.org/plugins/openreceive/).
  Publishing a GitHub release starts the new `Publish WordPress.org` workflow.
  Once a maintainer approves it, it commits the release's WordPress ZIP to the
  plugin's Subversion trunk and version tag, together with the directory page
  images, and waits until wordpress.org lists the version. Every GitHub release
  still carries the ZIP.
- Fixed (WordPress): WooCommerce → Settings → Payments named the gateway
  `OpenReceive\WP\Vendor\OpenReceive`. The release build's dependency
  prefixing rewrote the quoted name because it equals the engine's namespace;
  the build now restores it, and the WordPress integration test checks the
  name in the built plugin.
- Changed (WordPress): the settings form labels the codes **NWC code**,
  **Lightning Swap Connect code** and **Backup Lightning Swap Connect code**
  instead of `NWC_URI`, `LSC_URI_PRIMARY` and `LSC_URI_BACKUP`, says what each
  one is for, and links to where to get one. The `wp-config.php` constants and
  Doctor keep the variable names. The Title field is empty by default and shows
  the title checkout uses as its placeholder, so it no longer reads "Bitcoin
  Lightning" while checkout says "Bitcoin & stablecoins"; a store that saved
  the old default sees the field empty. Until an NWC code is saved, the Enable
  checkbox says to enter one first.
- Changed (WooCommerce quickstart, agent directions and plugin README): install
  the plugin from WordPress.org: search for OpenReceive under Plugins → Add
  New, or run `wp plugin install openreceive --activate`. The directions pin
  the release with `--version` and fall back to the release ZIP when
  WordPress.org does not list that version yet.
- Changed (Laravel quickstart, PHP agent directions): adding GMP to an
  official `php` Docker image takes `libgmp-dev` before
  `docker-php-ext-install gmp`, which fails alone; the quickstart gives the
  Dockerfile step and where to run `composer require`, and forbids
  `--ignore-platform-req=ext-gmp`. Two of three Laravel agent trials had forced
  past the missing extension that way.
- Changed (BTCPay agent directions): the first action after the deployment
  checks is one question, the NWC code, with the wallet walkthrough; the LSC
  code comes in a later message; and the agent never searches the machine for
  a code. A new Step 1 saves each code through Greenfield from a request body
  the agent writes to a file, so no code appears in a command line. An agent
  that cannot use BTCPay's UI asks the user to install the plugin, and checks
  the store through Greenfield instead of the health check page.

## 0.4.22 - 2026-10-10

- Fixed (Python): wallet calls (`make_invoice`, `list_transactions`, the
  notification subscription) could fail with "timed out while waiting for
  handshake response", about one call in five against
  `wss://relay-nwc.rizful.com/v1` in one measurement. websockets' threading
  client reads on a background thread while the caller writes the WebSocket
  upgrade request; a TLS 1.3 session ticket arriving during that write lost
  the request. The relay connection now uses TLS 1.2 at most, which delivers
  its tickets inside the handshake, with certificate checks unchanged. A new
  test opens 40 sessions to a local relay that sends TLS 1.3 session tickets;
  it failed every run before the fix.
- Fixed (Laravel): `composer require openreceive/laravel` refused Laravel 13
  because the package allowed only `illuminate/*` 11 and 12 and the core
  package only brick/math below 1.0. Both now admit Laravel 13 (Symfony 8,
  `symfony/psr-http-message-bridge` 8, brick/math 1.0), and the suite passes
  on Laravel 12 and 13. A new Laravel 13 app locks Guzzle 8, which the NWC
  websocket transport does not support yet, so it installs with
  `composer require openreceive/laravel -W` (Guzzle drops to 7, which
  Laravel 13 accepts); the quickstart and README say so. The Laravel
  directions also say that a Compose variable reaches artisan but not the
  web server (`php artisan serve` hands requests only `.env`; php-fpm clears
  the environment), so the agent opens the checkout page as well as running
  doctor. Two trials passed doctor while every checkout returned 500.
- Changed (agent directions, all eight library stacks): the closing message
  is at most five short lines. When the app's orders belong to a session or
  cookie, the agent's test order cannot open in the user's browser, so the
  agent now hands over the shop's own page ("Open <url> and click Buy")
  instead of explaining order ownership. It no longer mentions swap minimums,
  which filmed trials on 0.4.21 kept repeating to the user. Docs only:
  openreceive.org can serve this on 0.4.21.
- Changed (agent directions, all eight library stacks), from the Fastify
  filmed trials on 0.4.21: when the request already names stablecoins (as
  "Enable Bitcoin and stablecoin payments" does), the second message is the
  lightning-swap.com walkthrough with no yes/no first, as the WooCommerce
  directions already said. The agent checks the env file with
  `grep … | cut -d= -f1`, which prints names only, instead of reading it
  back after a write. It restarts only the app's own server, by pid and on
  the app's port, never with `pkill` or `killall` by name. Docs only.
- Fixed (`openreceive doctor`, npm): the bin loaded `.env` into the
  environment before doctor read the env files, so doctor used `.env` but
  printed `env files: none used`, and `.env` won over `.env.local`, the
  reverse of the documented order. Doctor now reads both files itself.
- Fixed (Django): `manage.py openreceive_install` stopped on
  `openreceive.E001` ("cannot be imported") when run after adding
  `settings.OPENRECEIVE`, the quickstart's order, and the same check fires
  while `HOST` is unset, so the command never ran without `--skip-checks`.
  `openreceive_install` and `openreceive_doctor` no longer run Django's
  system checks; doctor reports a missing host module itself. Every agent in
  the 0.4.21 Django filmed trials hit it.
- Fixed (Django): a project that runs `django.contrib.admin`, which
  `startproject` installs, crashed at startup with `TypeError: type
  'ModelAdmin' is not subscriptable` once `openreceive.django` was installed.
  Since 0.4.4, the ledger admin subscripted `ModelAdmin`, which is generic
  only in django-stubs.
- Changed (agent directions, all eight library stacks), from the Django
  filmed trials: the last message starts "Setup is finished", names what to
  look at in one line and sends nothing after it (one agent of three copied
  the browser checklist out after it). The agent starts the server the way
  the project already does, on its own port, and when a compose file builds
  the app it runs the package manager, migrations and doctor inside that
  service (Laravel trial agents ran them on the host's older PHP and forced
  past it with `--ignore-platform-reqs`). To check that the app sees the
  codes, the agent runs doctor, never `printenv`: trial agents in Node, Rails
  and Laravel ran a names-only `printenv` that the directions forbid without
  offering another way. Django: fill in
  `openreceive_host.py` with the file-edit tool, never by line number.
- Changed (agent directions, WooCommerce): the hand-over is at most six
  short lines plus the cron sentence: the pay link, the methods, one line of
  what to look at. It never lists each coin's availability or a minimum. All
  three trials on 0.4.21 ended on 10 to 14 lines calling USDT and USDC
  "unavailable — below the provider minimum" for a $3 order. Docs only.
- Fixed (FastAPI): the quickstart's wiring raised `ConfigurationError` at
  import. It builds the app with `openreceive_lifespan(host, engine=…)`, then
  calls `openreceive_router(host, engine=…, rate_limiting=True)`, and the
  lifespan had already bound the host and engine, so the router's options
  were refused. The lifespan now finds its binding at startup, so either
  order works. The quickstart builds the router first, which also works on
  0.4.21. A trial agent copying the quickstart hit it.
- Fixed (docs, Express and Fastify): the quickstart's `authorize` example
  passed `request` to the app's session helper. `request` is a Web Request;
  the framework's own request is `native`, and a helper that reads
  `req.headers.cookie` finds nothing on a Web Request, so every payer got a
  403. A trial agent copied the pattern into a shop whose checkout then
  refused its own buyers. The quickstarts, the authorization guide and the
  directions now pass `native`.
- Changed (agent directions, all eight library stacks): the codes are written
  with the file-editing tool, never a shell command, which puts the code on
  the command line. The WooCommerce directions already said so; Cursor wrote
  the swap code with `python3 -c` in all three Fastify trials.
- Agent trials, renamed from the directions eval (`npm run trial`, `trials/`;
  a filmed trial is the same job on camera): a trial now fails when an
  OpenReceive command fails inside OpenReceive's own code (a traceback through
  the package, or an `openreceive.E` system check), a flag such as
  `--skip-checks` forces past a failure, the agent rewrites the installed
  package (one Django agent patched `admin.py` from its Dockerfile), the last
  doctor run is not clean, the closing message runs long, asks a question or
  mentions a minimum, or a command prints a code. Until now the harness never
  saw a failed command: Cursor files it under `failure`. The eight framework
  shops get the live checks: the shop's own order form, a real invoice, and a
  second visitor with their own session refused, with the shop's log when one
  fails. Trials may run in parallel (`--parallel`); Vercel trials still go one
  at a time. The fixtures move to current majors: Django 6.1 with the admin
  `startproject` installs, Express 5, Rails 8.1 (with `Bundler.require`, which
  the old fixture lacked) and Laravel 13. Trials no longer use a real wallet:
  a testkit NWC wallet service answers over a real relay and a test swap
  provider stands in for the real one, and after the buyer's invoice the
  wallet pays it and the trial checks that the shop's own order turns paid,
  which fails on the logging-only `onPaid` placeholder. Each trial picks its
  agent at random from Cursor (Grok 4.7) and Codex by default; `--agent` names
  one, Claude Code included. Vercel trials check the shop where it runs unless
  `--deploy` is given. A Tested badge now takes three passing trials in a row,
  and its `passed.json` entry names the agents and models and the directions
  file's hash.
- Changed (WordPress): activation no longer stops with `wp_die()` on a site
  without 64-bit PHP, GMP, sodium or MySQL. The WordPress.org review
  activates plugins in WordPress Playground, which runs SQLite and has
  neither extension, and reported the blocked activation as a failure. The
  plugin now activates and stays idle there: no tables, payment method,
  schedule or REST routes. The Plugins screen names what is missing,
  `wp plugin activate` prints it as a warning, and Doctor reports it.
  The tables are created on the first load once the site qualifies, and
  again after each plugin update, with WordPress's charset and collation.
- Changed (WordPress): admin notices appear only on the Plugins screen and
  WooCommerce settings. The "OpenReceive is unavailable" check ran on every
  admin page and fetched BTC prices each time.
- Fixed (WordPress): before a wallet was configured, the every-minute
  reconcile action failed each run with a configuration error. It now
  skips the wallet scan until a wallet is configured.
- The WordPress readme's External services section says that the wallet,
  exchange and block-explorer links at checkout are plain links the
  plugin never contacts.

## 0.4.21 - 2026-10-09

- Fixed: `openreceive doctor` read only the process environment, so right
  after a Next.js integration, with both codes in `.env.local`, it reported
  `NWC_URI` missing. One agent then sourced the file into bash. The `&` in
  each URI split the values and printed pieces of both codes on screen.
  Doctor (and `debug-report`) now fills `NWC_URI`, `LSC_URI_PRIMARY`,
  `LSC_URI_BACKUP` and `OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC` from
  `.env.local`, then `.env`, in the working directory. The order is Next's,
  and a variable the environment already sets wins. A new `env files:` line
  names the files it used and never prints a value. The Node, Fastify and
  Next.js directions say doctor reads the file itself and never to source it.
- Changed: the closing "Setup is finished" message in every library stack's
  directions is at most five lines and does not list what changed. It keeps
  the test order, because the link is that order. It names the methods the
  checkout offers. Agents had been writing 30-line wrap-ups, deleting the
  order behind the link, and calling stablecoins unavailable on a $1–$7 shop
  because of one coin's swap minimum. The checkout already shows a minimum on
  that coin's own tile.
- The Next.js directions eval shop now runs Next.js 16, which builds with
  Turbopack, as new apps do. Turbopack is the bundler that broke wallet
  preflight before 0.4.19.

## 0.4.20 - 2026-10-09

- Fixed: in an app styled with Tailwind v4, the stablecoin network picker
  never opened. The payer clicked USDT or USDC and nothing happened. The
  host's own `.hidden{display:none}` sat in the same `utilities` cascade
  layer as the checkout's sheet, loaded after it, and had the same
  specificity, so it beat the checkout's container-query rule that shows the
  picker. Replit Agent, v0 and Lovable all build apps this way; the Express
  and WordPress shops have no Tailwind. Inside the checkout's root, the
  shipped `styles.css` now scopes rules with `[data-openreceive-root]`
  instead of `:where([data-openreceive-root])`: one attribute of
  specificity, so a host utility of the same name cannot rearrange the
  checkout. On the root element itself nothing changed, so `--root-bg` and
  `padding` overrides work as before. The picker also no longer carries a
  bare `hidden` class, so an unlayered host `.hidden` (Tailwind v3,
  Bootstrap 3's `!important`) cannot hide it either. A new browser test
  loads a Tailwind v4 host sheet, compiled from every class the checkout
  uses, after the checkout's own and expects no layout change and a working
  USDT network step. Computed styles in the demo shop are unchanged: 0
  differences across 1.8 million values in 16 states (React and Vue, light
  and dark, desktop and phone width).
- Fixed: **Start over** on an expired invoice did nothing unless the host
  passed `onStartOver`, and no agent direction mentioned it. A payer who came
  back to an expired QR had to think of reloading the page. Now a checkout
  created from a `reference` (React `<Checkout>`, `<openreceive-checkout>`,
  and the Vue, Svelte and Angular wrappers) prepares the same order again by
  itself. It does not reopen the expired attempt. A host `onStartOver` still
  replaces the default. On the element, `openreceive-start-over` is now
  cancelable; a raw listener that wants to replace the default calls
  `event.preventDefault()`. A React snapshot-mode checkout with no handler no
  longer shows a dead button.

- New recipe: [TanStack Start](docs/recipes/tanstack-start.md). A server route
  under `/openreceive/` loads a `.server.ts` handler over `createStack`, and the
  page uses `<Checkout>` from `@openreceive/react`. Because of Cloudflare
  Workers, each request builds and closes its own pool and stack. Checked
  with an app built by Lovable's Vite config (`cloudflare-module`, Node
  compatibility) and run under workerd with a real wallet. The page rendered
  on the server, and in Chromium the Bitcoin option showed a real invoice.
  The routes answered: invoice 201, the same invoice on retry, `prepare` and
  `payments/check` 200, a stranger 403. The Next.js directions link it.

- New guide: [Bitcoin checkout with Supabase](docs/guides/supabase.md), for
  Node and Python servers. It covers the transaction pooler for the app and
  the session pooler for migrations, and trusting Supabase's own certificate
  authority. `pg` reads `sslmode=require` as verify-full and fails with
  "self-signed certificate in certificate chain", and that includes the
  `POSTGRES_URL` that Vercel's Supabase integration sets. The guide also locks
  OpenReceive's tables away from the Data API. On Supabase's image, new
  `public` tables were readable and writable with the anon key until row
  level security was on and the grants were revoked. Last, Supabase Auth in
  `authorize`. The Node and Python directions link it. Not yet tested against
  a live Supabase project.
- `examples/next-postgres-starter` no longer offers Supabase's
  `POSTGRES_URL` as a fallback. `pg` refuses it without Supabase's
  certificate authority, and the Supabase guide shows that setup.
- CI: a Cloudflare Workers lane (`npm run test:workers`). A Worker runs under
  `wrangler dev` with Node compatibility, the runtime of Lovable's TanStack
  Start apps. It reaches a fake receive-only wallet over a TLS relay, and
  PostgreSQL through PgBouncer in transaction mode. It checks four things:
  an invoice for the buyer, a refusal for a stranger, one live attempt under
  concurrent creates, and settlement with `onPaid`. On Workers, the database
  pool and the wallet connection must be built inside each request and
  closed before it ends. A stack in module scope is refused its wallet check
  at import, and its sockets hang on a later request.

- New guide: [Bitcoin checkout on Replit](docs/guides/replit.md), with
  screenshots of a real run on Replit: Secrets first, then one prompt for
  Replit Agent that fetches the Express directions, Power mode (Free mode
  stops partway), and publishing on Autoscale with the Secrets linked to the
  published app. Replit moves from planned to Tested on `/platforms/replit`.
- New: [`examples/express-postgres-starter`](examples/express-postgres-starter),
  a one-product Express shop on Postgres for Replit, with a `.replit` for
  Autoscale and a `replit.md` for Replit Agent. No build step: the server sends
  the standalone checkout straight from `@openreceive/elements`. Checked
  against Postgres 16 with the published 0.4.19 packages and a real wallet:
  a buyer's order got an invoice, and a stranger and another visitor were
  refused.
- Directions eval: a `replit` platform. The shop is Express on Postgres 16,
  and the codes are the app's Secrets. Replit has no deploy API, so the
  harness plays a publish locally: an empty production database, a rebuild,
  a restart, then the live checks the Vercel eval uses (now shared in
  `harness/live.ts`). A local pass does not earn a Tested badge.
- The Vercel and v0 guide has screenshots, from a real run of both paths:
  the starter's Deploy button (repository, Neon, `NWC_URI`), v0's Import from
  GitHub and its connection to the existing project, and adding checkout to
  a plain v0 shop with the guide's prompt (v0 finished in about five
  minutes; the checkout issued a real invoice). Corrected from the run: v0's
  Environment Variables panel now only links to Vercel, where the codes are
  added as Secrets for all three environments; the Deploy button already
  sets `NWC_URI` for Development; and v0's preview pane can drop the shop's
  cookie, so the guide tests checkout in a new tab.
- Directions eval, Vercel and Replit: no file in the test shop names the
  platform's variables any more. In three Replit runs the agent found the
  codes unset in its own shell, followed `compose.yml` to the variables file
  and listed it. They now load through a Compose override beside the shop
  that `COMPOSE_FILE` merges into every `docker compose`, the agent's
  included. Reading either file still fails the run.
- Site contract v8: platform pages and Tested badges. `docs/site/platforms.json`
  lists where people build and host apps: Vercel and v0 now, with Replit,
  Lovable and Supabase planned. The contract publishes the rows as
  `platforms[]` for a `/platforms` index and one `/platforms/<id>` page each.
  Every framework row gains `tested`: the date and release of its latest
  passing live eval, from the new `evals/directions/passed.json`. For an AI
  builder the copied prompt is the guide's platform-prompt block, which the
  eval also sends, so the published prompt is the tested one.
  `docs/internal/site-build.md` has the layout.
- The Vercel and v0 guide moved from `/guides/v0` to `/guides/vercel`, with
  301 redirects for the page and its markdown twin. New guide:
  [How we test platforms](docs/guides/how-we-test-platforms.md), what a Tested
  badge means and what it does not.
- Directions eval: a `vercel` platform. The shop is Next.js on Postgres, and
  the codes are project variables the agent must not ask for. After the agent
  finishes, the harness deploys the result to Vercel and checks the live
  site: a real invoice for the buyer, a refusal for a stranger. It passed
  21 of 21 checks on 0.4.19. The harness now refuses a truncated NWC code
  before it starts a run.
- Release tooling: the Composer publish pushes both split repositories before
  it waits for Packagist, and waits up to 20 minutes for each. In 0.4.19
  Packagist took longer than the old 10-minute wait, so the job failed after
  publishing.

## 0.4.19 - 2026-10-07

- New: [`examples/next-postgres-starter`](examples/next-postgres-starter), a
  one-product Next.js shop on Postgres that uses only the published packages.
  Its README has a Vercel Deploy button that creates a Neon database and asks
  for `NWC_URI`; every build creates the tables. It needs 0.4.19, because of
  the Turbopack fix below. Checked with a Next 16 production build: through
  PgBouncer in transaction mode, it minted a real invoice and refused a
  stranger's browser.
- New guide: [Bitcoin checkout in v0](docs/guides/v0.md), covering starting
  from the starter or adding checkout to an existing v0 app (with a prompt
  that fetches the Next.js directions), environment variables per Vercel
  environment, and how settlement runs without a worker.
- Next.js and Express directions: if the user says the two codes are
  already set as the hosting platform's environment variables or secrets
  (v0, Vercel, Replit, Lovable), the agent no longer asks for them or writes
  an env file.
- Node: a Next.js 16 production build (Turbopack, the default) could not
  reach the wallet. The NWC client was loaded through
  `new Function("return import(...)")` and `require.resolve`; Turbopack
  rewrites `require.resolve` to a numeric module id, so preflight failed
  with `The "path" argument must be of type string. Received type number`
  and every payment route answered 503. The test runs used the fake
  wallet, so they never loaded the real client. It is now a plain
  `await import("@getalby/sdk/nwc")`: still lazy, and something any
  bundler resolves. That also removes the `new Function` call that
  Cloudflare Workers forbid. Verified with a Next 16 production build
  against a real wallet.
- Node: Prisma on PostgreSQL failed every checkout. The per-reference lock
  selected `pg_advisory_xact_lock(...)`, whose `void` result Prisma's raw
  queries cannot read ("Failed to deserialize column of type 'void'"), so
  each create threw before an invoice existed. The lock now selects a
  constant from the function. `pg`, Knex and TypeORM were not affected, and
  the Ruby, Python and PHP engines read the `void` column fine. The ORM
  lanes had covered Prisma only on SQLite.
- New CI lane: the payments contract (concurrent retries, rollback,
  write-once settlement, the reconcile gate) runs through PgBouncer in
  transaction mode with prepared statements off, for `pg`, Knex, Prisma
  (`@prisma/adapter-pg`) and TypeORM. That is the connection serverless
  hosts get from Supabase's port 6543 and Neon's pooler. All four pass.
  Run it locally with `tests/orms/pooler/compose.yml`.
- Fastify: with the documented mount, `register(openReceiveFastify, { prefix:
  "/openreceive" })`, an unknown path under the prefix got Fastify's own 404
  instead of OpenReceive's JSON 404. `openreceive doctor --url` probes for
  that 404, so its routes check failed on a working install, and an eval
  agent wrote a fake OpenReceive 404 to pass it. The register scope is now
  the mount, and the router answers every path inside it.
- Agent directions for every library stack (Node, Fastify, Next, FastAPI,
  Django, Rails, PHP, Laravel) end the way WooCommerce Step 3 does: doctor is
  clean, the user gets the checkout link, the quickstart's browser check is
  theirs, the agent cannot pay the invoice, and one message says "Setup is
  finished" with no offer or question. A new non-negotiable keeps the agent
  in the application: no other project's files, no browser or Playwright.
  Eval runs on Node and Fastify ended on "checkout is live", took "Yes, go
  ahead" as a request for the browser check, and loaded Playwright from
  another checkout. BTCPay's directions end on a clean health check the
  same way.
- WordPress, ready for WordPress.org review: the plugin zip no longer ships
  the engine's PHPStan cache, test suites, examples or tool configs from
  bundled dependencies, or a `.DS_Store`. The 0.4.18 zip was 28 MB unpacked
  in 2,742 files; it is now about 10 MB in 1,100. The build fails if a
  generated autoloader still points at a pruned test file. The zip now
  carries `composer.json` so reviewers can see the dependencies. It also
  leaves out the fake wallet (`DemoWallet` and the engine's `Testing`
  classes): defining `OPENRECEIVE_DEMO_WALLET` on a store now enables
  nothing. The Docker example's staged plugin keeps it for its tests.
  `paragonie/sodium_compat` is no longer bundled: the plugin requires the
  sodium extension, and WordPress core already ships that polyfill.
- WordPress: the plugin is named "OpenReceive" in its header and readme, so
  the WordPress.org slug becomes `openreceive`. The directory derives the
  slug from the header and the name it showed would have produced
  `openreceive-bitcoin-lightning-payments-for-woocommerce`. Every PHP file
  exits when loaded outside WordPress. Activation also refuses 32-bit PHP,
  and `wp openreceive doctor` reports it.
- WordPress: readme.txt is rewritten as the directory listing, with a full
  external-services section (wallet relay, price feeds, swap provider). The
  price mirror's terms and privacy policy live at the new site-owned path
  `/privacy`.
- New guide: [WordPress hosting requirements](docs/guides/wordpress-hosting.md),
  covering GMP and sodium availability on common hosts and how to check a
  site. WordPress's Site Health screen cannot detect a missing GMP.

## 0.4.18 - 2026-10-06

- WordPress: `wp openreceive doctor` asks each configured swap provider for its
  asset list and fails on a named line ("Swap provider <name>") when one does
  not answer or offers no assets. A set LSC code alone used to pass, so an
  agent facing a dead provider read the plugin source instead. The gateway's
  Doctor panel shows the same line.
- WordPress: `wp openreceive test-invoice` also lists the methods the
  order-pay page offers for that invoice: Bitcoin Lightning, then each swap
  asset with its network, available or with the reason it is not.
- WooCommerce agent directions, from an eval run of the 0.4.16 directions that
  never finished: nothing about PHP, images or the database before both codes
  are in the chat; Step 3 ends setup at `test-invoice` and a clean doctor, says
  the agent cannot pay the invoice and must not look for a way to, and rules
  out mail, extra containers and cron. Cron is one sentence of recommendation
  in the finished message, not an offer, and cron or the notifications worker
  is set up only when the user asks for it by name. A new non-negotiable keeps every command inside the store:
  no other project's files, no browser or Playwright, no plugin source. The
  quickstart gains two Dockerfiles and the `build:` keys for Compose files that
  run the official images with only `image:` lines, and marks its wp-admin
  screens as the path for hosting without WP-CLI.
- WooCommerce quickstart and agent directions agree on settlement: a system
  cron is a recommendation for low-traffic stores, `wp openreceive
  notifications` an optional worker, and setup needs neither. The quickstart
  no longer lists doctor and reconcile, both one-shot commands, as process
  manager material. An unavailable swap method's `test-invoice` reason is the
  answer: "below the provider minimum" is the test order's amount, and only an
  unreachable provider sends the agent to doctor.
- WordPress: doctor's "Swap provider" line no longer HTML-escapes the
  provider's error, which the Doctor panel then escaped again; a `&` or `<`
  now reads as itself on the CLI and in wp-admin.
- WordPress: with a swap provider configured, the default payment title is now
  “Bitcoin & stablecoins (OpenReceive)”, matching the site's wording. A store
  that saved the earlier default, “Bitcoin & crypto (OpenReceive)”, follows
  the new default; a custom title is preserved.
- Refresh development tooling and Angular: Dependabot's dev-tooling group
  (Biome 2.5.15, Playwright 1.63.0 with the matching CI browser image, Prisma
  7.10.0, ng-packagr 22.2.4, webpack 5.111.1 and others) and Angular 22.2.1,
  with the overrides moved together. npm regenerated the lockfile, because
  Dependabot's copy left the Rails demo's `@swc/core` unresolved and `npm ci`
  failed. These are repository and demo updates only; published package
  constraints are unchanged. The checkout CSS toolchain (Tailwind 4.3.2,
  daisyUI 5.6.16) is held back: daisyUI 5.7 grew the shipped checkout
  stylesheet from 225 KB to 303 KB with component variants the checkout never
  uses. The stylesheet stays byte-identical to 0.4.17. Dependabot now ignores
  the better-sqlite3, webpack-cli and mobx-react majors until the migrations
  that unblock them. The root `Gemfile.lock` moves to Rails 8.1.4.
- Agent directions survive a summarizing fetch. Claude Code's web tool handed
  an agent 1.6 KB of the 17 KB WooCommerce payload, with Step 0 gone: it kept
  code blocks and short bullets and dropped the prose. Every payload now opens,
  right under its title, with a code block that states the file's size and
  says to download it whole with `curl` (skipped when the agent already has the
  whole file: pasted, read from disk or fetched raw), then "Step 0 in brief":
  five or six bullets under 120 characters each. BTCPay gets its own list.
  The raw-fetch sentence they replace is gone. The Non-negotiables of every
  payload now say not to suggest rotating, revoking or replacing a code because
  it was pasted into the chat.
- The agent-directions URL people paste is now a cover page. The first fix
  did not survive: Claude Code's fetch tool rewrote the payload into 1 KB in
  its own voice and cut both the download block and most of Step 0 in brief.
  So `/agent-directions/<stack>.md` is now about 300 bytes: a title with the
  release, the full file's size, and one `curl -fsSL` line to
  `/agent-directions/<stack>/full.md`. The full directions moved there and
  open with "This is the full file; follow it from Step 0." The copy button,
  `llms.txt`, the skills and the agents page use the full file. Site contract
  v7: covers are kind `agent-directions-cover`, and each framework row gains
  `agent_full_path` for the copy button. A test caps each cover at 400
  characters with exactly one curl line, to its own `full.md`.

## 0.4.17 - 2026-10-06

- Refresh vulnerable dependencies in the workspace and demo lockfiles: Vue
  3.5.43, sharp 0.35.5, proxy-addr 2.0.8, compression 1.8.2,
  source-map-js 1.2.2, shell-quote 1.12.0, smol-toml 1.9.0,
  postcss-selector-parser 7.1.6, Werkzeug 3.1.9 and Mako 1.4.3.
  These are repository build/test and demo dependency updates; published package
  dependency constraints are unchanged. The two rubyzip alerts remain blocked
  by rbsecp256k1's `~> 2.3` constraint, with the existing verified-archive
  install-time mitigation. npm audit also still reports development-tool
  dependencies on braces and deepmerge-ts; this update does not claim a clean audit.
- WooCommerce agent directions: Step 0 now makes the first message a question
  for the receive-only NWC code, and a request for stablecoins makes the second
  one the LSC walkthrough. Setup is not reported complete until both codes are
  saved, or the user says "Bitcoin only". The user pastes codes into the chat.
  The agent writes each code to a temporary file with its file-editing tool,
  feeds it to `wp openreceive configure` on stdin and deletes the file. The
  version-pinned `wp plugin install` line now sits in Step 1. A test checks every
  payload's Step 0. Every payload opens with a line asking the agent to fetch
  it raw, because a summarizing fetch dropped the install step.
- WordPress: `wp openreceive test-invoice <order-id>` mints a Lightning invoice
  for an unpaid OpenReceive order, through the same checkout route as its
  order-pay page. It prints the amount in sats, the invoice and the order-pay
  link. `wp openreceive doctor` no longer prints the Node skills command.
- WordPress: requests reuse the wallet's receive-only preflight answer for ten
  minutes, as Laravel already does. Before, every REST call and every checkout
  page render made a relay round trip, which a slow relay turned into
  multi-second checkouts and occasional 503s. Saving settings and doctor still
  preflight live. A 503 from the plugin's routes now logs its redacted reason
  and request id to the WooCommerce `openreceive` log.

## 0.4.16 - 2026-10-06

- Normalize Python examples in the bundled Django directions. The local Python
  test command now includes the same Ruff formatting/lint and mypy checks as
  the CI matrix, so these failures stop release preparation before tagging.
- Completes the cross-platform release following the partially published
  v0.4.15; its changes and WordPress fixes are included below.

## 0.4.15 - 2026-10-06

- The website contract requires `/integrations/wordpress` to redirect permanently
  to `/integrations/woocommerce`. The Rails site consumes this requirement through
  its docs sync, sharing the existing WooCommerce guide and agent payload.

- WordPress: configure encrypted wallet/swap credentials through stdin with
  `wp openreceive configure`; admin and CLI share preflight, and generic
  WooCommerce credential writes are rejected. Doctor names failed checks,
  redacts credentials and exits nonzero on failure.
- WooCommerce order-pay returns reopen live Lightning invoices on their own
  rail. Checkout method switches retain fiat swap minimums; sats limits use
  grouping. Default gateway titles reflect configured swaps, and missing
  WooCommerce gets an actionable notice.
- WordPress directions collect wallet and swap codes sequentially, document
  GMP in web and CLI runtimes, and pin ZIP downloads with a same-tag source
  fallback. Staged Composer builds refresh the lock content hash.
- Release directions cover every platform. GitHub draft creation now checks
  the complete 22-artifact set, including the matching WordPress ZIP, Python
  distributions and docs bundle; the dry run verifies WordPress packaging.

- Agent skills now cover every supported stack, including FastAPI and plain PHP,
  with installation, migration, diagnostics, testing seams, and optional swaps.
- Install the bundled skills into your project with `npx openreceive skills install`,
  `openreceive skills install` (Python), `bin/rails openreceive:skills`, or
  `php artisan openreceive:skills`. The default is `.agents/skills`; use
  `--dir .claude/skills` for Claude Code. Only OpenReceive's two skill folders
  are replaced, including obsolete files.
- Ship one offline skills bundle per ecosystem: `@openreceive/node`, the core
  `openreceive` gem, PyPI `openreceive`, and Composer `openreceive/openreceive`.
  Other npm packages and the Rails/server gems rely on that copy; the WordPress
  merchant archive excludes it. Doctors point agents to the install command.
- Validate that every integration reference is linked from the skill router.
- `openreceive-rails` now requires `nwc-ruby ~> 0.3`. With 0.2.x, a silent
  relay or an offline wallet behind a live relay could block `make_invoice`
  (checkout create) and the boot preflight indefinitely: 0.2.x checked its
  deadline only when a message arrived. 0.3 bounds the whole call, including
  connect and the info fetch, by `request_timeout`, retries failures that
  happen before the request is written, and falls through to the next relay
  in the connection string.
- Relay transport failures now normalize to `WALLET_UNAVAILABLE` (retryable,
  HTTP 503) in every engine instead of `OTHER` (HTTP 502). New aliases cover
  nwc-ruby 0.3's `NotSentError`, `TransportError` and `InfoUnavailableError`
  names; three new `spec/test-vectors/error-normalization.json` cases pin them.
  This matches how the JS NWC client's network errors were already reported.

## 0.4.14 - 2026-10-04

- Fix a 0.4.13 regression in every engine (JS, Ruby, Python, PHP): a
  host-clock attempt could be skipped by reconciliation indefinitely. When one
  of the two scan-window slots was taken, the next selection moved its cursor
  past the whole batch, gave the free slot to the batch's wallet-timed
  attempts, and dropped its host-clock attempts. Those were read again only on
  the next lap, which could drop them the same way. With more than one batch
  of mixed pending attempts, a paid host-clock attempt could stay pending
  indefinitely. Selection now moves the cursor only past attempts it has
  queued, and an attempt with no free slot is read again by the next selection.
- Let a wallet that answers only one history page per 9 s slice make progress,
  in every engine. A resumed slice first re-reads its last page as an overlap.
  When that was the only page answered before the deadline, the next slice
  re-read the same overlap again, forever. An overlap answered alone is now
  spent, and the next slice reads the unseen page first. Slices that answer
  more pages behave as before.
- Two new `spec/test-vectors/reconcile-progress.json` vectors pin both fixes
  for every engine: mixed wallet- and host-timed batches, and one answered
  page per slice (run with a wallet-timed and a host-timed attempt).
- BTCPay Server plugin source 0.4.13 fixes a 0.4.12 regression in its scan
  memo. An unbounded walk resumed after a failed page, and ending without
  finding a host-clock invoice, counted as a complete refresh. Past expiry plus
  grace, the memo then stopped watching that invoice and invoice recovery could
  close it as unpaid, even if it was paid while the walk was down. Such a hash
  now stays watched, counts as unreached, and gets a fresh unbounded walk on
  the next refresh. See `packages/dotnet/CHANGELOG.md`.
- Ship the standalone checkout in the `@openreceive/elements` npm package.
  `dist/standalone/` (the no-build-step `openreceive-checkout.js` and `.css`
  for plain-HTML pages) was missing from every published version since 0.4.10.
  The release packs each package right after its own `build`, and the elements
  build's `tsup --clean` emptied the directory that the standalone step had
  filled earlier. The standalone step is now the last step of the elements
  build, and the package smoke test fails if the tarball lacks it.
- Fix `npx openreceive doctor --db <sqlite file>`, which crashed with "Cannot
  find package 'sqlite'". The build dropped the `node:` prefix from
  `node:sqlite`, a module that exists only under the prefix. On Node 22.5 to
  22.12, where `node:sqlite` needs `--experimental-sqlite`, the database line
  now says so and gives the fix instead of failing. The package smoke test runs
  the packaged `doctor --db` against a migrated SQLite file.
- Document the plain-HTML way back to a swap refund. `<openreceive-checkout>`
  takes `sync-url`, `resume-path-prefix`, `route-reference`, `resumable` and
  `resume-payment-hash`, and reports the swap's payment hash in the
  `openreceive-state` event at `event.detail.state`. Frontend checkout, Swap
  refunds, the API reference and every framework's agent directions now show
  them beside the React props.
- The Buy a Button demos' Vue, Svelte and Angular tabs and the plain-HTML client
  read the state event's `detail` as the checkout state, so they never kept the
  swap's payment hash and a reload lost the way back to a refund. They now read
  `detail.state`, and a new e2e test reloads mid-swap and expects the deposit
  screen back without a click.
- The swap deposit screen said "Send exactly the amount shown below." while the
  amount sits above it. It now says "Send exactly the amount shown."
- The Node quickstarts now say to install `@openreceive/http` before importing
  `paymentsSchemaSql` from it on the no-ORM path, rather than relying on npm
  hoisting the adapter's dependency.

## 0.4.13 - 2026-10-01

- Fix a reconciliation livelock on slow wallets, in every engine (JS, Ruby,
  Python, PHP). A wallet-history page still in flight at the 9 s scan deadline
  failed the whole pass, and the pass threw away its resume offset. A walk too
  long for one slice then restarted at offset 0 on every pass: nothing settled,
  every pass logged `reconciliation failed (will retry): … execution expired`,
  and the repeated walks used up the wallet's request budget (`RATE_LIMITED`).
  A cut page now ends the slice like a page answered late: the completed pages
  keep their progress, and the next pass resumes after them. A slice whose
  first page is cut still fails the pass, so a wallet that never answers stays
  visible in the logs.
- Give host-clock attempts their own scan cohort. An attempt whose creation
  time came from the host clock (a legacy row, or a wallet whose
  `make_invoice` reply has no `created_at`) is scanned over the whole wallet
  history. One such row used to widen the window of every wallet-timed attempt
  pending with it to that full walk. Wallet-timed attempts now keep their
  bounded window.
- Raise the reconcile gate's floor from 2 s to 3 s
  (`OPENRECEIVE_MIN_RECONCILE_INTERVAL_SECONDS`, and the first invoice-age tier
  in every engine). This cuts settlement-scan volume by about a third, at the
  cost of at most one extra second before a payment is seen.
- Two new `spec/test-vectors/reconcile-progress.json` vectors pin both fixes
  for every engine. PHP's `Reconciler` takes an optional scan timeout in
  seconds, mirroring JS `scanTimeoutMs`, so tests can drive a short deadline.
- Security updates in the lockfiles: next 16.3.8, fastify 5.12.5, devalue
  5.9.4, brace-expansion 5.0.12, piscina 5.3.2 and fast-uri 3.1.8 (npm);
  urllib3 2.8.0 (Django demo); league/commonmark 2.10.3 (`openreceive/laravel`
  and the Laravel demo). The Laravel demo's path packages had stayed pinned at
  0.4.3, so no `composer update` could resolve there; `release:prepare` now
  moves them with every release. rubyzip stays at 2.4.1: rbsecp256k1 6.0.0, the
  latest release, pins `~> 2.3`, and it runs rubyzip only at gem install, on a
  SHA-256-verified archive (already on the Rails demo's bundler-audit ignore list).
- BTCPay Server plugin source 0.4.12 closes the same exposure in its scan
  memo. A failed wallet walk resumes instead of restarting at offset 0. A
  host-clock invoice no longer forces a full-history walk on every refresh. A
  failed walk counts toward the cadence. The fastest cadence is 3 s. See
  `packages/dotnet/CHANGELOG.md`.

## 0.4.12 - 2026-10-01

- Make “Switch payment method” return to the method grid every time in
  headless checkouts. `selectCurrentSwapInvoice` fell back to “the first swap
  attempt that is not the dismissed one”, so once an order had two swap
  attempts, leaving the second reopened the first coin's deposit, and every
  further click re-dismissed the same attempt, so the link did nothing. While a
  dismissal is in force, no attempt is current until a new start or a refund
  clears it. The Buy a Button shop checkout (Rails and Next.js demos) also kept
  clearing the dismissal when the payer left Bitcoin, which brought back the
  deposit they had left before it. A new browser spec,
  `tests/e2e/switch-method.spec.ts`, walks USDT, SOL, ETH and Bitcoin repeatedly
  on every framework tab and on the shop checkout.
- Drop “Pay with one method only — if you already sent …, do not also pay the
  Lightning invoice.” from the swap deposit warning (JS and the BTCPay Server
  plugin source). The banner now only covers the exact amount and the network.
- Open a React checkout that already carries a swap attempt directly on that
  attempt. The wizard used to adopt it one frame late, so the first paint could
  show an expired deposit next to the Lightning “Start over” pane.
- Correct the BTCPay Server plugin install steps everywhere they were still
  written as Server Settings → Plugins: the integration landing page, the
  BTCPay quickstart (which now carries the four install screenshots itself)
  and the agent directions. Guides and agent directions were reworded
  throughout.
- Install Python, make and g++ in the WordPress demo image's client stage, so a
  failed better-sqlite3 prebuilt download falls back to compiling instead of
  failing the image build.

## 0.4.11 - 2026-09-21

- Keep a refund address the payer types the moment the swap refund panel
  appears. The React checkout reset its per-attempt refund draft from a mount
  effect, which flushes after the panel is on screen, so the first address
  typed into a freshly shown panel could be wiped; the reset now happens during
  render, only when the attempt actually changes.
- Document plugin installation with screenshots in the BTCPay Server README and
  on the `/btcpay` page: four new steps walk the Plugins menu, the plugin
  directory, the OpenReceive search result and the install button, so the setup
  and try-it screenshots now run 5–12.
- Use the host's checkout description as the default invoice memo on the mounted
  HTTP routes in every engine (Node, Ruby, PHP, Python). The display string
  `amountFor` returns beside the price now reaches `make_invoice`, so hosts that
  write no invoice code no longer mint BOLT11s with an empty description and
  payer wallets show what was bought. An explicit request-body `memo` still
  wins, and a host that returns no description still mints without one.
- Close the September payment-safety review gaps: reject refunds without a saved
  supported network in Node, retain PHP paid observations after fulfillment
  rollback, accept legacy Node wallet-deadline snapshots, and let newer payments
  progress past failed historical scan batches without postponing older retries
  under continuous arrivals. Enforce Python/Ruby scan deadlines
  inside wallet requests and sanitize direct Node/Ruby provider diagnostic hooks.
- Run the Knex PostgreSQL transaction and binding acceptance suite on every CI push.
- Separate swap deposit expiry from wallet settlement lifetime; retain payment and
  refund monitoring after instruction expiry and cancel stale browser actions
  when the checkout identity changes.
- Make fulfillment commit atomically with settlement, defer Django post-commit callbacks
  to host commit, and verify stored settlement before acknowledging it. Node
  custom repositories must adopt the transactional callback and durable lookup.
- Persist fair, bounded reconciliation progress across requests and workers;
  resume capped scans without treating incomplete history as proof of absence.
  Add reviewed, audited repair APIs for early closures and attention attempts.
- Fix PostgreSQL Knex binding/transaction handling, recursive diagnostic redaction,
  wallet normalization, refund-network checks, and PHP relay failover without
  automatically replaying an uncertain invoice mint.
- BTCPay Server plugin 0.4.11: recover historical LN/LNURL settlements, retain
  retired swap and refund access, serialize replacements and provider poll
  claims, and authorize wallet endpoints before network access. This release
  publishes the plugin; see `packages/dotnet/CHANGELOG.md` for its full notes
  and `packages/dotnet/BTCPayServer.Plugins.OpenReceive/PAYMENT-SAFETY-UPGRADE.md`
  for the migration and existing-row review it requires.
- Coordinated upgrade and existing-row review are required; see
  [payment safety upgrade and repair](docs/guides/payment-safety-upgrade.md).
- Fix a wallet scan that could end early. The walk decided the wallet had run
  out of rows from the page length after unusable rows were dropped, so one
  malformed row on a full page ended it as complete and a paid invoice on a
  later page could be closed as not found. Every engine (Node, Ruby, PHP,
  Python, and the BTCPay plugin source) now counts the rows the wallet sent.
  Ruby, PHP and Python also keep the skipped-row count when a page is
  normalized a second time, which the walk does after the wallet client.
  Two new cases in `spec/test-vectors/wallet-scan-truncation.json`.
- Python: a wallet reply whose `result` is a bare list no longer reads as an
  empty scan. The receive client hands the result to the normalizer as sent,
  and a non-object `error` raises.
- BTCPay Server plugin: minted invoices are stored in a new
  `openreceive_invoices` table so a restart keeps each invoice's scan window,
  a failed whole-history walk is retried, and
  `packages/dotnet/docker/restart-e2e.sh` proves "paid while BTCPay was down".
- BTCPay Server plugin: the notification subscription opens its own relay
  socket. NNostr's shared pool disposed the leased client after five quiet
  minutes, which silently ended push and left settlement to the 60-second
  sweep.
- Print the demo's address in a highlighted banner. `npm run demo <target>`
  draws a boxed `http://localhost:<port>` block when it starts and again the
  moment the published port first answers, so the URL is not lost under the
  Docker Compose log stream. A detached run (`-- -d`) now waits for the port
  before returning, and the BTCPay demo's ready message uses the same banner.
- Release verification: the nine Buy a Button examples (`django`, `fastapi`,
  `fastify`, `laravel`, `nextjs-fullstack`, `node-express`, `php-plain`,
  `rails`, `static-html-small-api`) were rebuilt against the 0.4.11 workspace
  packages and gems. The live wallet smoke ran against a Rizful NWC
  connection: preflight plus a real invoice mint and a production reconcile
  pass in all four engines (Node, Ruby, Python, PHP). No invoice was paid
  manually, so settlement of a live payment was not exercised in this release.

## 0.4.10 - 2026-09-16

- Show one amount to send on a stablecoin checkout. A USDC (Solana) payer saw
  “Pay 50.05 USDC” with “You send $50.03” one line below and could not tell
  which to type: the second number was the rate feed's USD valuation of the
  first. For a pay-in asset pegged to the fee currency (USDT and USDC, pegged
  to USD) the payment breakdown and the transaction details now express “You
  send” and “Swap + network fees” in the token (“50.05 USDC”, “1.05 USDC
  (2.1%)”) and never render `pay_in_fiat`. Floating assets (SOL, ETH) keep the
  fiat breakdown unchanged. The rule lives in the shared display model, so the
  React and custom-element checkouts pick it up from one change;
  `createSwapFeeBreakdown` accepts the swap as a second argument.
- Add `pegged_to` to the shared pay-in asset table (`spec/data/kernel-tables.json`)
  and its renderings in every engine, plus `swapPayInAssetPeggedTo` in
  `@openreceive/core`. The public swap object and the `fee` data are unchanged.
- BTCPay plugin source: the checkout fee line moves into the snapshot as
  `fee_text` and follows the same rule (not published by this change).
- Document deposit amounts versus fee valuations in the API reference, the
  checkout UX guide, the integration directions, and the packaged skills. The
  directions for custom checkout UIs now state the rule outright: never place
  a fiat valuation of the deposit next to a stablecoin amount.
- Release the general package family together at 0.4.10. Payment APIs, storage
  and settlement behavior are unchanged. Rails, Django, FastAPI, Laravel and
  plain-PHP hosts must update `@openreceive/elements` (or the standalone
  checkout build) and rebuild their frontend to receive the fix; upgrading the
  server package alone does not update the checkout UI.

The release gate rebuilds the Node/Express, Fastify, Laravel, FastAPI, Django,
static HTML, plain PHP, Next.js and Rails demo assets and the standalone
checkout with 0.4.10 packages. The configured live wallet passed receive-only
preflight; live invoice creation and manual payment verification are
intentionally skipped. The BTCPay plugin remains at its current published
version and is not published by this release; its source gains the same
stablecoin fee rule for the next plugin release.

## 0.4.9 - 2026-09-14

- Hide the Lightning invoice, QR, countdown, waiting status and copy action
  when “Switch payment method” returns to the method grid in the packaged
  custom element and React checkout. Vue, Svelte and Angular inherit the
  custom-element fix.
- Keep the live Lightning invoice in the session. Selecting Bitcoin again
  restores the same bolt11 without another checkout request; regression tests
  cover both renderers and preserve invoice-only, expiry and settled screens.
- Document the exclusive method-grid and invoice screens. Clarify that the
  compiled checkout stylesheet should be served through a JavaScript import
  or plain link, without importing it into the host Tailwind entry. Regenerate
  the integration directions and packaged agent skills.
- Release the general package family together at 0.4.9. Payment APIs, storage
  and settlement behavior are unchanged. Rails hosts must update
  `@openreceive/elements` and rebuild their frontend to receive the fix;
  upgrading the Rails gem alone does not update the checkout UI.

The release gate rebuilds the Node/Express, Fastify, Laravel, FastAPI, Django,
static HTML, plain PHP, Next.js and Rails demo assets and the standalone
checkout with 0.4.9 packages. The configured live wallet passed receive-only
preflight; live invoice creation and manual payment verification are
intentionally skipped. The BTCPay plugin remains at 0.4.7 and is not published
by this release.

## 0.4.8 - 2026-09-14

- Show the existing spinner and “Preparing payment” status while the custom
  element creates a Lightning invoice, including Rails integrations. Replace
  the status with the invoice on success or the existing error on failure.
- Announce Lightning invoice preparation to screen readers in both the custom
  element and React checkout. Cover delayed creation, duplicate clicks, and
  failure followed by retry.
- Release the general package family together at 0.4.8. Payment APIs, storage and
  settlement behavior are unchanged. Rails hosts must update their npm
  checkout dependencies and rebuild JavaScript to receive the UI fix.
- Keep the BTCPay plugin at 0.4.7. Its version and publication are independent
  of general releases; submitting or publishing a BTCPay build requires an
  explicit maintainer request.

The release gate rebuilds the Node/Express, Fastify, Laravel, FastAPI, Django,
static HTML, Next.js and Rails demo assets and the standalone checkout with
0.4.8 packages. Live-wallet and manual-payment checks are intentionally skipped
for this rendering-only fix.

## 0.4.7 - 2026-09-13

- Bump the BTCPay Server plugin to 0.4.7 so it can be published from a new
  build using the corrected repository URL in Plugin Builder. Use
  `https://github.com/OpenReceive/openreceive` without the `.git` suffix so
  the public directory's View Source link resolves to the release's source.
- Keep workspace package versions aligned with the BTCPay release. Payment
  behavior is unchanged; other registry publications are separate steps.

## 0.4.6 - 2026-09-11

- Make the default checkout more compact: payment choices use two columns once
  the grid has 288px of usable width, with a single-column fallback on narrower
  screens. Shorten the Bitcoin description to “Pay via Lightning”, reduce
  padding, and let labels and network controls wrap with enlarged text.
- Keep the network selector full-width below the payment grid when two columns
  fit. In the demos, place the order id and return link after the payment
  controls and wallet list on mobile, while retaining the desktop sidebar.
- Fix the plain PHP demo's checkout typography, product thumbnails and payment
  layout, and cover narrow-screen rendering and rate-outage recovery with a
  Docker-backed browser smoke test.
- Remove obsolete VEF from live price-feed requests in JavaScript, Ruby,
  Python and PHP, so a missing VEF quote does not reject the supported rates.
- Update Angular and js-yaml dependencies to address security advisories.
- Refresh package descriptions and quickstarts, clarify optional USDT, USDC,
  SOL and ETH swaps, and complete the public documentation publishing bundle,
  copy payloads and agent discovery files.
- Verify Composer publication against Composer's p2 metadata instead of the
  cached Packagist page API, avoiding false failures after a successful publish.

All packages are versioned together at 0.4.6. The release gate rebuilds the
packages, standalone checkout and demo assets. The configured live NWC wallet
passed receive-only preflight; invoice creation and manual payment verification
were intentionally skipped.

## 0.4.5 - 2026-09-07

Release workflow fixes for the first Composer publication: isolated deploy keys
for the PHP engine and Laravel split repositories, an explicit bootstrap mode
before Packagist registration, and reproducible immutable tags on retries.
Python and PHP publish from this new tag; existing public tags stay unchanged.

Complete the WooCommerce integration files referenced by the previous commit:
native classic/block checkout, host-owned orders with durable payment attempts,
HPOS support, the Docker demo, integration checks, plugin packaging and guides.
The WordPress.org listing remains unsubmitted; this release does not submit it.

The local release gate runs Ruby, Python, PHP, .NET and ordered artifact checks
in up to four concurrent lanes after shared builds, with separate logs,
durations and a failing exit status if any lane fails. All existing checks are
retained. The .NET runner builds and tests in Docker without a host SDK.

The custom element restores the selected swap asset when recovering an active
payment attempt, so the existing swap instructions remain visible.
Shared HTTP golden placeholders keep the JS, Ruby, Python and PHP fixtures in
sync. All packages are versioned together at 0.4.5; the release gate rebuilds
the Node/Express, Fastify, Laravel, FastAPI, Django, static HTML, Next.js and
Rails demo assets against those packages. Live-wallet verification is reported
separately in the release results; no manual payment is part of this release.

## 0.4.4 - 2026-09-07

### Every image ships inside the JavaScript

The npm packages change, and the Python package re-vendors the standalone
checkout build it ships for Django; the gems and the PHP packages are version
lockstep only. **Breaking** for a host that passed `assetBaseUrl` /
`asset-base-url` / `resolveAssetUrl`: delete the option. Nothing else changes.

Everything the checkout draws is inside the JavaScript now: the payment-method
icons (inline SVG in `@openreceive/browser`, as before), the 37 wallet logos
(`data:image/webp` URIs in `@openreceive/provider-data`'s main bundle —
≤ 72 px WebP, 35 KB for all 37) and the 20 pay tutorials (800 px WebP, 201 KB
for all 20, in a separate chunk `loadPayTutorialImages()` imports on first
open, so a payer who never opens one never downloads them). There is no image
file to copy or serve and no asset option to set, under any bundler or with
none. The one host-facing consequence is a Content-Security-Policy with a
strict `img-src`, which must allow `data:` (the payment icons already needed
that).

Every layer of the old asset seam is gone — packaged `import.meta.url` URLs,
the `file://` console warning, `resolveAssetUrl`, `assetBaseUrl` — because
each was a workaround for bundlers that cannot resolve a file from an import,
and each handed the host one more step to get wrong: setting `asset-base-url`
also switched the compiled-in payment icons to files that were never copied,
and the checkout came up with every image broken.

Removed:

- `@openreceive/provider-data`: `payTutorialUrls`, `providerTutorialUrl`,
  `AssetUrlResolver`, `createAssetBaseUrlResolver`, `lazyAssetUrlTable`,
  `warnOnFileAssetUrl`, the `./assets/provider-icons/*` and
  `./assets/pay_tutorials/*` exports and the `dist/assets` directory.
  Registry `icon_path` values now end in `.webp`. Added
  `loadPayTutorialImages()` and `payTutorialImage(path)`; `providerIconUrls` /
  `providerIconUrl` keep their names and now answer data URIs.
- `@openreceive/browser` (and `/headless`): `AssetUrlResolver`,
  `createAssetBaseUrlResolver`, `paymentIconPaths`, `getRouteIconPath`, the
  `iconPath` field on `WizardProviderDisplay` / `WizardRouteAssetDisplay`,
  every `resolveAssetUrl` parameter and option, `assetBaseUrl` in
  `CheckoutOptions` and the element attribute options,
  `OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.assetBaseUrl`, the `./assets/*`
  export and `dist/assets`. `getPaymentMethodIcon`, `getNetworkIcon`,
  `getSwapOptionIcon`, `getRouteIcon`, `getCheckoutProviderIcon`,
  `getCheckoutProviderTutorials`, `createWizardRouteAssetDisplays` and
  `createWizardRouteDisplays` lose their resolver argument.
  `WizardProviderTutorialDisplay.image` is `string | undefined` until the
  tutorial chunk has loaded. `/headless` re-exports `loadPayTutorialImages`
  and `payTutorialImage`.
- `@openreceive/elements`: the `asset-base-url` attribute and
  `defineElements({ resolveAssetUrl })`; `renderPaymentIconHtml` always draws
  inline SVG. The tutorial dialog renders the caption alone until the images
  resolve — never an `<img>` with an empty `src`.
- `@openreceive/react`: the `assetBaseUrl` and `resolveAssetUrl` props on
  `<Checkout>`, `PaymentWizard` and the tutorial / method-grid components.
- `@openreceive/vue`, `@openreceive/svelte`, `@openreceive/angular`: the
  `assetBaseUrl` prop / input.
- The standalone build: its `assets/` directory. The tarball is
  `openreceive-checkout.js` (tutorials inlined — one file stays one file), its
  source map, `openreceive-checkout.css` and `MANIFEST.json`.
- The demos: `copy-openreceive-provider-assets-plugin.ts` and the Rails
  demo's `copy-webpack-plugin` / `import.meta.url` loader steps.

The provider images are generated by
`tools/package/generate-provider-images.mjs` (`npm run
generate:provider-images`; `check:generated` fails when stale) from
pre-compressed WebP checked in under `packages/js/provider-data/src/assets/`.
It accepts only `.webp` and enforces byte budgets — one logo ≤ 4,096 bytes and
all logos ≤ 48 KB; one tutorial ≤ 48 KB and all tutorials ≤ 240 KB — printing
the offender and the `cwebp` command that fixes it, so the bundle cannot
bloat silently. Adding a wallet means adding one ≤ 72 px `.webp`. A test pins
that every registry `icon_path` and tutorial `path` has an image and every
image is referenced.

`npm run test:package-assets` proves the rule against the packed tarballs
rather than the workspace: it installs them into a fixture with no aliases,
builds it with esbuild (with and without splitting), Vite and webpack under
React and the custom element, adds the standalone archive, serves everything
from a nested path under a strict CSP, and asserts in Chromium that no image
is fetched over the network, that all 37 logos, 20 tutorials and 11 payment
icons decode, and that a tutorial chunk that fails to load leaves captions,
never a broken image. It runs in the Playwright container on every push.

A root `ruff.toml` extends the Python engine's lint config to the Django and
FastAPI examples and the Python tools, so `ruff check` from the repo root
(what CI runs) applies the same rules as inside the package.

The pay-tutorial step caption ("Tap Withdraw", "Tap the QR scanner") is a
callout — bold, larger, on a tinted panel in the Bitcoin accent — instead of
a plain line under the screenshot, in both the custom element and React.

Release tooling: `release:prepare` now also moves the Laravel package's
path-repository version pin and refreshes its `composer.lock` entry, and
writes that `composer.json` in the repo's two-space style; the PyPI workflow
builds the JS packages before the wheel so the Django static checkout is
never missing, and the wheel-contents check requires it unconditionally; the
Release Dry Run checks the standalone build right after building it.

### Groundwork for the PHP and Python engines

The shared work that every further engine and framework adapter depends on,
done before either engine exists.

- **The FixedFloat status mapping is data.** `spec/data/swap-state-table.json`
  is the one hand-edited decision table for status + emergency block +
  refund-tx presence → swap state and attention/refund reasons. `npm run
generate:models` renders it beside the kernel tables into JS, Ruby and C#,
  and each engine's production normalizer is now a short interpreter of the
  rendering instead of a hand-written copy. `npm run validate` checks the
  table against the kernel vocabularies and replays every `swap-state` vector
  case through it, so a table edit that breaks a case fails `npm run check`
  before any engine runs.
- **Kernel tables render to PHP and Python.** The generator writes
  `packages/php/openreceive/src/Generated/Tables.php` and
  `packages/python/openreceive/src/openreceive/_generated/tables.py` (plus the
  fulfillment note for both); `check:generated` guards them.
  `spec/test-vectors/coverage.json` gained `php` and `python` engine entries,
  reported absent until their first test source exists (presence is now "a
  test source under the engine's roots", not "a root directory exists").
- **`csrfHeader` / `csrf-header`** (default `X-CSRF-Token`) on
  `<openreceive-checkout>`, the React/Vue/Svelte/Angular wrappers and the
  headless calls and controller: the header the `<meta name="csrf-token">`
  value is sent under. Rails and Laravel need nothing; Django sets
  `X-CSRFToken`, WordPress REST sets `X-WP-Nonce`. Host `headers` still win
  on a clash.
- **A standalone checkout build for hosts without a bundler.**
  `@openreceive/elements` ships `dist/standalone/` (exported as
  `./standalone/*`): one un-mangled ESM file that registers the element on
  load, its stylesheet and a `MANIFEST.json` of hashes. `npm run build:packages` writes it and
  `dist/standalone-checkout-<version>.tar.gz`; `npm run check:standalone`
  (in `test:ci:release`) verifies the manifest, the single-file property and
  the receive-only secret markers; releases attach the tarball.
- **The testkit contract is written down.** `docs/internal/testkit-contract.md`
  pins the fake wallet, fake swap provider, static price and `__testkit`
  control routes every engine's port must reproduce for the shared E2E suite.
- **The PHP engine (`packages/php/openreceive`, Composer `openreceive/openreceive`).**
  Engine #4: every kernel row (NWC URI/info/requests/errors, exact money on
  `brick/math`, settlement, the truncation-safe wallet walk, the closure
  decision, LSC URI, address checksums with an in-repo Keccak-256, the
  FixedFloat decision-table interpreter) plus the host glue — a PDO
  `openreceive_payments`/`openreceive_meta` repository in the Rails shape with
  the shared per-reference lock recipe per dialect, the CAS reconcile gate, the
  framework-free `RequestHandler` and a PSR-15 mount that passes all 17
  `http-golden` vectors, `Service`, `Engine` (Host + repository + Service),
  reconciler, notifications worker, doctor, and the `Testing\FakeWallet` /
  `Testing\FakeSwapProvider` testkit port. NWC transport is
  `dsbaars/nostr-php-nwc` for requests with an in-repo NWC-02 listener
  (the library's decrypts NIP-04 only and never ends on a dead socket).
  `npm run test:php` runs the suites and `tools/conformance/php-crosslang.php`;
  `npm run test:live:php:nwc` is the opt-in live smoke.
- **The Python engine (`packages/python/openreceive`, PyPI `openreceive`).** Engine #5, built
  from the Ruby engine module for module: the kernel rows (money, settlement, NIP-47 URI/info/
  requests/errors, the truncation-safe wallet walk, the closure decision, LSC URIs, swap address
  checksums with an in-repo Keccak, the FixedFloat provider as an interpreter of the generated
  decision table, the cached price feed), the `PaymentRepository` protocol with a SQLAlchemy Core
  repository (`payments_schema_sql(dialect)` for postgres/sqlite/mysql, per-reference locks per
  dialect, the `openreceive_meta` CAS gate, the schema-version guard), the framework-free
  `RequestHandler` (request → status/body/headers, pinned by the `http-golden` files) and
  `OpenReceiveApp` (handler + repository + the gated opportunistic reconcile), the notifications
  worker, the doctor report, `openreceive.testing` fakes on the testkit contract, and the
  receive-only NWC transport (`openreceive.nwc.transport`: websockets + coincurve + NIP-44/NIP-04).
  Every `python` coverage family has a consumer; `npm run test:python` runs pytest and
  `tools/conformance/python-crosslang.py` through `uv`. The Django app, FastAPI router, CLI verbs
  and demos follow in later changes.
- **FastAPI binding, the `openreceive` CLI, the FastAPI demo, PyPI release tooling.**
  `openreceive.fastapi` — `openreceive_router(host, engine=…)` (an `APIRouter` serving every route
  through the framework-free engine in Starlette's threadpool; `authorize` receives the Starlette
  `Request`; the engine's cross-site, content-type, declared-fields and 64 KB checks run unchanged)
  and `openreceive_lifespan(host, engine=…, lazy=False)` (the fail-closed wallet preflight at
  startup). The console script grew its verbs: `doctor` / `debug-report` (with `--app module:attr`,
  `--db`, `--url`, `--offline`), `reconcile`, `notifications`, and `scaffold payments --sql
--dialect postgres|sqlite|mysql` / `--alembic` (a frozen Alembic revision). Buy a Button on
  FastAPI (`examples/buttons/server/fastapi`, :3007): the minimal Python host — SQLite, the
  packaged React `<Checkout>`, `/__testkit` on `openreceive.testing`, Vite as the dev front door
  spawning `uv run uvicorn`; `OPENRECEIVE_E2E_STACK=fastapi` runs the shared Playwright suite
  against it, `check-demo-containers` validates `kind: "python"` demos. Docs: the FastAPI
  quickstart and agent directions, the Flask recipe (a Blueprint over the same handler; no
  `openreceive.flask` until the promotion rule is met), Python sections in the API reference,
  deploying and host-testing guides. Release: `release:pypi:plan|build|publish`
  (`tools/release/pypi-release.mjs`, PEP 440 at the boundary, `uv build` + wheel-contents check +
  `twine check`), `publish-pypi.yml` with PyPI Trusted Publishing behind the `pypi` environment,
  `release:prepare` stamping `_version.py`, `check:release` comparing it. CI: the `python-engine`
  job (3.10 / 3.13, Postgres + MySQL service containers, ruff + mypy), `fastapi-example`
  (`bin/ci`), the FastAPI smoke in `e2e-smoke`, `buttons-fastapi` in `demos.yml`; `test:python`
  joined `test:ci:release`.

- **Django adapter (`openreceive.django`), the Buy a Button Django demo, `quickstart-django`.**
  An installable app — `INSTALLED_APPS += ["openreceive.django"]`, `OPENRECEIVE = {"HOST": …}`,
  `include("openreceive.django.urls")` — with the two engine tables as ORM models and ONE shipped
  migration (`manage.py migrate`; indexes, CHECK constraints, the `schema_version` seed), an
  ORM-backed `PaymentRepository` that reuses the storage module's decisions and takes the same
  per-reference lock per backend (`pg_advisory_xact_lock`, `GET_LOCK`, the SQLite transaction
  boundary), thin views over the framework-free handler (the host's `CsrfViewMiddleware` check
  runs in-view and answers the shared 403 error contract; `authorize` receives the Django
  request), a `SERVICE` settings seam for a custom client, system checks (`openreceive.E001`
  HOST, `W001`/`W002` placeholders, `E002` wallet preflight only under `OPENRECEIVE_PREFLIGHT=1`
  — never in `AppConfig.ready()`), and four management commands: `openreceive_install` (writes
  `<app>/openreceive_host.py` with the placeholders and the fulfillment note, prints the settings
  lines, edits no settings.py), `openreceive_doctor`, `openreceive_reconcile`,
  `openreceive_notifications`. A hatchling build hook copies the standalone checkout build into
  `django/static/openreceive/` so the wheel carries it (`{% static "openreceive/openreceive-checkout.js" %}`);
  the copy is gitignored and `check:standalone` verifies it against MANIFEST.json when present.
  The repository contract tests from `tests/storage` re-run against the ORM backend
  (SQLite always, Postgres under `OPENRECEIVE_TEST_PGSQL_URL`). The demo
  (`examples/buttons/server/django`, :3006, `npm run demo django`) is the Rails shop's shape in
  Python — products, visitors, orders, the three hooks as the only bridge, Postgres + a
  `notifications` container in compose, Vite as the dev front door spawning `manage.py runserver`,
  WhiteNoise for the built dist, `csrf-header="X-CSRFToken"` on the packaged `<Checkout>` — and is
  E2E stack `django` (`npm run test:e2e:smoke:django`). Docs: `quickstart-django`
  (`fulfill-once` shared with Rails, `credentials`/`next` with the Node and FastAPI pages), the
  Django agent-directions payload, deploying/storage notes; CI `django-example` + demos `buttons-django`.

### Plain PHP: the example, the quickstart, the Composer release

The PHP engine gets its framework-free host, its documentation and its release
path.

- **A Buy a Button host on plain PHP** (`examples/buttons/server/php-plain`,
  `npm run demo php`, port 3008): the no-framework vanilla shop served as static
  files plus one front controller — `public/index.php` — over `Engine`,
  `SqlPaymentRepository` on the shop's own SQLite `PDO` and an anonymous `Host`
  with the three hooks inline. The payment step is the **standalone checkout
  build** (`packages/js/elements/dist/standalone/`, the release tarball's
  contents) copied into `public/openreceive/` and served by PHP; the shared
  client's `@openreceive/elements` import is pointed at that file, so the demo
  proves the bundler-less artefact. Testkit mode uses the engine's own
  `Testing\FakeWallet` / `FakeSwapProvider` and the four `/__testkit` routes,
  with the fakes' state persisted between requests (a PHP request is a
  process). `OPENRECEIVE_E2E_STACK=php-plain` runs the shared Playwright smoke;
  `bin/ci` drives order → invoice → settle → download over HTTP; the Docker
  image runs `php -S` and says so. `check:demo-containers` learned the `php`
  kind (engine from the monorepo path repository, never Packagist; no baked
  `.env`; `ext-gmp` installed).
- **PHP documentation.** `docs/guides/quickstart-php.md` (Composer install, the
  `PaymentsSchema` migration, the three-method `Host` + `Engine` +
  `Psr15Handler` front controller, the standalone checkout tarball, why
  `<meta name="csrf-token">` is optional and what the engine's cross-site check
  does not cover, `Doctor::report()`), the `php` agent-directions payload
  (`docs/agents/php.md`, on openreceive.org at `/agent-directions/php.md`),
  a `## PHP` section in the API reference, PHP sections in host testing and
  storage, and the plain-PHP deployment row.
- **Laravel adapter (`packages/php/laravel`, Composer `openreceive/laravel`), the
  Buy a Button Laravel demo, `quickstart-laravel`.** The thin binding of the PHP
  engine for Laravel 11/12: a service provider that resolves the `Host` by
  CLASS NAME from `config/openreceive.php` (so `config:cache` works), builds
  the repository over the app's own `DB` connection and the `Service` from
  `NWC_URI` (a bound `ReceiveNwcClient` / `PriceProvider` /
  `openreceive.swap_providers` wins — the seams tests and testkit mode use),
  mounts one catch-all route under the configured prefix and middleware group
  (`web`: session + CSRF, `X-CSRF-TOKEN` from the meta tag), and hands
  `authorize` the Illuminate request through the engine's new
  `RequestHandler::HOST_REQUEST_ATTRIBUTE` seam. `php artisan
openreceive:install` writes the config, `app/OpenReceive/Host.php` (the two
  placeholder traits wired, the fulfillment note as comments) and one
  migration calling `PaymentsSchema::statements()`; `openreceive:doctor`
  (set/unset only), `openreceive:reconcile` and `openreceive:notifications`
  (NWC-02 listener + periodic pass, resubscribe backoff) are the artisan twins
  of the Rails tasks. Boot warns while a placeholder is wired; a production web
  boot preflights the wallet eagerly (the secretless build commands skip it);
  the wallet's info event is remembered in the app cache
  (`wallet_info_cache_seconds`, `NostrPhpNwcReceiveClient::primeInfo()`) so a
  PHP request costs one relay round trip, not two. Orchestra Testbench suite:
  routes (419 without the CSRF header, 200 with it), authorize's Illuminate
  request, the migration on sqlite/pgsql/mysql, the config round trip, doctor,
  placeholder warnings, the fail-closed preflight. The demo
  (`examples/buttons/server/laravel`, `npm run demo laravel`, port 3005) is the
  Rails shop in Laravel 12: Eloquent models, the three hooks in
  `app/OpenReceive/Host.php`, the shared React client with `<Checkout>` from
  `@openreceive/react`, Laravel's own Vite as the dev front door over
  `php artisan serve`, Apache + Postgres in compose with a notifications
  service, testkit mode with the fakes' state persisted between PHP requests,
  `OPENRECEIVE_E2E_STACK=laravel` on the shared Playwright smoke, `bin/ci` and
  a per-push `laravel-example` job.
- **Composer release tooling.** `tools/release/composer-release.mjs
plan|build|publish` (`release:composer:*`): `git subtree split` of
  `packages/php/openreceive` and `packages/php/laravel` into per-package
  branches, a fix-up commit that strips the Laravel package's monorepo `path`
  repository and pins the engine to `~X.Y.Z`, a force-push to the read-only
  split repositories `OpenReceive/openreceive-php` and `OpenReceive/laravel`
  with the `v<version>` tag, and a poll of packagist.org until the version
  lists. `release:prepare` writes `OpenReceive\Version::VERSION` and the
  Laravel constraint; `check:release` compares both. `publish-composer.yml`
  runs the push on a `v*` tag behind the `packagist` environment's approval.
- **PHP CI.** A `php-engine` job (PHP 8.2 and 8.4, Postgres and MySQL service
  containers behind `OPENRECEIVE_TEST_*_DSN`, PHPStan) per push, the plain-PHP
  demo's `bin/ci` plus browser smoke weekly, `test:php` in `test:ci:release`.

### Fastify demo, Fastify and Next.js quickstarts, contract v5

Everything the site's framework landing pages point at now ships in the
library, so the site only renders.

- **A fifth Buy a Button host: Fastify** (`examples/buttons/server/fastify`,
  `npm run demo fastify`, port 3004). The minimal host: the packaged React
  `<Checkout>` alone against `openReceiveFastify` registered with a prefix,
  `Fastify({ trustProxy: true })`, and no body parser. The shared Node server
  gained a Fastify twin of the Express app (`fastify-app.ts`), a Fastify
  testkit mount and a Fastify production mount; the Playwright harness takes
  `OPENRECEIVE_E2E_STACK=fastify` and CI runs the smoke spec against both
  Vite-hosted stacks.
- **Quickstarts per framework.** `quickstart-node.md` is retitled as the
  Express one (slug unchanged, so pasted links keep working);
  `quickstart-fastify.md` and `quickstart-next.md` are new siblings. The
  prose they share is fenced with `<!-- shared:begin … -->` markers and
  `tools/docs/check-quickstart-parity.mjs` (in `check:docs`) fails the build
  when a copy drifts.
- **Agent directions for Fastify and Next.js** (`/agent-directions/fastify.md`,
  `/agent-directions/next.md`), generated like the others and shipped as
  skill references. All four application payloads gained the "preserve the
  host" rule: keep the app's frontend framework, auth and database; pick the
  UI package that matches what is already there.
- **Site contract v5** adds `frameworks[]`: one gated row per landing page
  (`express`, `fastify`, `nextjs`, `rails`, `btcpay-server`) with the
  heading, quickstart, payload, install line, version floor, example URL,
  demo port and video slot. `docs/internal/site-build.md` describes it.
- Version floors are now written down where the landing FAQ links: Rails ≥ 8.0
  beside Ruby ≥ 3.2 in the Rails quickstart, a requirements section in the
  deploying guide, and the exact swap pay-in assets in the automated-swaps
  guide.
- `tools/validate/scan-naming.mjs` (in `npm run check`) fails on the
  two-word spelling of the product name anywhere in the repository.

### A BTCPay Server plugin: the third engine

`packages/dotnet/BTCPayServer.Plugins.OpenReceive` is a BTCPay Server plugin
(BTCPay ≥ 2.4.2, .NET 10) that makes a receive-only NWC wallet a store's
Lightning node. It registers a Lightning connection-string handler for
`type=openreceive;nwc=<NWC URI>[;allow-spend=true]` — and only that: a bare
`nostr+walletconnect://` string stays the Nostr plugin's, so both plugins can
be installed at once. Saving the string runs the receive-only preflight
through BTCPay's own validation path (UI and Greenfield): `make_invoice` +
`list_transactions` required, `lookup_invoice` an optional fast path,
`nip44_v2` preferred with `nip04` fallback, any spend method refused unless
the override is ticked, and the wallet's network checked against BTCPay's.
The client never calls a NIP-47 `pay_*` method, so every send-side BTCPay
feature is unavailable by design; top-up invoices are unsupported.

BTCPay's `LightningListener` is the settlement authority. `GetInvoice` is
served from one per-connection `ScanMemo` — the `openreceive_meta` gate
transplanted into memory: one `list_transactions` walk (settled and unpaid
views, 24-hour window, pages of 20, deduped, truncation-safe) refreshed on
the 2/6/12 s cadence serves every hash BTCPay asks about. An unknown hash is
reported `Unpaid`, never null or `Expired`, because either would make BTCPay
drop a live invoice; BTCPay's own state machine owns expiry. Wallets with
`payment_received` notifications settle directly under the AGENTS.md
finality rule; the scan is the safety net.

An optional swap rail lets a payer settle a BTCPay invoice with USDT, USDC,
ETH or SOL through a Lightning Swap Connect provider. The provider order is
aimed at the invoice's existing BOLT11, so there is no second payment
method and no second settlement path. The checkout shows one pill per asset
(one pseudo payment-method id `OpenReceiveSwap_<asset>` each, matched by a
Vue component of the same name), and the payer routes are addressed by
invoice id and swap id: `POST /api/plugins/openreceive/swaps`,
`GET …/swaps/{invoiceId}/{swapId}`, `POST …/swaps/{invoiceId}/{swapId}/refund`.
Swaps require the OpenReceive connection, set the store's invoice
expiration to 60 minutes (minimum 45), are refused when an invoice has less
than the provider's window left or after any partial payment, and live in
the plugin's own `openreceive_swaps` table (schema
`BTCPayServer.Plugins.OpenReceive`), migrated by BTCPay at startup. Provider
polling runs every 5 s (30 s once the invoice's Lightning side settled). The
poller is the first emitter of the reserved attention reason
`provider_completed_without_wallet_settlement` (completed for 30 minutes
without wallet settlement); a swap with no deposit 15 minutes past the
provider's expiry is closed as expired. The provider token is server-only.

A guided setup page (Store → OpenReceive: paste → Test connection → Use as
this store's Lightning node; swaps section), a doctor page, a dashboard
setup card, swap rows on the invoice page, and a Greenfield-style API
(`GET/PUT /api/v1/stores/{storeId}/openreceive/settings`,
`POST …/openreceive/wallet/test`, `GET …/openreceive/swaps`,
`GET …/openreceive/invoices/{invoiceId}/swaps`, Greenfield API-key auth
with store permissions) ship in this first version.

Tests: an xunit v3 project consumes every vector family the `dotnet` entry
of `spec/test-vectors/coverage.json` does not exclude; `OpenReceive.TestkitNwc`
is a NIP-47 wallet service (in-memory or LND-backed, with an HTTP control
API) and `OpenReceive.FakeLsc` a fake FixedFloat-compatible provider with
`/__testkit/` controls. `packages/dotnet/docker/` is a regtest stack in
Docker Compose — `up.sh` builds and funds everything, `e2e.sh` proves a
Lightning payment, a swap, a refund and the spend-capable refusal over HTTP.
`npm run test:dotnet` runs the unit suite (skipping clearly without a .NET
10 SDK or the BTCPay submodule) and CI runs it in its own job.

Docs: `docs/guides/quickstart-btcpay.md`, agent directions for the BTCPay
stack (`docs/agents/btcpay.md`, mirrored into the skills), the plugin and
workspace READMEs, `docs/internal/btcpay-e2e.md`, and the conformance,
scope-lock, package-ownership and test-command-map records. The plugin is
installed from the BTCPay plugin directory; the .NET workspace README covers
building it from source.

Verified in Docker: the regtest stack in `packages/dotnet/docker` (BTCPay
2.4.2 image, two LND nodes, a TLS relay, the testkit wallet, the fake
provider), `e2e.sh` over HTTP, `OpenReceive.IntegrationTests` (xunit) and a
Playwright suite (`tests/e2e-btcpay`, `npm run test:e2e:btcpay` or
`docker/browser-e2e.sh` in the Playwright image) that drives the setup page,
the doctor, BTCPay's checkout paying a Lightning invoice, the swap component
through to "Invoice Paid" with no reload, the refund form and the pill switch
in Chromium. Merchant guide: `docs/guides/quickstart-btcpay.md`; reference:
`docs/guides/btcpay-reference.md`.

The setup page offers every asset the provider supports. The per-store asset
list is gone: `EnabledPayInAssets` in the store settings, `enabledPayInAssets`
on the Greenfield settings routes and the checkboxes on the setup page, and
with them the `invalid_pay_in_asset` refusal on `PUT …/openreceive/settings`
and the `asset_not_offered` swap-create refusal. The wallet section is titled
"Lightning Inbound Payments" and its button "Save NWC Code"; the Swaps
section appears once a wallet is connected, and the backup provider field
sits behind a disclosure that exists once a primary code is saved.

### One copy of every shared vocabulary

The tables both engines had typed by hand — the seven pay-in assets, the
twelve swap states with their phase and terminal flag, the attention, refund
and availability reasons, the NWC required-receive and spend method sets, the
encryption-mode preference, the notification types, the wallet page limit,
the metadata byte cap, the attempt expiry grace, and the retryable error
codes — now live once in `spec/data/kernel-tables.json`. `npm run
generate:models` renders that file into `@openreceive/core`
(`generated/contracts.ts`), `@openreceive/node` (`generated/swap-tables.ts`),
the `openreceive` gem (`OpenReceive::Generated`), and a C# file at
`packages/dotnet/BTCPayServer.Plugins.OpenReceive/Generated/OpenReceiveTables.cs`
for the BTCPay plugin. Engine code reads the rendering; `npm run
check:generated` fails when one is stale, and `npm run validate` fails when
the OpenAPI document, a JSON Schema, or a vector restates a value
differently.

`@openreceive/core` gains the public constants
`OPENRECEIVE_NWC_REQUIRED_RECEIVE_METHODS`, `OPENRECEIVE_NWC_SPEND_METHODS`,
`OPENRECEIVE_NWC_NOTIFICATION_TYPES`, `OPENRECEIVE_TRANSACTION_PAGE_LIMIT`,
and `OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS` (the last is still re-exported
from `@openreceive/http`, unchanged for hosts).

### The FixedFloat status mapping is a shared vector

`spec/test-vectors/swap-state.json` pins how a FixedFloat order status, its
emergency block, and a present refund transaction map to an OpenReceive swap
state and reasons, through each engine's production normalizer. Both engines
already agreed; the vector keeps it that way for the third.

Four attention reasons that no engine has emitted since 0.1.1 —
`provider_order_creation_stale`, `provider_order_creation_failed`,
`provider_order_creation_needs_reconcile`, and
`provider_order_expires_after_shadow_invoice` — are removed from the schema
and the `SwapAttentionReason` type. `provider_completed_without_wallet_settlement`
stays as a reserved reason. No engine's wire output changes.

### The Rails engine's parent controller is documented

The Rails quickstart (and the generated agent directions and skill mirrors)
now say what `config.parent_controller` inheritance is for — the host's
`protect_from_forgery` — and what it also brings: every global
`before_action` on the host's `ApplicationController`, including
redirect-to-login filters that would redirect the engine's JSON routes. It
documents the two remedies (a slimmer parent controller, or
`skip_before_action` on `OpenReceive::ApplicationController` in a
`to_prepare` block). The engine controller's header comment, which claimed
the engine relied on the parent's `current_user`, is corrected: the engine
reads nothing from the parent but forgery protection.

### Vector coverage is checked per engine

`spec/test-vectors/coverage.json` names each engine's test roots and its
exclusions with a reason; `npm run validate` fails when a vector family has
neither a consumer nor an exclusion in an engine. The JS suite gained the
`amount-boundaries` consumer it was missing. `docs/internal/conformance.md`
now documents the kernel boundary — the module list a new engine ports
against vectors, versus the host glue it writes fresh — and the checklist for
adding an engine.

## 0.4.3 - 2026-09-03

Four embedding fixes found mounting the drop-in in a 560px card on a
1280px page, plus a quieter server log while a payer waits.

### The checkout lays itself out by its own width

Every responsive rule in the checkout used to be a viewport media query
(`sm:` / `md:` / `lg:` in `orClasses`, and `vw`-based QR widths). The
drop-in is an embedded component: the host decides its box, and that box is
routinely far narrower than the viewport. In a 560px card on a 1280px page
the `md:` two-column wallet list fired and split 560px into two 234px cards,
whose icon-and-name column collapsed to 1.6px — the 28px provider icon was
crushed to a sliver and the name truncated to nothing. The same page at a
700px viewport was perfect.

The root (`orClasses.root`) is now a CSS size query container
(`container-type: inline-size`, named `openreceive`), and every internal
breakpoint is a container query — `@sm:` / `@md:` / `@lg:` /
`@min-[390px]:` — at the SAME rem values as before (40rem, 48rem, 64rem;
set in `styles.source.css`, since Tailwind's container defaults are much
smaller). The QR and its caption size in `cqw`. A checkout mounted in a
sidebar, modal or split view lays out like a screen of that width. Container
queries and `cqw` have shipped in every browser since 2023; there is no
fallback and none is needed for a payments page.

What this asks of the host: give the root a width. It is block-level, so any
normal container does; as a flex or grid item it needs `flex: 1` or
`width: 100%`, because an inline-size container cannot size itself from its
contents. A host that had widened its page so the two-column layout had room
(twotensors' 760px container) can shrink it again.

### The pre-create screens are themed

The React "Creating checkout…" spinner and "Could not start checkout." error
screens rendered without the resolved `data-theme`, so both painted the
light palette on a dark host — a white flash on every checkout open, and an
all-white error screen. They now resolve the theme exactly as the checkout
does (lock, ancestor `ThemeScope`, stored choice, system) and render as the
checkout's own root, surface and padding included. The custom element
already did this.

### The root pads its own surface

daisyUI paints the theme's `base-100` on the checkout root, and the root had
zero padding: a visible colour slab with the QR, status copy and caption
flush against its edges, plain to see on any host whose background is not
exactly `base-100`. The root now pads and rounds itself (`p-4`,
`rounded-box`) on every stack, including the creating and error screens. A
host that draws its own card and wants no second surface sets
`--root-bg: transparent` on `[data-openreceive-root]`, and a host that wants
a different inset overrides `padding` there. Both work because every rule in
the shipped stylesheet is `:where()`-wrapped and carries zero specificity —
a host's own selector, however plain, wins on the same property. That is now
a documented compatibility promise (`docs/guides/frontend-checkout.md`,
"Layout and surface").

### The caption under the QR is money

`112,128 sats / $87.0 US` is now `112,128 sats / $87.00 USD`. Fiat values
render at exactly two decimals with thousands grouping through exact bigint
math (`formatFiatValue` in the browser package's checkout formatter), so a
Ruby `BigDecimal` echo of `87.0` and a Node `87.00` print alike, and the
dollar carries its ISO code. The same formatter feeds the transaction
details' fiat row and the swap limit hints, which already had two decimals.

### One line per status poll

`payment.reconcile.completed` fires on every status poll while a payer
waits. On Node it printed ten lines: the console logger passed its fields as
a second `console.info` argument, and Node breaks any object past ~70
characters across lines. `createConsoleLogger` and `createAppConsoleLogger`
now print one line per event with fields inline as `key=value` (strings with
whitespace JSON-quoted, nested values in single-line inspect form), and the
reconcile event's message is the decision itself — `1 pending`,
`1 settled, 2 pending`, `3 pending of 4 attempts` when a walk was truncated —
with zero-valued extras dropped and the two walk timestamps folded into one
`window=from..until` field. `attempt_count`, `settled_count` and
`pending_count` stay as structured fields. The Rails engine's line is the
same shape (`[openreceive] payment.reconcile.completed: 1 pending
attempt_count=1 window=…`). A host that also wants Rails' own request
logging quiet for the poll route uses Rails' knobs (`config.log_level`,
`Rails.logger.silence`), which this gem does not touch.

Tests: the e2e suite gained `embedded-layout.spec.ts` (a 560px host box on a
1280px viewport — provider icons ≥ 24px, names visible, root a query
container with ≥ 16px padding, QR in `cqw`, tutorial modal still covering
the viewport, on React and the custom element); React unit tests pin
`data-theme` on both pre-create screens; `checkout-format.test.mjs` pins the
money formatter and the caption.

## 0.4.2 - 2026-09-03

### The stylesheet no longer touches host elements

Every shipped `styles.css` (`@openreceive/react`, `@openreceive/elements`,
`@openreceive/browser`, and the `@import` forwarders in `vue`, `svelte`,
`angular`) is now scoped: each rule applies only on or under an element
carrying `data-openreceive-root`, which the React `<Checkout>` and
`<ThemeToggle>` and the Vue/Svelte/Angular shell stamp on themselves. Loading
the sheet into a host page changes nothing the library did not render.

Before, the sheet was one global Tailwind + daisyUI compile: the preflight
zeroed every element's margin and padding, `h1`–`h6` lost their size, `img`
went block-level, `:root` received the theme variables, and daisyUI's `.btn`,
`.card`, `.badge`, `.input`, `.modal` repainted any host element sharing the
name. The cascade made it worse than specificity suggests — the sheet's
`@layer` blocks are declared at import position, and a later layer beats an
earlier one outright — so a Mantine host imported first lost the padding on
every SegmentedControl label ("Pay with crypto" clipped to "Pay with crypt").

A host that was, accidentally, relying on the leaked preflight or theme
variables must now bring its own. The one visible change inside the checkout:
its root now carries the preflight's `html` rules (the Tailwind font stack,
`line-height: 1.5`, `tab-size: 4`), matching what the custom element always
did in its shadow root, so a React checkout that used to inherit the host's
`body` font renders in the system font stack. Set `font-family: inherit` on
the root (`className`) to keep the host font. daisyUI's page scroll lock while
a provider tutorial is open no longer reaches `<html>`.

Custom markup styled from `orClasses` needs the marker on its own container,
together with the resolved `data-theme` — the palette starts at that root, not
at the page's `:root`. `OPENRECEIVE_STYLE_ROOT_ATTRIBUTE` /
`OPENRECEIVE_STYLE_ROOT_SELECTOR` are exported from
`@openreceive/browser/headless`, and the shell binding's `rootAttributes`
carries the marker unconditionally (`CheckoutShellRootAttributes`). Under
`ThemeScope` the checkout still leaves `data-openreceive-theme` to the scope
but mirrors the resolved `data-theme` on its own root; the React `ThemeToggle`
stamps both too, so it paints correctly on its own in a page header.

The transform is a postcss pass (`tools/package/scope-styles.mjs`) over the one
compile, applied to the file copies only — `src/generated/compiled-styles.ts`,
injected into the custom elements' shadow roots, keeps the unscoped preflight.
Pinned by a unit test, the package smoke (every selector of every shipped
sheet carries the marker; the shadow compile does not), and an e2e host page
whose layered and Bootstrap-ish styles compute identically with and without
the sheet.

The gems carry no CSS and release in lockstep; the four Buy a Button examples
run 0.4.2 from the workspace; the live wallet smoke was skipped.

## 0.4.1 - 2026-09-02

Tooling-only release: no package or gem changes its public API. It exists to
exercise the new gem publishing path end to end. The four Buy a Button examples
resolve the workspace packages by path and run 0.4.1; the live wallet smoke was
skipped.

### Gems publish from CI without an OTP

`.github/workflows/publish-gems.yml` pushes `openreceive`, `openreceive-server`
and `openreceive-rails` on every `v*` tag through RubyGems Trusted Publishing:
the job trades a GitHub OIDC token for a 15-minute push-only key, so no
RubyGems credential is stored and no TOTP code is typed (a trusted-publisher key
satisfies `rubygems_mfa_required`). The `rubygems` GitHub environment gates the
job behind a required approval and admits only `v*` tags. `check:workflows` now
allows `gem push` in that one workflow and pins its environment, permissions
and container; the placeholder `publish.yml` is gone. `tools/release/push-gems.sh`
remains the manual, OTP-per-gem fallback.

### Publishing trusts green CI

`npm run release:publish` no longer re-runs `npm run test:ci` when the `CI` and
`Release Dry Run` workflows are both green on the exact commit being published.
The 0.4.0 release ran the suite twice back to back on the same commit — once in
the tag's dry run, once locally — for no extra evidence. To make the pair a
faithful stand-in, `release.yml` gained the four `test:ci` steps that only the
weekly Demos lane used to run (`check:demo-containers`, the Rails example's
catalog check, `build:demo`, `scan:client-bundles`), and `check:workflows` pins
them. Without a green pair (no `gh`, a missing, failed or in-progress run, a
dirty worktree) the suite runs locally as before; `--skip-tests` still skips it
unconditionally.

## 0.4.0 - 2026-09-02

### Payment icons ship inside the JavaScript

The eleven payment-method icons (`btc`, `crypto`, `eth`, `lightning`, `ltc`,
`sol`, `trx`, `usdc`, `usdt`, `xmr`, `xrp`) are now compiled into
`@openreceive/browser` — about 7 KB of SVG text generated from
`src/assets/icons/*.svg` by `npm run generate:payment-icons` (checked in CI).
No host has to copy, serve, or resolve an icon file any more, under any
bundler: no `import.meta.url` games, no copy plugin, no loader, no
`assetBaseUrl` for these. The custom element draws them inline in its shadow
root (`role="img"` with the tile's label); everything that carries a URL —
`@openreceive/react`, the display models, `getPaymentMethodIcon` /
`getNetworkIcon` / `getSwapOptionIcon` — gets the same icons as
percent-encoded `data:image/svg+xml` URIs.

New on `@openreceive/browser/headless`: `paymentIconSvgs` (the markup),
`PaymentIconId`, the `getPaymentMethodIconId` / `getNetworkIconId` /
`getSwapOptionIconId` twins of the URL getters, and
`WizardRouteAssetDisplay.iconId` — the key a headless renderer needs to draw
an icon inline the way the element does.

**Behaviour change:** the VALUES of `paymentIconUrls` (and of every icon
getter called without a resolver) change from file URLs to `data:` URIs.
Anything string-matching them for `assets/icons/…` breaks. A host resolver
or `assetBaseUrl` still wins over the packaged value, exactly as before, and
`dist/assets/icons/*.svg` plus the `./assets/*` export keep shipping, so an
existing copy-and-serve setup keeps working — it is now only needed as the
escape hatch for a CSP `img-src` without `data:`. Inline SVG is confined to
the element's own shadow-root renderer and to these build-gated first-party
strings (the generator refuses `<script>`, `on*=` handlers,
`<foreignObject>`, `<style>`, `<image>` and external `href`s).

`@openreceive/provider-data`'s wallet logos and pay tutorials are unchanged:
still files, still served through `assetBaseUrl` / `resolveAssetUrl`. The
demos' `copy-openreceive-payment-icons-plugin.ts` is renamed
`copy-openreceive-provider-assets-plugin.ts` and copies only those.

### Release notes

All four Buy a Button examples (`examples/buttons/server/node-express`,
`static-html-small-api`, `nextjs-fullstack`, `rails`) were rebuilt against the
0.4.0 workspace packages through `npm run build:demo` in the release gate. The
Vite and webpack examples no longer copy `@openreceive/browser`'s icon
directory; only `@openreceive/provider-data`'s images are copied.

The live wallet smoke (`npm run test:live`) was NOT run for this release: it
needs a funded NWC connection.

## 0.3.3 - 2026-09-02

### OpenReceive ships as agent skills

Two skills in the open SKILL.md format now travel with the library:
`integrate-openreceive` (stack detection, the three server objects, the
`authorize`/`amountFor`/`onPaid` contract, 409 semantics, the secret boundary,
scaffolding, and testing against a fake wallet — with the full per-stack agent
directions as references) and `debug-openreceive-payment` (doctor-first
triage: boot failures, request-time 403/404/409, settlement timing, swap
refunds, each symptom with its fix). They install from the repo
(`npx skills add OpenReceive/openreceive`, or Claude Code
`/plugin marketplace add OpenReceive/openreceive` via the new
`.claude-plugin/marketplace.json`), are discovered from the `.agents/skills/`
mirror, and ship inside every npm package and gem, so an agent working in an
app that already installed OpenReceive finds them with no network.
`npm run generate:skills` keeps the mirrors byte-identical (checked in CI),
and the release checklist now requires the skills to describe the released
API.

The site contract moves to v3 for the same audience: openreceive.org now
serves `/llms.txt` (generated here from the docs manifest), the normative
OpenAPI file verbatim at `/openapi.yaml`, an `/agents` page, and llms.txt v2
discovery tags (`rel="describedby"`, markdown alternates) — so a browsing
agent can find the whole documentation surface from any page.

### Error messages state the fix and link the doc

Every integrator-facing setup error now says what to do about itself and
links the guide that owns the answer — the boot/mount "requires amountFor /
onPaid / authorize / host" family, the composed-options error, the
rate-limiting conflicts, and the reconcile-gate requirement, in both engines.
The 403 for a denied reference now names the authorize hook and links the
authorization guide. Ruby reaches parity with the JS NWC messages: missing,
invalid, and spend-capable `NWC_URI` failures carry the same receive-only
framing and the get-a-code URL (the long-dormant `NWC_CODE_HELP_URL` constant
finally earns its keep), and the spend override is spelled `=true` in both
engines.

A missing migration also stops surfacing as a raw driver error. When the
`openreceive_meta` probe finds the table absent, both engines now raise a
configuration error naming the exact fix — `npx openreceive scaffold
payments --orm <yours>` on Node, `bin/rails generate openreceive:install`
then `db:migrate` on Rails — instead of leaking `no such table` from the
first query. Any other probe failure (connection refused, permissions) keeps
the old silent tolerance, and a healed database is retried, not remembered
as broken.

### `openreceive doctor` proves the integration, not just the env

The doctor used to stop at parsing `NWC_URI`. It now probes the wallet over
the relay — the same preflight boot runs — and reports receive-only or the
exact refusal; `--db <sqlite file | postgres:// | mysql://>` confirms the
`openreceive_payments` + `openreceive_meta` migration actually ran, and
`--url http://localhost:3000` confirms the routes answer on the running app
(recognized by the router's own JSON 404, which no framework fallback
produces). Every failing line states its own fix and links the guide that
owns it. The default run still touches no database, and `--offline` keeps the
old fully-offline behavior; `debug-report` stays exit-0 and redacted.

### Checkout children compose instead of replacing the payment UI

Passing anything as `<Checkout>` children — even the one-line order summary
the docs recommend — silently replaced the QR, the method tiles, and the
whole payment flow, so a first store's checkout could ship as a description
with no way to pay. Children now render above the shipped payment UI, in the
same position as the custom element's `order` slot, exactly as the docs
always said they did. A host that wants its own checkout builds on
`useCheckout` or `@openreceive/browser/headless`, not on `children`.

### The host can lock the checkout theme

`<Checkout theme="dark" | "light" | "system">` locks the theme: it wins over
the payer's stored preference (`localStorage["openreceive.theme"]`) and any
ancestor `ThemeScope`, and hides the toggle, so a checkout embedded in a page
that is always dark can never come up as a white card. `ThemeScope` and
`useTheme` accept the same `theme` option. The custom element's `theme`
attribute already behaved this way; the element wrappers do not forward it
yet (docs/internal/wrapper-parity.md tracks the gap).

`themeToggle={false}` now hides the control but still stamps `data-theme` —
hiding the toggle no longer renders an unstyled checkout.

The theme toggle is labeled by the action ("switch to dark mode"), not the
current state: a checkout stuck light on a dark page used to announce
"light mode" at the payer.

### Release notes

All four Buy a Button examples (`examples/buttons/server/node-express`,
`static-html-small-api`, `nextjs-fullstack`, `rails`) were rebuilt against the
0.3.3 workspace packages through `npm run build:demo` in the release gate.

The live wallet smoke (`npm run test:live`) was NOT run for this release: it
needs a funded NWC connection.

This is a PATCH bump: nothing left the public API. The doctor flags, the
`DoctorWalletClient` seam, and the skills shipped inside every package are
additive; the checkout-children change makes the component do what its docs
always said; error-message rewrites keep every pinned wire message and code.

## 0.3.2 - 2026-08-29

### An overpaid swap deposit is a refund, not a support ticket

A payer who sent more than `deposit_amount` landed on `attention` — terminal,
no form, "This payment needs support review." The provider does not treat it
that way: lightning-swap opens `refund_required` on `MORE` and takes a full
`choice=REFUND` for it, exactly as it does for `LESS` and `EXPIRED`. The
client was the only thing calling it an incident, and the payer's money sat
behind a sentence with no next step.

`MORE` / `OVER` / `OVERPAID` now map to `refund_required` in both engines, so
the deposit comes back through the same two-step form as every other
emergency. The refund is the WHOLE deposit — the payout is a fixed-amount
bolt11, so there is nothing to exchange a surplus into and `choice=EXCHANGE`
is not a path this client takes. The order stays unpaid and the payer can pay
again afterwards.

`refund_reason` gains `overpaid` and `overpaid_and_late` beside the three that
were there, with payer-facing copy for both. `LIMIT`, which the provider pairs
with `LESS`/`MORE` when a deposit falls outside the pair's limits, names no
reason of its own — it says nothing the payer can act on beyond the amount.
`attention` still holds what genuinely needs a human: `choice=EXCHANGE`, a
provider status we do not recognize, and the states OpenReceive itself sets.

Attempts already sitting in `attention` heal on their next status read, which
is the next time the payer opens the checkout.

### The attention screen says what to do

Both renderers printed the same sentence twice — once as the heading detail,
once as the warning banner underneath it — and then hid the ids behind a
"Payment details" caret. The banner now carries the next step, the amounts
sent and required sit under it, and the deposit transaction and provider order
render open: on a screen whose whole remaining job is quoting an id to a
human, a disclosure triangle is the wrong shape. The demo shops stop rendering
a payable QR under an `attention` status for the same reason.

### A payer can get back to a deposit that is already in flight

A stablecoin deposit has no account behind it and sends no email. The order's
reference is the whole of the payer's claim on it, and `POST /checkouts/prepare`
answers with the amount and the pay-in catalog and NO attempts — so a checkout
rebuilt from a reference alone opened on the payment-method grid. That is the
wrong screen for someone who was told to bookmark a refund.

`resumePaymentHash` (attribute `resume-payment-hash`) is a create-mode prop on
the React, element, Vue, Svelte and Angular checkouts: pass the payment hash
your application stored beside the order and the deposit — or its refund form —
comes back as the payer left it. **A hash the server will not serve is
ignored**, because a stale note in host storage is not a reason to put an error
in front of a payer who can still start a fresh payment; they land on the method
grid exactly as they would have.

The hash and not the asset, deliberately: `POST /swaps/status` addresses one
attempt and applies no reuse test, so it still answers for a deposit that
stopped being payable hours ago, while re-selecting the asset re-serves the
committed attempt only until it expires and then mints a second address.

Four additive names on `@openreceive/browser` (and `/headless`) for hosts
driving their own UI: `requestSwapStatus` reads one attempt by hash and rejects
with a `status`-carrying error; `resumeSwapAttempt` is the forgiving wrapper the
renderers share, folding the attempt into a prepared snapshot and returning the
snapshot unchanged on any failure; `currentCheckoutUrl` is the one definition of
"its URL" that the two refund screens copy; `formatMethodNetworkDetail` joins
network labels for a method tile. `SwapDisplayModel` gains `resumable`, the
boolean `refundReturnLabel` was already chosen from, so a UI can render the copy
button that sentence names without string-matching the label.

### The guides say less

Thirteen guides were rewritten against what the packages actually export, and
the set shrank by roughly 1,800 lines while gaining a page. `swap-refunds.md`
is new and is the one that was missing: when `refund_required` happens, which
`refund_reason` means what, and — the part every stack got wrong — that a refund
form is only a promise if the payer can reach it again after closing the tab.
`headless-checkout.md`, `storage.md`, `security.md` and `checkout-ux.md` lost
the most; three internal notes (`architecture.md`, `checkout-design.md`,
`scope-lock.md`) now hold the reasoning that was scattered through them.

### Every demo stack runs with no wallet, and every order has a URL

The checkout lives at `/checkout/:reference` on all four Buy a Button stacks,
which serve the SPA there, put the reference in the address bar the moment the
order exists, and take a pasted one back in from the catalog. The two custom-UI
stacks reopen the attempt with `resumePaymentHash`; the two that mount the
packaged checkout let the payer re-pick their coin.

`DEMO_WALLET=testkit` now boots the Rails stack too —
`examples/buttons/server/rails/lib/button_shop/testkit/` is a port of
`packages/js/testkit` down to the fixtures, so one Playwright suite drives all
four with the same assertions. It fakes the wallet, the swap provider and the
price feed, and nothing else: the engine, the hooks, the migrations and Postgres
are the production paths. The `/__testkit` route is declared unconditionally and
404s unconditionally without the variable, which its own test asserts in an
environment that does not set it, and which `npm run check:demo-containers`
enforces against every compose file.

All four stacks — `node-express`, `static-html-small-api`, `nextjs-fullstack`
and `rails` — were rebuilt against the 0.3.2 packages, and the Playwright suite
runs against `node-express`. Of the gems, only `openreceive-server` changed;
`openreceive` and `openreceive-rails` are byte-identical to 0.3.1 and ship to
keep the one-version-for-everything rule.

Two release gates that were lying are fixed. `release:prepare` now refreshes the
Rails demo's `Gemfile.lock` alongside `package-lock.json` — the v0.3.1 tag's CI
died at `bundle install` with exit 16 because the three VERSION constants moved
and a lockfile pinning them by `path` did not, and local `test:ci` never sees it
because nothing here sets frozen mode. And `Release Dry Run`, which had never
passed on either tag it ever ran for, now builds the packages before smoking
them: `@openreceive/angular` resolves `@openreceive/elements/wrapper-shared` to
a `.d.ts` that exists only once elements is built, and a fresh checkout with no
build step cannot. `ci.yml` hid it by running `npm test` — and so `pretest:js` —
first.

The live wallet smoke (`npm run test:live`) was NOT run for this release: it
needs a funded NWC connection.

This is a PATCH bump: nothing left the public API. `resumePaymentHash` and the
four new browser exports are additive, and the swap-status mapping change moves
attempts out of a terminal state into a recoverable one.

## 0.3.1 - 2026-08-28

Three changes where a component or an engine was guessing about the host, and
answering wrongly in the safe-looking direction: a swap panel telling payers to
bookmark a page that would not bring them back, a console warning that fired at
correct integrations, and a Rails app serving checkouts through the generated
allow-all placeholder without ever saying so. Around them, the demo is a new
shop on four stacks, and CI is running again.

### The swap refund-return warning stops guessing

`SwapDisplayModel.refundReturnLabel` picks one of two warnings, and the wrong
one strands money: a payer who is told to come back to a page that has no route
to it cannot reach a swap deposit's refund. The component was inferring the
answer from `syncUrl` / `routeReference`, which only knows about URLs the
component itself writes.

`resumable` is now an explicit prop on `<Checkout>` and `PaymentWizard` — React,
Vue, Svelte, Angular, `@openreceive/browser` and the custom elements. Unset, it
is still inferred from `syncUrl` / `routeReference`; on the React wizard it
defaults to false, so the safe copy is what a host gets by saying nothing. Set
it when the host owns a per-order route the component cannot see, which is most
snapshot-mode apps.

### Packaged asset URLs resolve when they are read

`@openreceive/provider-data`'s icon and tutorial tables were built eagerly with
`Object.fromEntries`, so `assetUrl` — and its `file://` warning — ran at import
time, before any host resolver could be consulted. A host doing exactly the
right thing, serving the packaged `dist/assets` trees itself and passing an
`AssetUrlResolver` everywhere, was told on the console that its icons "cannot
load" about icons that loaded fine. That inverts the warning: nobody reading
their own console could tell a correct integration from a broken one.

The new `lazyAssetUrlTable` export builds the same shape — own, enumerable,
frozen, `undefined` for a missing key — with getters, so a packaged URL resolves
when something actually reads it. The warning becomes evidence again.

### Rails says out loud what the generated initializer left in place

`config.authorize` from `openreceive:install` allows every request, treating
possession of the reference as the authorization. That is a fine five-minute
demo and a bad production posture, and nothing distinguished the two.

- **`OpenReceive::ALLOW_ALL_AUTHORIZE` is a named constant**, for the same reason
  `LOGGING_ON_PAID` is: the engine can detect it at boot by identity and warn
  that anyone holding an order id can mint invoices, poll status and request
  refunds for it.
- **`bin/rails openreceive:doctor` is step 0 of the agent directions as one
  command.** It reports credential PRESENCE only — every line is `set` or
  `unset`, no secret is printed or partially shown — plus whether `configure`
  ran, which hooks are missing or still placeholders, where the engine is
  mounted, and a best-effort wallet preflight that reports rather than raises.
  "Look for `NWC_URI` in this app's server environment" has a different answer
  on every host shape, and in a containerised app grepping the repo finds the
  name and proves nothing about the value. This asks the process.

### CI is on again, and it had been off for three releases

Repository-level CI had been disabled since 2026-08-23, so 0.2.4, 0.3.0 and the
PR #1 merge all landed ungated. Switching it back on surfaced three failures,
none of them new: the Rails example's `Gemfile.lock` carried `arm64-darwin`
alone, so bundler exited 16 on `x86_64-linux` before a test ran; the ruby-engine
suite leaned on an `ActiveRecord::Base.stub` that minitest 6 moved out to a
separate gem; and one core test raced an 8s budget waiting out a real 1800ms
timer, which `installFastTimers` — exported since it was written and never
called — now clamps.

### Buy a Button replaces Hello Fruit, on four stacks instead of one

The reference shop is `examples/buttons/`, and it exists in four hosts that sell
the same catalog: `node-express` (3000), `static-html-small-api` (3001),
`nextjs-fullstack` (3002) and `rails` (3003). Hello Fruit is deleted — 80 files
and its whole shared tree.

- **The stacks share a shop, not a checkout.** `shared/server-node` is one
  persistence layer behind all three Node hosts, and the interesting seam is
  `renderCheckout`: the same order reaches a React mount, a vanilla
  `@openreceive/elements` mount, and the Next.js app router, and the shop code
  around it does not change. `client/` and `client-vanilla/` never import each
  other, which is why the static-html workspace carries no `@mantine/*` or
  `mobx*`.
- **Settlement arrives differently per host, on purpose.** Rails pushes over
  ActionCable; the Node stacks poll. The shared stores expose push seams they
  know nothing about the implementation of, which is the point.
- **The Playwright suite runs against `node-express`.** All eight specs:
  four framework tabs through a full Lightning checkout, both swap paths, the
  remint regression, and `persistence.spec.ts` in place of `resume.spec.ts`.
- **Two stale references only surfaced when their target vanished.** The Rails
  demo's Dockerfile copied a Hello Fruit shared tree it never needed, and the
  live NWC smoke read `product.invoice_expiry_seconds` from a `product.json`
  that never carried that key, so `expiry` went out undefined on every live run.
  It now prices the cheapest button from `shop-catalog.json` and passes the
  engine's own 600s default.
- **`check-demo-containers` had a rule that was wrong, not merely stale.** It
  forbade compose volumes outright. The intent — the engine must never carry a
  datastore of its own — is enforced by `forbidRuntimePersistence`; the blanket
  ban also forbade the HOST keeping its own database, without which a demo
  stops demonstrating "survives a restart" on the first `up --build`. Named
  `*-data` volumes are allowed; bind mounts are still rejected.

### The release tool bumps the examples again

Deleting Hello Fruit took `examples/hello-fruit/server` out of
`npm-release.mjs`'s workspace roots and put nothing back. The four buttons
examples are root workspaces, so `release:prepare` left their `@openreceive/*`
pins on the old version and the lockfile refresh went to the registry for
`@openreceive/testkit` — a package that is private by construction and has
never been published. Caught cutting this release.

### Agent directions say how host tables sit next to the library

Both payloads told agents OpenReceive never owns orders, then pointed them at
cloning the repository. An agent working in an existing app does not have that
repo, and copying a demo's `ShopOrder` / signed-cookie visitor over the tables
already there is the failure the buttons demo exists to prevent. The directions
now spell the combination recipe: this app's order id is the `reference`,
products price the order, users authorize it, the order is unpaid or paid, and
the library's payment rows are not joined from host models. The inlined
quickstarts' `onPaid` / `on_paid` are the guarded `UPDATE … WHERE state =
awaiting_payment`. Node's extra: pass this app's `db` handle, use the `query`
the settlement transaction hands you, and do not invent a `PaymentRepository`.

### The docs the agent directions point at are fetchable now

The reading list at the end of both agent-directions payloads named page URLs —
`https://openreceive.org/guides/authorization`. openreceive.org renders guides in
the browser, so fetching one returned an application shell with an empty
`<div id="root">` and none of the guide in it. Every link in that list was a
200 with no words behind it, and an agent cannot tell that from a blocked
network: the failure the site contract exists to prevent, arriving as a success.

Every page the site renders from a source here is now also published as raw
markdown at the same URL with `.md` appended, and the directions link that:

```
https://openreceive.org/guides/authorization.md
https://openreceive.org/guides.md
https://openreceive.org/api_docs.md
```

- **`docs/site-contract.json` is `contract_version: 2`.** Every `publish[]` entry
  rendered from a source here gains `markdown_path` beside `path`. The bump is
  deliberate rather than an additive field: the payloads shipped alongside it
  link `markdown_path`, so a site that ignored it would 404 the whole reading
  list. `docs/internal/site-build.md` has the obligations.
- **The inlined quickstart's sibling links point at `.md` too.** They are
  followed by whatever the payload was pasted into, which still has no browser.
- **`npm run check:docs` checks the twins.** A payload may link
  `/guides/<slug>.md` for a public slug, and `/guides.md` or `/api_docs.md`; a
  `.md` on any other site-owned page fails the gate, because nothing generates
  one.

All four Buy a Button stacks — `node-express`, `static-html-small-api`,
`nextjs-fullstack` and `rails` — were rebuilt against the 0.3.1 packages, and
the Playwright suite runs against `node-express`. `openreceive` (the core gem)
is byte-identical to 0.3.0 and ships to keep the one-version-for-everything
rule; `openreceive-rails` carries the doctor task and the allow-all warning.

The live wallet smoke (`npm run test:live`) was NOT run for this release: it
needs a funded NWC connection. Note that the smoke script itself changed here —
it had been reading `product.invoice_expiry_seconds` from a `product.json` that
never carried that key, so `expiry` went out undefined on every live run, and it
now prices the cheapest button from `shop-catalog.json`. That correction is
therefore unexercised against a real wallet.

This is a PATCH bump: nothing left the public API. `resumable` and
`lazyAssetUrlTable` are additive, and both are optional.

## 0.3.0 - 2026-08-26

Seven changes that all answer the same question: what does an integrator have to
KNOW that the API could have known for them? Each one moves a rule out of prose
and into a type, a default, or an object that owns it. Nothing on the wire
changed except one optional response field.

### The swap refund staging is the engine's problem now

`requestSwapRefund({ confirm: false })` fabricated the staged refund address
client-side and handed it back as a return value. Nothing wrote it into the
snapshot pipeline, so the next `/swaps/status` tick answered without it and the
refund form emptied under the payer mid-review — unless the integration
remembered to fold every polled snapshot through `overlaySwapRefundStaging`
first. That was a documented MUST, a silent failure mode, and no type error.

`CheckoutController` now owns it:

```ts
const staged = await controller.stageSwapRefund({ attemptId, refundAddress });
// …the payer reviews; polling continues; the address stays put…
await controller.confirmSwapRefund({ attemptId, refundAddress });
```

- **`stageSwapRefund` / `confirmSwapRefund` / `clearSwapRefundStaging`** are on
  `CheckoutController` (and on React's `useCheckout` result). The two verbs
  replace one `confirm: boolean` — a flag that picked between `POST /swaps/status`
  and `POST /swaps/refunds` was two operations wearing one name. The two steps
  are still two steps.
- `CheckoutWatcher` holds the staged attempt and folds it into **every** snapshot
  it publishes, before `onSnapshot` and before the derived state. A host that
  stores what it is handed keeps the address the payer is typing.
- **`overlaySwapRefundStaging` is gone from `@openreceive/browser/headless`.**
  Nothing needs it: the watcher applies it, and `selectCurrentSwapInvoice` — new
  on the surface, and previously a near-identical private copy in each shipped
  renderer — applies it for a UI carrying its own started attempt.
- **`requestSwapRefund` takes `paymentHash`**, not `invoices` + `attemptId`. The
  route takes a hash; resolving an attempt id to one is the job of whoever holds
  the snapshot, and the controller does it. The documented throw
  `Swap refund requires the original payment hash.` is gone with the parameter.
- `CheckoutControllerOptions.polling: false` withholds the status fetcher without
  withholding the mount, so a checkout that deliberately does not poll can still
  stage a refund.

### The network question is data, not a rule you remember

Payment methods group by label, and the groups are not the same size: USDT is on
three networks, SOL on one. Asking "which network?" above a single tile teaches
the payer that the network step is ceremony to click past — one screen before
USDT, where a wrong send is unrecoverable. The rule lived in nineteen call sites
and in two near-identical ~15-line blocks per renderer.

- **`resolveWizardSelection({ pickerKey, previousKey, entries, selectedNetworks })`**
  answers what a tile click MEANS as a discriminated `WizardSelection`:
  `start_swap`, `choose_network` (carrying the group, the heading, the
  `aria-controls`/`aria-labelledby` pair and the updated network map),
  `select_method`, or `none`. A single-network group comes back as `start_swap`,
  so the ceremony mistake is now unrepresentable.
- **`createMethodGridDisplay`** gives the method grid the display model it was
  the only pane to lack, carrying `needsNetworkStep` / `startPayInAsset`,
  `limitMessage` quoted from the group's cheapest entry point, the accent, the id
  pair and the Continue button's finished label.
- `findSwapGridGroup`, `updateSelectedSwapNetworks`, `formatChooseNetworkHeading`,
  `wizardNetworkGroupIds`, `swapGroupLimitOption` and
  `resolvePreservedNetworkSelection` left the surface: both renderers stopped
  importing them, which is exactly what the curation rule says should happen.
- **`SwapDisplayModel.copyRows`** carries the Address / Memo / bare-Amount rows as
  data (`{ label, value, copyValue?, selectable }`). Both deposit panels render
  it instead of hand-writing the same three calls.

### `assetBaseUrl`: the asset seam a wrapper can reach

`resolveAssetUrl` is a function, and a function cannot cross an HTML attribute —
so under Vue, Svelte and Angular, which all call `defineElements()` with no
options against a first-write-wins registry, there was no way to move the
provider icons off the packaged URLs at all. Under webpack those come out as dead
`file://` links that also publish the server's directory layout.

- **`assetBaseUrl`** is a shared wrapper prop and an **`asset-base-url`** attribute
  on `<openreceive-checkout>`. Point it at wherever you serve the packages'
  `dist/assets` trees; every packaged key is joined to it directly.
- `createAssetBaseUrlResolver(base)` is the one-line adapter, exported for a
  headless host.
- An explicit `resolveAssetUrl` still wins, and setting both warns once.
- `WizardRouteAssetDisplay` gained `iconPath` — parity with
  `WizardProviderDisplay`, so a host serving the files itself has the key.
- The api-reference claim that every `<Checkout>` prop is shared with the
  wrappers was false and now is not.

### Show the payer what they are buying

The shipped checkout renders the total and never the order — it cannot, because
OpenReceive owns no line items. A stock integration is a QR and `$1.00`.

- `amountFor` / `config.amount_for` may return an optional **`description`**
  beside the price. It rides the prepare and create responses (never a request
  body — the payer does not write the copy next to the amount) and both drop-ins
  render it above the amount, on every screen. One display string, deliberately:
  a line-item schema would make OpenReceive own the order.
- The custom element gained a **`slot="order"`**, the equivalent of React's
  render-prop `children`, projected through the shadow root so it survives every
  re-render.
- Contract: `PrepareCheckoutResponse.description` and
  `CreateCheckoutResponse.description` (a sibling of `checkout`, so the swap
  contract is untouched), with golden vectors in both engines.

### `getPaymentWizardRoutes()` answers the question a checkout is asking

It returned `[]` with no arguments. `btc-lightning` is the one route that belongs
under a Lightning invoice, so that is now the default — while an unknown asset or
route, and the routeless fiat assets, still answer `[]`. The default never stands
in for a route you asked for and did not get.

### The flagship headless demo stopped teaching the hard glue

Hello Fruit's Rails variant hand-rolled a poll loop whose own comment admitted it
"mirrors CheckoutWatcher's rules": in-flight guard, failure counter, Retry-After
backoff, a per-tick status fetcher. Agents copy the demo. `CheckoutFlow` now
drives `createCheckoutController` and keeps only what a store layer is for, and
its swap refund is two method calls.

### Agent directions are a prompt, and they are generated

[`docs/agents/node.md`](docs/agents/node.md) and
[`docs/agents/rails.md`](docs/agents/rails.md) are the instructions to hand a
coding agent integrating OpenReceive — and the payload behind the site's "Copy
agent directions" button, which is the constraint that shapes them. Someone
pastes them into Cursor, Claude or Codex, often on a small model, alongside
their own application code.

So they are **self-contained**: Step 0 (check the environment before writing
code), the non-negotiables no API call can state for itself, and the stack's
quickstart inlined in full. An agent with no network, a blocked github.com, or
no fetch tool at all can finish the integration from the paste alone. Nothing in
them resolves against a repository, because the reader does not have one.

They are also **built, not maintained**:
`tools/docs/generate-agent-directions.mjs` assembles each payload from
`docs/agents/src/<stack>.md` plus the quickstart, rewriting the guide's sibling
links to site URLs, and fails the gate when a payload is stale, when a link
points anywhere the site does not publish, or when the paste grows past 24 KB
(~6k tokens) — the budget that keeps it absorbable in one prompt. Both payloads
were ~30 KB before the checkout-UX rules moved out; that is the growth the gate
exists to catch. `npm run check:docs` runs all of it in CI.

### `docs/guides/checkout-ux.md`, and a contract for openreceive.org

The payer-facing rules that used to live in the agent directions — no progress
stepper, ask "which network?" only where there is a question, a copy row for
every value the payer must retype, wallet suggestions that say they are
suggestions, the receipt as evidence rather than debug output — are now
[Checkout UX](docs/guides/checkout-ux.md), one guide, linked from the frontend
and headless pages. They are rules the shipped renderers already obey, so they
belong where someone replacing those renderers will look, not in a prompt every
integrator pays for.

[`docs/site-contract.json`](docs/site-contract.json) is the single file the
openreceive.org repository reads per release: every URL the site must serve,
mapped to the markdown that renders it, plus the copy-button payloads with their
byte sizes, the pages the site owns, and the contributor docs it must never
publish. Generated from `docs/manifest.json`, so the links inside a payload
cannot promise a page the site does not have.
[`docs/internal/site-build.md`](docs/internal/site-build.md) explains it. The
docs index now covers `docs/agents/`, so a file there cannot ship unlisted.

### Dropped the "self-custodial" claim

OpenReceive holds no key and exposes no send API, but the custody of the funds
belongs to whatever NWC service the merchant connected — which may well be a
custodial one. Calling the library self-custodial promised a property only the
merchant's wallet choice can supply. The README, `AGENTS.md`, both agent-direction
payloads and the Checkout UX guide now say what is actually true: the merchant
picks the NWC service, and running one on their own hardware is one of the
options.

### Removed: the `PaymentData` family

`createPaymentDataEntries`, `PaymentDataEntry`, `PaymentDataSource`, React's
`<PaymentData>`, `orClasses.paymentData*` and `checkoutLabels.viewPaymentData`
are deleted. Deprecated in 0.2.4 with zero shipped callers; both renderers'
settled panels already render `createTransactionDetails`, whose rows are a strict
superset and carry `copyValue` and explorer links. Use `<TransactionDetails>`.

Examples were rebuilt against the 0.3.0 packages. Every package changed this
release: the browser, elements, React and wrapper packages carry the new
surface, `@openreceive/http` carries the description on the prepare and create
responses, and `openreceive-server` and `openreceive-rails` carry its Ruby half.
The live wallet smoke (`npm run test:live`) was NOT run for this release: it
needs a funded NWC connection, and nothing here touches the wallet call path —
the invoice, settlement and refund routes are byte-identical in behavior.

This is a MINOR bump rather than a patch because three names left the public
API: `overlaySwapRefundStaging`, `requestSwapRefund`'s `invoices` + `attemptId`
parameters, and the `PaymentData` family. Pre-1.0, a breaking contract change is
a minor per the release rules.

## 0.2.4 - 2026-08-26

Twelve findings from building a real store on the packages: one shipped bug, one
inconsistency between two panels, three small API additions, and the guides that
let all of them happen. Nothing on the wire changed — the HTTP routes, the mint,
the swap lifecycle and the refund two-step are untouched.

### Packaged images were dead `file://` links outside Vite

The provider icons and pay-tutorial screenshots resolve against
`import.meta.url`. Webpack — and anything else that replaces that expression at
build time with the module's own on-disk URL — turned every one of them into
`file:///app/node_modules/@openreceive/…`, which no browser loads and which
publishes the server's directory layout into a public asset. The files are not
emitted either, and cannot be: webpack's asset detection needs a string literal
and both maps build their paths inside a `.map()`. It failed silently: blank
images, no request, no error.

- **A diagnostic.** `warnOnFileAssetUrl` logs one `console.warn` naming the
  packaged path the first time a packaged asset resolves to `file:` in a
  document. Node and SSR are excluded — `import.meta.url` IS a file URL there and
  nothing is being painted.
- **A supported seam.** `AssetUrlResolver` — `(packagedPath: string) => string`
  — is accepted by every display builder in `@openreceive/browser/headless`, by
  `<Checkout>`/`PaymentWizard` in `@openreceive/react` (`resolveAssetUrl`), and
  by `defineElements` in `@openreceive/elements`. Serve the files yourself and
  map them by the registry's own keys.
- **The keys are published.** `WizardProviderDisplay.iconPath` carries the
  packaged path next to the resolved `icon`, so the display layer is
  self-sufficient instead of sending you back to `providerRegistry`;
  `paymentIconPaths` is the same key set for this package's own icons.
- **The guide says so.** `docs/guides/provider-registry.md` no longer says these
  "resolve to local assets", which read as reassurance. It says they are files
  your host has to serve, that the packaged resolution only works for a
  Vite/Rollup chunk, and that blank icons mean grepping the bundle for `file://`.

### The deposit warning follows the risk, instead of firing on every rail

Every `pay_in_asset` got the same red "Wrong currency or network = lost funds"
banner, including `SOL_SOL` — where the address is a base58 ed25519 key that
exists on no other chain and SOL exists on no other chain either. A banner shown
on every rail is read on none, and the rails where it is load-bearing (USDT on
four networks, ETH on six) are the ones that pay for the erosion.

- **`swapDepositRisk(payInAsset)` / `SwapDepositRisk`** classify a rail as
  `"chain_ambiguous" | "asset_only" | "pinned"`, and `SwapDisplayModel` carries
  the answer as `depositRisk`. The axis is address ambiguity, **not**
  native-vs-token: `ETH_ETH` is a native coin and needs the alarm most of
  anything on the list, because a `0x…` address is byte-identical on six chains.
- **Derived, not tabulated.** It asks whether the address format pins the chain
  and whether the asset is that chain's native coin, so a rail added tomorrow is
  classified without an edit — and an unrecognized one falls through to the full
  alarm rather than inheriting the quiet heading.
- **Both renderers follow it.** A `pinned` rail gets the same block with
  `checkoutLabels.sendExactAmountTitle`, no red, no warning triangle and no
  `role="alert"`, plus `data-or-deposit-risk` for your own CSS. It still states
  the exact amount and still says to pay with one method only — an SPL token
  sent to a Solana address still will not credit the order.
- The per-rail table is now the test, in `tests/react-swap.test.mjs`.

### The payer's receipt is the same panel everywhere

A payer who paid by swap saw the deposit txid with a copy button and an explorer
link, one screen before settling. A payer who paid over Lightning ended on a
64-character payment hash they could not copy with a click. Both builders'
JSDoc called itself the post-settlement panel; the richer one was used
pre-settlement and the plainer one after.

- **The settled panel is now `TransactionDetails`** in both renderers — copy
  buttons, explorer links, and truncation with the full `copyValue` behind it.
  No `decodeLinkUrl` is passed, so the bolt11 still never reaches a third party.
- `createPaymentDataEntries` and React's `<PaymentData>` are **deprecated** and
  still exported: their rows are a strict subset. Nothing breaks.

### Three additions for custom UIs

- **`swapOptionLimitSentence(option, context, { label })`** — the limit on a
  disabled tile as one finished sentence ("To pay with SOL, your cart total must
  be at least $2.43."). A grid that disables a tile has room for a tooltip and
  nowhere to put `createSwapUnavailableModel`'s four parts, and every custom UI
  was otherwise going to write this string itself, differently.
- **`AssetUrlResolver` / `paymentIconPaths`** — above.
- **`swapDepositRisk` / `SwapDepositRisk`** — above.

### Guides

The pattern behind most of the above: the shipped renderers already did the
right thing, and the guide an integrator is handed either stayed silent about it
or said the opposite.

- **`openWallet` is documented as touch-only**, in the headless guide, the
  frontend guide, the API reference and its own JSDoc — with the mechanism
  (`location.assign` on the current window, over a still-polling checkout) and
  the reason `<Checkout>` ships no wallet button. The Material UI recipe drew it
  as the primary action next to a de-emphasised Copy; it now leads with Copy and
  keeps the wallet button behind a touch check.
- **`checkoutLabels` gets a section**, not a bare name in a list of nine. It is
  every payer-facing string the shipped renderers emit, and a custom UI is a
  third renderer.
- **A refunds section**, which did not exist anywhere in the guide tree: the one
  state a refund is possible from, the 409 when it changes under the payer, the
  two-step where `confirm: false` does not touch `/swaps/refunds` at all, the
  twelve provider states, `refund_reason`, and the asymmetry that an
  overpayment is `attention` and not a refund. The `requestSwapRefund` parameter
  list was also missing its required `invoices` argument — code written from the
  guide alone threw at runtime on the payer's first refund.
- **"Progress is a status, not a position"** — why the shipped renderers draw a
  status line and a breadcrumb and no stepper, with the counts (4 `Status`, 6
  `CheckoutPhase`, 12 `SwapProviderState`, mostly outcomes), and the fact that
  `createCheckoutStatusModel` reports a zero-countdown non-terminal phase as
  `expired` so you must read the model's `phase` and never the snapshot's.
- **A method-picker section** promoting the five symbols that explain a disabled
  tile out of the machine-generated "uncovered" block.
- **`<Checkout>`'s `children` render prop is public**, and was previously
  mentioned only in `docs/internal/wrapper-parity.md`. It is the slot for order
  context, which the shipped checkout otherwise never shows — it renders the
  amount, never the order.
- **`<TransactionDetails>` is documented**, including that it mounts on your own
  order page outside `<Checkout>`.
- **`update_all` fires no callbacks**, said out loud in the Rails quickstart,
  with the row-lock alternative for an app that pushes settlement over Action
  Cable. Framed as a choice — conditional `UPDATE` when a job drains the flag,
  row lock plus `update!` when something has to fire on commit — because both
  are idempotent and the axis between them was never named.
- **A network-selection section**, stating as a requirement what both renderers
  already gate on: a group with one option has no network question, so start the
  swap from the tile and let only `options.length > 1` earn a second step.
  Asking anyway on SOL teaches the payer that the network step is ceremony, one
  screen before USDT, where a wrong send is unrecoverable.
  `findSwapGridGroup`, `updateSelectedSwapNetworks` and `wizardNetworkGroupIds`
  move out of the "uncovered" block into it.
- **The deposit values are the payer's to reproduce.** On a token rail the QR
  carries no amount, so the payer types six decimals by hand and a short send
  becomes `refund_required`. `SwapDisplayModel`'s `depositAddress`,
  `depositMemo` and `depositAmount` each owe the payer a labelled row with a
  copy button, and the amount is copied **bare** — `0.032664 SOL` is not
  something a wallet's amount field accepts, which is why the model keeps the
  number and the labels apart.

Examples were rebuilt against the 0.2.4 packages. Only the browser-side
packages changed — `@openreceive/browser`, `@openreceive/elements`,
`@openreceive/react` and `@openreceive/provider-data`; `core`, `node`, the HTTP
adapters and all three gems are byte-identical to 0.2.3 and release in lockstep
only. The live wallet smoke (`npm run test:live`) was NOT run for this release:
it needs a funded NWC connection, and nothing here touches the wallet call path.

The public API surface gained seven names and removed none — five on
`@openreceive/browser/headless` (`swapDepositRisk`, `SwapDepositRisk`,
`swapOptionLimitSentence`, `AssetUrlResolver`, `paymentIconPaths`) and two on
`@openreceive/provider-data` (`warnOnFileAssetUrl`, `AssetUrlResolver`) — so the
diff in `tools/validate/public-api.snapshot.json` is additive throughout.

## 0.2.3 - 2026-08-25

One fix, on the wire: `POST /checkouts` now echoes `payment_methods`.

### The pay-in catalog survives a mint for every client, not just the JS one

0.2.2 fixed the dropped catalog client-side, with `requestCheckout({ previous })`.
That closed it for `@openreceive/browser` callers — the great majority — and
left it open for everyone else. `/checkouts/prepare` and `/payments/check` both
echoed the catalog; `/checkouts` alone did not, so a native mobile client, a
server-to-server integration, or an SDK in another language still hit the
original failure — mint Bitcoin, lose the method list, picker comes back empty —
with no `previous` helper to reach for and nothing in the response to hint at
it. The wire is the contract for those callers, so the catalog belongs on it.

- **HTTP contract 0.4.0 → 0.4.1** (additive response field).
  `CreateCheckoutResponse` requires `payment_methods` alongside `checkout`,
  mirroring `PrepareCheckoutResponse`.
- **Both engines echo it**, amount-aware against the minted attempt's own
  invoice amount, on the re-fetch path as well as the mint path.
- **It costs no extra provider call.** The Node handler serves the echo from
  the same warm per-amount cache `payments/check` already used, so the mint
  warms the catalog and the first status poll reuses it — one provider walk
  between them, asserted in the suite.
- **`@openreceive/browser` reads it** as a sibling of `checkout`, so a mint
  carries the catalog with no `previous` at all.

`requestCheckout({ previous })` is unchanged and still worth passing: it is the
snapshot-**continuity** mechanism, carrying sibling attempts (a live swap beside
the newly minted bolt11) that the mint response knows nothing about, and it
still rescues the catalog from a server older than 0.4.1. What changed is that
the client-side merge is now an optimisation rather than a requirement — which
is what the 0.2.2 notes should have been able to say.

Pinned in both engines: the shared golden vector carries the new key, so an
extra or missing field in either engine fails the run, and a non-empty-catalog
test on each side asserts the echo is amount-aware.

Examples were rebuilt against the 0.2.3 packages. The live wallet smoke
(`npm run test:live`) was NOT run for this release: it needs a funded NWC
connection, and nothing here touches the wallet call path.

## 0.2.2 - 2026-08-25

Fixes for defects found building a real shop against `openreceive-rails` 0.2.1
and `@openreceive/browser` 0.2.1. Four of them stopped a stock Rails
integration outright, in the order an integrator hits them.

### Rails: the quickstart works end to end again

- **The generated migration would not load.** `openreceive:install` wrote
  `class CreateOpenreceiveTables`, but the engine registers an `OpenReceive`
  acronym inflection, so Rails resolved the file name to
  `CreateOpenReceiveTables` and the quickstart's second command died with
  `NameError: uninitialized constant CreateOpenReceiveTables`. Every install
  hit it. The template now declares the class Rails looks for, and a new
  generator test registers that acronym and actually RUNS `db:migrate` against
  in-memory SQLite — asserting the file was created is what missed it.
- **`openreceive-rails` now depends on `nwc-ruby`.** Building the client from
  `NWC_URI` is the engine's DEFAULT path and the only one the quickstart
  describes, so with the single gem the quickstart names, the app booted and
  the first checkout 500'd with `Install nwc-ruby or configure nwc_client.`
  The "deliberately not a hard dependency" rationale still holds for
  `openreceive-server` — a Rack host injects its own client — and it keeps the
  omission; the engine is the exception that comment already named.
  `config.nwc_client` remains the supported override. CI installs the gem and
  a new test drives the real client through the boot preflight path: every
  other Ruby test uses a hand-written fake, which is how the suite stayed green
  against a gem nobody installed.
- **`assets:precompile` no longer fails the image build.** That is a production
  boot by `RAILS_ENV`, but it runs before any wallet secret is mounted — the
  shape of Rails' own generated Dockerfile — so the eager preflight failed the
  BUILD long before the deploy it exists to protect, and the only lever was a
  flag the host had to invent. The engine now detects an asset build (Rails'
  `SECRET_KEY_BASE_DUMMY`, or an `assets:precompile`/`clean`/`clobber` rake
  invocation), skips the preflight, and logs one line saying so. New
  `config.eager_preflight = false` is the explicit lever for any other
  secretless boot; it disables the BOOT check only. A real production boot with
  no `NWC_URI` still fails closed.
- The generated migration's `payment_hash` check constraint reads as ordinary
  Ruby: the adapter branch is hoisted to a local above the call instead of
  being spliced into the middle of the argument list.

### Browser

- **`requestCheckout` takes `previous`.** `POST /checkouts` answers with the
  minted bolt11 alone, not the warmed `payment_methods` catalog, so a headless
  host building its snapshot from that response ERASED the method list its
  picker renders from: the payer selected Bitcoin, changed their mind, and the
  swap options were gone until the next poll. Pass the prepared snapshot and
  the mint is folded into it, keeping the catalog and any sibling attempt. The
  shipped renderers already did this internally and are unchanged.
- **`now` options are unix SECONDS, and say so.** `deriveStatus`,
  `createSwapDisplayModel`, `createCheckoutState` and friends compare `now`
  against `expires_at`; passing `Date.now()` made every invoice read as
  permanently expired with no error and no warning. They are typed
  `UnixSeconds` (exported), documented, and a milliseconds value now throws a
  `RangeError` at the call that made the mistake rather than silently expiring
  the checkout.

Not a defect, checked: the browser package already forwards the page's
`<meta name="csrf-token">` as `X-CSRF-Token` on every body-bearing request, so
`@openreceive/elements` inherits a Rails host's `protect_from_forgery` with no
wiring. Verified in the published 0.2.1 tarball; the host page must render
`csrf_meta_tags`.

### Docs

- The headless guide claimed its curated symbol list could not drift from the
  entry module, and it had: six swap symbols were named while
  `requestSwapRefund`, `getSwapRefundFormError`, `createQrSvg` and `openWallet`
  were not, and `overlaySwapRefundStaging` — which MUST be called if you poll,
  or the next `/swaps/status` tick wipes the payer's staged refund address —
  was absent entirely. Those now have prose, and
  `tools/docs/generate-headless-surface.mjs` fills a generated block with every
  symbol no hand-written section names, so the claim is true and `--check`
  enforces it.
- `requestCheckout({ previous })`, `config.eager_preflight`, the asset-build
  skip, and the `nwc-ruby` dependency are documented in the API reference,
  deploying guide, and Rails quickstart.

Examples were rebuilt against the 0.2.2 packages. The live wallet smoke
(`npm run test:live`) was NOT run for this release: it needs a funded NWC
connection, and nothing here touches the wallet call path.

## 0.2.1 - 2026-08-24

First test publish to NPM and RubyGems

### Second audit sweep

A second full-repo audit fixed 24 correctness bugs, removed 22 trust-model
violations, closed 7 wrapper-parity gaps, and finished the `order_id` →
`reference` rename. The behavior changes worth knowing:

- **Settlement.** A notified `payment_received` now checks pendingness BY HASH
  (`payments.findPendingAttempt`) instead of membership in the oldest-200
  batch, so a notified settlement no longer waits for a backlog to drain.
  A reconcile result that reports `settled` with no `paidAt` is reported as a
  failure instead of skipped silently, and the request-path reconcile pass now
  runs AFTER the body's cheap refusals so an anonymous garbage POST cannot
  claim the gate. Rails exempts unauthenticated `GET /rates` from the pass,
  matching the JS handler.
- **Wallet scans.** A `list_transactions` page whose rows are all unusable now
  fails the scan in both engines rather than reading as an empty wallet — an
  empty-looking scan at expiry+grace closes unpaid attempts. Within a page, a
  row whose PRESENT fields cannot be read (a non-hex `payment_hash`, an
  unparsable amount) is skipped and counted; absent fields still mean absent.
- **Invoice expiry.** A wallet that clamps expiry no longer fails every
  checkout: the ledger stores the wallet's own `expires_at` and logs
  `checkout.invoice_expiry.adjusted`. A caller-supplied `expirySeconds` (only
  the swap path sets one) stays a hard floor, and only when the wallet comes
  in short.
- **Swaps.** Provider transport failures on `/swaps`, `/swaps/status` and
  `/swaps/refunds` map to 502/503 instead of a generic 500. A provider order
  without an expiry fails the create rather than inventing a 10-minute window,
  and a provider amount that is present-but-unparsable throws instead of
  vanishing. When every configured provider fails its catalog fetch, methods
  report `provider_unreachable`, not `provider_unconfigured`. A 429 backoff no
  longer resets when the weight window rolls.
- **Checkout UI.** `startSwap` now quotes before it starts, in the SHARED
  session, so React and the custom element behave identically — an
  out-of-range amount is an accepted-range panel in both, built from one
  `createSwapUnavailableModel`. Expired-mid-swap keeps the wizard in both. The
  refund review gate is explicitly client-side: `refund_nonce` and
  `refund_nonce_expires_at` are gone from the browser wire types (the server
  never sent them), and `SwapDisplayModel` carries `refundAllowed: boolean`.
  A swap deposit QR that cannot encode its amount now throws instead of
  silently degrading to an amount-less payment URI.
- **Renames.** Option types match their factories (`CreateHostOptions`,
  `CreateStackOptions`, `CreateHttpHandlerOptions`, `DefineElementsOptions`,
  …). `@openreceive/browser` exports `createLightningUri` / `createQrSvg` /
  `createQrPngDataUrl` under those names on both entry points, and no longer
  exports the internal `readJsonResponse`. The adapter packages no longer
  re-export the 14 generated `Wire*` body types (still on
  `@openreceive/http`). Ad-hoc app-route console loggers are
  `createAppConsoleLogger` / `createAppBrowserConsoleLogger`, so `Host` names
  only the persistence object.
- **New.** `createStack` takes `onBootFailure`, and a failed boot answers
  `503 WALLET_UNAVAILABLE` in the error contract instead of rethrowing the raw
  cause. `payInAssetNetwork` in `@openreceive/core` owns the
  `pay_in_asset` → network split that four call sites re-derived.

### ORM handles wrap in one call: `knexDb`, `prismaDb`, `typeOrmDb`, `sequelizeDb`

- `@openreceive/http` ships a named `SqlAdapter` factory per ORM whose handle
  `createSqlPayments` cannot accept directly. The parameter types are
  structural (no ORM dependency); `dialect` stays a required argument. The
  guide's copy-paste recipes are gone — and the shipped `prismaDb` fixes a bug
  the Prisma recipe carried: only `^select` statements ran through
  `$queryRawUnsafe`, so an `UPDATE … RETURNING` fulfillment claim (the
  guide's own `onPaid` example) lost its rows and never fulfilled.
- `sequelizeDb` closes the last gap: Sequelize was a first-class scaffold flag
  whose only documented wiring was "open a second `pg` Pool to the same
  database, or hand-roll an adapter". It binds parameters through Sequelize's
  `bind` option and threads the managed transaction into every statement
  inside it — Sequelize carries the transaction on the same instance, so a
  hand-rolled adapter that missed that ran settlement outside the transaction.
- The scaffold's wiring guide no longer prints hand-rolled `SqlAdapter`
  snippets for Prisma/Knex/TypeORM/Sequelize; each section is now the shipped
  factory in one line.
- `npm run test:orms` proves the factories against the real ORMs: knex,
  typeorm, and prisma (7, via its better-sqlite3 driver adapter) each drive
  the payments repository — commit, write-once settlement, reconcile-gate
  CAS — on sqlite. Weekly `orm-adapters` job in `demos.yml`; the ORMs are
  devDependencies only. The no-database-driver gate now checks the root
  workspace manifest on its runtime dependencies (package and example
  manifests stay strict in full) so the lane's sqlite driver can exist at
  dev time.

### The browser's swap requests no longer throw `Illegal invocation`

- Every swap route call (`/swaps`, `/swaps/quote`, `/swaps/status`,
  `/swaps/refunds`) invoked the caller's fetch as a method of its options
  object, rebinding `this` — and `window.fetch`, the default, throws
  `Illegal invocation` for any `this` but the window. The swap flow was
  broken in real browsers across all four wrappers; the e2e swap specs catch
  it now. Checkout and status requests always bare-called a local and were
  unaffected.

### Cross-site requests are refused by the handler; the Rails engine inherits `protect_from_forgery`

- Every body-bearing route now answers `415` for a body that is not
  `application/json` and `403` for a request the browser labels
  `Sec-Fetch-Site: cross-site`, in both engines and before `authorize` runs. A
  cross-site form cannot set a JSON content type, a cross-origin `fetch` that
  does is CORS-preflighted (never answered), and the `Sec-Fetch-Site` gate
  covers the remaining `no-cors` forgery. Golden vectors `11` and `12` pin
  both refusals; vectors may now declare extra request `headers`.
- `OpenReceive::ApplicationController` no longer calls
  `skip_forgery_protection`: the host's `protect_from_forgery` applies to the
  engine's routes as it does to the host's own, and a failed check is the
  shared `403` instead of an opaque `500`. The browser client sends
  `X-CSRF-Token` from `<meta name="csrf-token">` on every request when the
  page renders one (`csrf_meta_tags`), from one shared `requestHeaders`
  helper; a host `headers` value still wins. The Rails demo drops its
  `:null_session` override and runs Rails' default.

### `reference`, not `order_id`: the host's order is not part of the story

- The grouping key OpenReceive stores is now called `reference` everywhere —
  the `openreceive_payments` column, every HTTP request and response body,
  the browser snapshots, the `<Checkout reference>` prop (`route-reference`
  for the element wrappers), `AuthorizeResource.reference`, and the
  settlement passed to `onPaid` / `config.on_paid` (`PaymentSettlement`,
  formerly `OrderSettlement`). It is a string the host chooses — its order
  id, one per payable thing and never reused — that OpenReceive groups
  attempts under and fulfills at most once. Rails hosts recreate the engine tables
  (`bin/rails db:reset` on a development database).
- `loadOrder` + `amountForOrder` collapsed into one hook: `amountFor(reference)`
  returns the trusted price or `null` for a 404 (Rails: `config.amount_for`,
  `nil`). The host is consulted only where a price is minted or quoted; status
  polls and refunds are answered from OpenReceive's own rows. This also fixes
  the Rails engine selecting attempts by the loaded object's `.id` rather than
  the id it was given, which broke hosts whose lookup key was not their
  primary key.
- `openreceive:install` no longer takes `--order-model`; the generated
  initializer names no model. `authorize` defaults to possession of the
  reference and `config.amount_for` is left for you to write (the engine
  refuses to serve checkouts until it is set).
- The fulfillment note rendered into every scaffolded migration, the Rails
  initializer, and the wiring guide now says only what OpenReceive guarantees
  about `onPaid` and what the host must guarantee. Its "optional foreign key"
  recipe is gone, as is every "OpenReceive never reads, locks, or joins your
  order table" paragraph in the docs and source — there is no relationship to
  explain. `npx openreceive scaffold payments` rejects the long-removed
  `--order-model`/`--order-table`/`--order-id-type`/`--skip-foreign-key` flags
  as plain unknown options.

### One subpath under the UI: `@openreceive/browser/headless`

- `@openreceive/browser/internal` is gone. It was public API with a
  discouraging name — 130 values and 46 types that `@openreceive/react`,
  `@openreceive/elements`, and the wrappers imported and nothing documented.
  Those names now live on `./headless`, the one curated, documented surface
  the renderers and headless integrations share; 15 names only tests used are
  no longer exported. `npm run check:example-imports` had nothing left to
  reject and is removed.
- `docs/internal/display-boundary-findings.md` was deleted. Its
  display-boundary rule (formatters throw, display boundaries blank) is
  superseded by the AGENTS.md trust model: our own server, the configured NWC
  wallet, and the configured swap provider are trusted, and a throw in a
  checkout panel is our own API surfacing, not a display-boundary bug class to
  defend against.

### The OpenReceive prefix is gone; the import path is the namespace

- 415 exported and internal names drop the `OpenReceive` / `openReceive`
  prefix: `createOpenReceiveHttpHandler` → `createHttpHandler`,
  `createOpenReceiveHost` → `createHost`, `createOpenReceiveStack` →
  `createStack`, `OpenReceiveHttpError` → `HttpError`,
  `OpenReceiveServiceError` → `ServiceError`, `OpenReceiveDecimalError` →
  `DecimalError`, `openReceiveCheckoutLabels` → `checkoutLabels`,
  `formatOpenReceiveMsats` → `formatMsats`, `OpenReceiveWire*` → `Wire*`, and
  so on, one rule throughout. Kept, each for a reason: `OPENRECEIVE_*`
  constants (they read as config keys) and the custom-element tag names;
  `OpenReceive`, `createOpenReceive`, and `OpenReceiveError` (OpenReceive is
  the noun there, and `Error` is taken); the three mounts `openReceiveExpress`,
  `openReceiveFastify`, `openReceiveNextHandlers`; and `markOpenReceivePaidOnce`
  / `createOpenReceiveCheckoutElementAttributes`, which sit beside an
  unprefixed sibling that means something else. Where the bare name was
  already taken the rename picks a clearer one: `openReceiveRoutes` →
  `checkoutRoutes`, `reconcileOpenReceivePayments` → `reconcileHostPayments`,
  `openReceiveClientIp` → `resolveClientIp`.
- `status` is `deriveStatus` (its only in-tree caller already renamed it on
  import), and `OpenReceiveFiatAmount` — a currency-tagged decimal that is
  fiat OR BTC/SAT — is `MoneyAmount`.

### Fewer exports: what nothing outside the package reaches for

- 51 names leave the public surface because no guide, example, smoke check,
  or other package named them — only tests, which now read the source
  modules directly. `@openreceive/node` lists its public types explicitly
  instead of `export type *`, so its service-internal types
  (`NodeOptions`, `OpenReceiveServiceContext`, `ResolvedCreateAmount`,
  `NormalizedCreateCheckoutRequest`) stay internal. Gone, by package:
  - core: the price-feed tuning constants (`OPENRECEIVE_PRICE_FEED_*`,
    `OPENRECEIVE_*_PRICE_FEED_URL`, `OPENRECEIVE_INVOICE_QUOTE_TTL_SECONDS`,
    `OPENRECEIVE_STATIC_BTC_FIAT_RATES`) — `spec/data/rates/price-sources.json`
    is their contract; the `*_URL_ENV` names stay.
  - node: `normalizeNwcWalletError`, `summarizeWalletCapabilities`, the LSC
    env helpers (`parseLscUri`, `readLscConnectionsFromEnvironment`,
    `createLscSwapProvidersFromEnvironment`, `LSC_ENV_NAMES`,
    `LSC_URI_PROTOCOL`), the log-level helpers and
    `createOpenReceiveConsoleLogger`, `requireNwcFromEnvironment`,
    `SPEND_CAPABILITY_WARNING_DELAY_MS`, `isOpenReceiveSwapTerminalState`.
  - http: `resolveSqlAdapter`, `openReceivePaymentInsert`,
    `openReceiveClientIpBucket`, `OPENRECEIVE_DEFAULT_IP_RATE_LIMIT_PER_HOUR`,
    `OPENRECEIVE_ATTEMPT_REUSE_BUFFER_SECONDS`.
  - browser: the console-logger level helpers and
    `createOpenReceiveBrowserConsoleLogger`.
  - elements: `renderCheckoutCreatingHtml`, `renderOpenReceivePaymentWizardHtml`,
    `wireTransactionDetailsCopy`, `OpenReceiveElementsSwapOption`.
  - react: `useCheckoutResume` and its option/result types (unused,
    undocumented); `CheckoutEventHandlers`.
  - provider-data: `listCryptoRoutes`, `getCryptoRoute`,
    `listDisqualifiedProviders` (no caller anywhere).

### `checkPayment` is gone; `reconcilePayments` is the only wallet-history read

- `service.checkPayment`, `@openreceive/core`'s `checkPayment`, and Ruby
  `Service#check_payment` were a one-hash wrapper around the same
  `list_transactions` walk `reconcilePayments` already runs. The mounted
  `POST /payments/check` route never called them. Check one invoice with
  `reconcilePayments({ attempts: [{ paymentHash, createdAt }] })`. A truncated
  walk omits that hash (retry next pass) instead of throwing
  `WALLET_UNAVAILABLE`.

### The all-in-one options say which mode they are

- `createOpenReceiveStack` and the adapters' all-in-one form take
  `wallet: { nwc } | { service }` and `storage: { db, onPaid, tableName? } |
{ payments, onPaid }` instead of five optional, mutually-constrained
  top-level keys. `onPaid`'s parameter type follows the storage branch, the
  "exactly one of nwc or service" runtime check is gone (the type says so),
  and the cast that once landed a custom repository in db mode is gone with
  it.

### The spec's own response shapes are closed

- `PaymentMethod`, `FiatQuote`, and `PaymentDetails` are named, closed
  component schemas; `PrepareCheckoutResponse`, `Checkout`, and
  `PaymentCheck` reference them instead of `additionalProperties: true`.
  `Swap` and `SwapCheckout` compose an open `SwapBase` and close themselves
  with `unevaluatedProperties: false` (OpenAPI 3.1 is JSON Schema 2020-12),
  replacing the hand-copied field list. The generated wire types follow
  (`OpenReceiveWirePaymentMethod`, `OpenReceiveWireFiatQuote`,
  `OpenReceiveWirePaymentDetails`; every wire type is now closed).

### One status vocabulary; one error vocabulary per layer

- `TransactionSettlementStatus` (`pending | settled | expired | failed`) is
  the base every status extends: `PaymentStatus` adds `not_found`,
  `OpenReceiveAttemptStatus` adds `attention`, the browser's `Status` is
  exactly the base. The relationship is now in the types, not only the prose.
  `TransactionSettlementDetection` is readonly like everything else.
- The host's `authorize()` returning `false` is `403 FORBIDDEN` (was
  `UNAUTHORIZED`, which in NIP-47 means the key has no wallet). The HTTP
  error vocabulary drops `INSUFFICIENT_BALANCE` and `PAYMENT_FAILED` — a
  receive-only library can never send them — and a wallet's own `FORBIDDEN`
  still normalizes to `RESTRICTED`. Both engines and the vectors move
  together; Ruby's `UnauthorizedError` is `ForbiddenError`.

### Maintenance

- `swap.providers` is `swap.provider` + `swap.failoverProviders`: the name
  now says what the code always did — failovers are consulted only when the
  primary throws, never to fill assets it omits.
- `prepareCheckout` takes `PrepareCheckoutOptions` (order id, prefix, fetch,
  headers): the type no longer accepts a `memo` it silently dropped.
- The spend-capability warning no longer pauses boot (the 5-second delay
  defaults to 0; nothing in the repo constructs a wallet client from a
  terminal, so there was no CLI site to keep it). The stack's boot-failure
  line logs the error message, not the object and its raw cause.
- `@openreceive/http` describes itself as framework-neutral over Web
  Request/Response and built on the Node runtime. `openReceivePaymentsIndexName`
  measures identifiers with `.length` (they are ASCII by construction) and
  keeps the digest that makes truncated names unique.

- `fixedfloat.ts` (1,134 lines, nine jobs) is six modules along the seams
  its siblings already used — transport, currencies, orders, quote, field
  readers, and the provider assembly. Move-only: the conformance vectors
  prove it.
- The hand-rolled Keccak-256 in the Ruby gem now has known-answer tests
  (NIST/Keccak digests and the EIP-55 specification addresses).

### `openreceive` is the CLI; the library is `@openreceive/*`

- The unscoped `openreceive` package no longer re-exports the library. It
  ships the `openreceive` command only (`npx openreceive scaffold payments`,
  `npx openreceive doctor`), forwarding to `@openreceive/node/cli`. Its 23
  `openreceive/*` subpaths are gone: import the scoped package you installed
  (`@openreceive/express`, `@openreceive/react`, …). One package per install,
  one package per import, and 646 fewer symbols in the public-API snapshot.

### Compatibility ranges are ranges that run

- `@getalby/sdk` `^8` (was `^7`; v8's one breaking change is requiring Node
  22, already this repo's floor). `@openreceive/next` declares
  `next ^14 || ^15 || ^16` (13 dropped; the adapter uses Web
  Request/Response only). `openreceive-rails` requires Rails `>= 8.0` (7.1
  and 7.2 are past security support and were never run here; 8.1 is what CI
  runs).

### Wallet preflight proves receive-only from the connection's own list

- Receive-only is proved from NIP-47 `get_info.methods` — what this
  connection may call — rather than the kind-13194 info event, which
  advertises the wallet service at large. A receive-only connection on a
  service that also serves spend-capable apps now boots; a connection whose
  own list carries `pay_invoice` is still refused. The event still supplies
  encryption modes, and stands in for the method list only when the client
  exposes no `get_info` (logged as `nwc.info_event.methods_fallback`). Ruby
  already read `get_info` first; both engines now agree.
- `AlbyNwcReceiveClient.close()` waits for an in-flight client construction,
  closes the relay client exactly once, and makes later calls reject.

### Naming: camelCase TypeScript, `Checkout` everywhere

- Server-side TypeScript surfaces are all camelCase now: the `authorize`
  resource carries `orderId`/`paymentHash`, and the rate quote carries
  `btcFiatPrice`/`amountSats`/`amountMsats`/`asOf`/`expiresAt`. The wire
  itself stays snake_case.
- The minted invoice is `Checkout` at every layer: the service type `Checkout`
  (was `CheckoutInvoice`), the generated wire body type `WireCheckout` (was
  `OpenReceiveWireCheckout`; from the OpenAPI document, shipped by
  `@openreceive/http`), and the browser's client-held snapshot type
  `CheckoutSnapshot`.
- The advanced rate-limit hook option is `rateLimitHook` (was `rateLimit`), so
  it reads as what it is and composes with the boolean `rateLimiting`.

### `onPaid` in both host modes (`onSettlement` removed)

- The settlement hook is `onPaid` in BOTH host modes; `onSettlement` no longer
  exists. db mode receives `PaymentSettlement` (was
  `OpenReceiveOrderSettlement`: `reference`, was `orderId`, plus the
  transactional `query`); custom-repository mode receives `SettlementEvent`
  (was `OpenReceiveSettlementEvent`: `paymentHash`/`paidAt`/`details`), with
  write-once still enforced by the library.

### Curated exports and the public-api gate

- `@openreceive/express`, `@openreceive/fastify`, and `@openreceive/next`
  re-export only the curated `@openreceive/http` surface: handler/stack
  factories, the error surface, the notification worker, and the
  options/context/hook types. The generated `Wire*` body types (was
  `OpenReceiveWire*`) and the host-integration internals — the SQL payment
  repository, the reconcile gate, `createHost` (was `createOpenReceiveHost`),
  the rate-limit helpers — live only on `@openreceive/http` (and
  `openreceive/http`).
- The UI wrappers export only the wrapper factories plus props/theme types,
  and `@openreceive/core` no longer exports internal formatting helpers
  (`satsToFiatValue`, `formatBtcFromSats`, …).
- A new `npm run check:public-api` gate pins every public surface in CI.
- `trustProxyIpHeader` (opt-in proxy-set client-IP header for `rateLimiting`)
  now exists on all three adapters.

### Scan topology

- Every scan entry point — the opportunistic request-path pass, the
  notification worker's periodic pass, and `startReconciler` (was
  `startOpenReceiveReconciler`) — claims the durable `openreceive_meta`
  reconcile gate, so all of them share the one NWC scan budget.
  Unauthenticated `GET /rates` never triggers a scan.
- `payments/check` serves `payment_methods` from a 60-second per-amount warm
  cache instead of one provider call per poll.
- Superseded rows are excluded from live-attempt matching, and the 409 create
  conflict no longer leaks the live/supersede vocabulary on the wire ("An
  unpaid checkout for this payment method is already in progress for this
  order.").

### `prefix` is the only URL the browser takes

- `prefix` — the base path the shipped router is mounted at — is now the
  single URL input of `@openreceive/browser`, `@openreceive/react`,
  `@openreceive/elements` and the Vue/Svelte/Angular wrappers. All seven
  routes are derived from it (`/checkouts`, `/checkouts/prepare`,
  `/payments/check`, `/swaps`, `/swaps/quote`, `/swaps/status`,
  `/swaps/refunds`), so create and settle can no longer point at different
  mounts.
- Removed: `checkoutUrl` (both the string and the `(orderId) => string`
  callback) on `prepareCheckout`/`requestCheckout` — pass `prefix`, which is
  now required, not optional.
- Removed: `{orderId}` / `{order_id}` templating in checkout URLs. The order
  id travels in the request body, as it already did for every other route.
- Removed: the `orderUrl` prop (React `<Checkout>`, `useCheckout`,
  `PaymentWizard`) and the matching `order-url` element attribute — pass
  `prefix` instead.
- Removed: `orderUrl={false}` as the polling switch. Use `polling={false}`
  (`polling="false"` on the element), which was already the documented knob.
  Behaviour note: `orderUrl={false}` also cut the payment wizard off from
  `/swaps*`, so it silently disabled swaps; `polling={false}` stops status
  polling only and leaves the swap flow working.

### Frontend

- The fiat/country wing and the crypto method tile are removed: the payment
  method union is `"bitcoin"`, and the swap flow is unchanged behind it.
- `@openreceive/elements` and `@openreceive/react` ship self-contained
  compiled `styles.css` files — a plain `<link rel="stylesheet">` works.
- React snapshot mode polls through the default `/openreceive` prefix like
  create mode; `polling` and `poll-interval-ms` (`pollIntervalMs`) knobs exist
  on the element and every wrapper.

### Schema

- `openreceive_payments` gains a locally clocked `inserted_at` column and
  CHECK constraints, and the install migrations seed the shared
  `schema_version` row in `openreceive_meta`. The per-IP rate-limit budget
  counts on `inserted_at` with a `(client_ip, inserted_at)` index in both
  engines (vector: `rate-limit-window.json`).

### Ruby engine parity

- Truncation-safe reconcile: a wallet-history walk cut short (page cap, pass
  deadline, or a wallet that ignores `offset`) omits undecided hashes instead
  of reporting `not_found`, so a truncated scan can never close a paid attempt
  — pinned by the new cross-language `wallet-scan-truncation.json` vector
  family. Each pass takes the oldest 200 pending attempts
  (`RECONCILE_BATCH_SIZE`).
- Schema-version refusal: the engine refuses to operate a database whose
  stored `schema_version` is newer than the library.
- The generated Rails migration supports MySQL alongside PostgreSQL and
  SQLite.
- Production boot builds the service (and its wallet preflight) eagerly, so a
  bad deploy fails closed instead of surfacing checkout-time 500s. The
  initializer template defaults `config.on_paid` to
  `OpenReceive::LOGGING_ON_PAID`, and the engine warns at every boot until it
  is replaced.
- `rake test` works from each gem directory, and the Ruby suites use glob
  test discovery.

### CI

- Per-push `rails-example` job; `check:public-api` runs per push; wrapper type
  checks (`vue-tsc`, `svelte-check`) and real wrapper mount tests.

### Release

- `npm run release:gem:build` works on prerelease versions. RubyGems rewrites
  an npm-style prerelease through `Gem::Version` (`0.2.0-alpha.0` becomes
  `0.2.0.pre.alpha.0`), so the release script no longer guesses the artifact
  filename from the workspace version — it normalizes through Ruby, builds
  straight into the output directory with `gem build --output`, and compares
  that same normalized version against rubygems.org when checking whether a
  version is already published.

## 0.1.1 - 2026-08-18

OpenReceive is pre-release and has no compatibility or migration commitments.

Version semantics: JS packages and Ruby gems share the workspace version
(0.1.1). The OpenAPI (`spec/openapi`, 0.4.x) and AsyncAPI (0.2.x) documents
version the wire contracts independently, and `docs/manifest.json` versions the
docs index; none of these three track the package release number.

### Opportunistic reconcile (no default long-running process)

- Settlement of abandoned checkouts now piggybacks on OpenReceive API calls:
  every mounted route (JS handler dispatch; Rails engine `around_action`) first
  runs one reconcile pass gated by the restored durable `openreceive_meta`
  key/value/rev table (CAS claim, `transaction_scan_gate`, minimum 2 seconds
  between real wallet scans, stretched 2/6/12s by pending-invoice age). Every
  worker sharing the host database races on the one gate row, so rapid calls
  collapse to one `list_transactions` scan per interval — the gate is the NWC
  scan budget. The awaited pass is time/page bounded (9s timeout, capped
  pages); a failed or timed-out scan warns, never fails the user's request,
  and leaves `claimed_at` so a broken wallet cannot stampede.
- `openreceive_meta` ships in `openReceivePaymentsSchemaSql`, every scaffold
  ORM template, and the Rails install migration — same host database as
  `openreceive_payments`. One migration creates both tables everywhere, and it
  is now named for what it does: `openreceive:install` writes
  `db/migrate/*_create_openreceive_tables.rb` (`CreateOpenreceiveTables`, with
  `--skip-migration` replacing `--skip-payment-migration`), and the JS scaffold
  emits a per-ORM migration: knex `db/migrations/*_create_openreceive_tables.mjs`,
  sequelize and typeorm `*-create-openreceive-tables.{cjs,ts}`, drizzle
  `src/db/openreceive-tables.ts`, prisma `prisma/schema.openreceive.prisma`.
  Custom repositories must implement
  `claimReconcileGate({ now, intervalSeconds })` or pass
  `opportunisticReconcile: false` (Rails: `config.opportunistic_reconcile`);
  construction throws otherwise, like `rateLimiting`.
- `reconcileOpenReceivePayments` / `OpenReceive.reconcile!` now return the
  pass's per-hash check results. `POST /payments/check` consumes the
  request-level pass instead of running its own per-invoice wallet walk: the
  gate winner serves status/`paid_at`/`details` straight from the pass; on
  `gate_busy` (or a hash outside the pending set) the host row serves
  status/`paid_at` with `details` omitted, and row `attention` reads as
  `pending` on the wire. Exactly one gate claim per request.
- No web process starts a settlement timer anymore: `createOpenReceiveStack`
  lost the `reconciler` option, the demos lost their reconciler
  loops/Procfile entries, and the quickstarts no longer tell hosts to schedule
  `OpenReceive::ReconcileJob`. The one optional worker does both listen and
  reconcile: JS `startOpenReceiveNotificationWorker({ service, host })`
  (wired from a host script; there is deliberately no host-aware CLI), Rails
  `bin/rails openreceive:notifications` (now with a built-in periodic pass).
  `startOpenReceiveReconciler`, `ReconcileJob`, and `openreceive:reconcile`
  remain exported one-shot/loop primitives.

### Headless browser surface (`@openreceive/browser/headless`)

- New public, semver-guaranteed subpath for integrations that bring their own
  UI: the checkout lifecycle (state machine, status model, poll fetcher),
  payment-method/wizard models, swap display models, formatters, labels, and
  the styling tokens that are the contract with the shipped stylesheet —
  curated symbol-by-symbol (never `export *`), seeded from what the flagship
  custom-UI rails example actually needs. `CheckoutState` (type) is promoted
  to the main entry; element plumbing (`createOpenReceiveThemeToggleElement`,
  checkout/theme-toggle tag, attribute, and event constants) moved to
  `@openreceive/elements`.
- No file under `examples/` imports any `@openreceive/*/internal` subpath
  anymore; `npm run check:example-imports` (wired into `test:ci:release`)
  fails CI if one comes back. `/internal` remains wrapper-only plumbing with
  no stability guarantee, and the new
  [headless checkout guide](docs/guides/headless-checkout.md) documents the
  two supported integration styles.

### Ruby engine parity

- The Ruby core gem gains the built-in price feed (`OpenReceive::Rates`): a
  static provider and the cached live feed with primary/fallback failover,
  60-second caching, fail-closed windows, and the shared 46-currency list,
  drift-checked against `spec/data/rates/price-sources.json`. The Rails engine
  and Ruby Service default to it when the host injects no provider, matching
  `createOpenReceive`.
- The Ruby server gem gains the production FixedFloat swap provider (signed
  API client, quote/create/status/refund, rates-index math, limits caching,
  weight budgets, primary/backup failover) plus swap-address validation in the
  core gem. Providers auto-build from `LSC_URI_PRIMARY`/`LSC_URI_BACKUP`
  exactly like the Node engine, and `payment_methods` are amount-aware in both
  engines.
- Security: Ruby `payments/check` now whitelists the same public transaction
  fields as the Node engine; the preimage and full invoice never reach the
  payer. A new http-golden vector pins the settled check body in both engines.
- Wire parity: known-path/wrong-method returns 405, unrecognized persistence
  failures return 503 `INTERNAL` retryable, a host-resolved order without an
  amount returns 500, payer input is validated before host hooks run, and the
  rate limiter buckets IPv6 clients by /64 (with IPv4-mapped unwrap) in both
  engines. The OpenAPI document now declares 405/500 on every route.

### Packaging and release

- npm: every public package now carries `publishConfig.access: "public"`, a
  `prepack` build, and full registry metadata (description, keywords, author,
  bugs, engines, sideEffects). The umbrella package no longer exports
  `openreceive/testkit` (the testkit is internal), and the package graph
  validator now rejects public packages with private peer dependencies.
- RubyGems: the gems build again (the core gemspec no longer loads the full
  library), release in lockstep with the workspace version (synced by
  `release:prepare`, enforced by `check:release`), and ship LICENSE and
  per-gem CHANGELOGs. Each gem dir gains a Gemfile and Rakefile; new
  `release:gem:plan/build/publish` scripts and a CI `gem build` on Ruby
  3.2/3.4 cover the RubyGems track, and `release:stamp` dates changelog
  headings at release time.

### Rate limiting

- Opt-in per-IP invoice rate limiting (`rateLimiting` in JS,
  `config.rate_limiting` in Rails): caps invoice creation per client IP per
  rolling hour, counted from the `openreceive_payments` rows the host already
  stores. Counting is repository-backed only (no in-memory fallback) and the
  limit applies only when a new attempt would be minted — re-fetching an
  already-committed attempt is never throttled.
- Schema change: `openreceive_payments` gains a nullable `client_ip` column
  with a `(client_ip, updated_at)` index (Rails: `(client_ip, created_at)` —
  its `created_at` is locally clocked). Over-limit requests return
  `429 RATE_LIMITED` with `retryable: true` and a `Retry-After` header, in
  both engines.

### Library-owned payment attempts

- OpenReceive now owns the `openreceive_payments` logic inside the host's
  existing database. The host passes a database handle (pg Pool/Client,
  `node:sqlite`, better-sqlite3, or a custom `{dialect, query, transaction}`
  adapter); the library owns the schema, per-order commit locking, write-once
  settlement, and the reconciliation state machine. It still never owns orders,
  users, prices, or fulfillment, and never requires a separate database or
  Redis.
- Simplified host contract: `authorize` plus
  `createOpenReceiveHost({ db, loadOrder, amountForOrder, onPaid })`. `onPaid`
  runs inside the settlement transaction, only for the order's first settled
  attempt, with a transactional `query` for the order update or an outbox row.
- Rails mirrors this: an engine-owned `OpenReceivePayment` model,
  `openreceive:install` emitting migration + simplified initializer
  (`authorize`, `load_order`, `amount_for_order`, `on_paid`) + route mount, and
  a shipped `OpenReceive::ReconcileJob` / `openreceive:reconcile` rake task.
- A custom `OpenReceivePaymentRepository` remains as a documented advanced
  escape hatch, not the quickstart.
- `npx openreceive scaffold payments` now emits only a migration/schema file
  for the chosen ORM plus a wiring guide — no more generated repositories,
  mark-paid logic, or host stubs. `openReceivePaymentsSchemaSql(dialect)`
  returns the canonical DDL.

### Attempt state machine and settlement

- Every attempt carries `status`
  (`pending | settled | expired | failed | attention`) plus `status_reason`.
- Only `pending` attempts are reconciled, keeping the batched
  `list_transactions` scan window bounded to roughly the active invoice window;
  expired rows are no longer reconciled forever, and per-invoice lookups are
  still never used.
- Closing an unpaid attempt requires a successful wallet scan at or after
  expiry plus the 900-second grace
  (`OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS`); a local clock alone never
  closes a row. Vectors: `spec/test-vectors/attempt-reconciliation.json`.
- `attention` now requires the wallet's explicit in-flight claim (transaction
  `state`/`transaction_state` of `pending` or `accepted`) after expiry plus
  grace; a post-grace transaction with no finality signal closes as `expired`
  (`no_finality_after_expiry`) instead of flagging every abandoned checkout on
  wallets that never set NIP-47 state fields.
- Settled rows are never overwritten; a duplicate sibling settlement is
  recorded with `status_reason = 'duplicate_settlement'` and never fulfills
  twice. An order has one live payment session with at most one live attempt
  per rail/asset; the host only ever sees unpaid or paid.
- Preimages alone are not settlement authority; every settlement path applies
  the same finality rule (`settled_at` or a settled transaction state).
- Checkout creation now fails closed when the wallet does not honor the
  requested invoice expiry (beyond a small tolerance), so an attempt's
  reconciliation window always matches its real payable window.
- Opt-in NWC-02 notification listeners: Node
  `startOpenReceiveNotificationListener({ service, host })` (over the new
  `service.subscribeWalletNotifications`) and the Rails
  `openreceive:notifications` rake task. NWC notifications are authenticated
  wallet data: a settled `payment_received` payload settles the matching
  pending attempt directly over that channel — under the same finality rule as
  scans (`settled_at` or a settled transaction state; never a preimage alone)
  — with no redundant wallet scan for that invoice. A payload without a
  finality signal or with an unknown payment hash only wakes a bounded
  reconciliation scan, and the poll loop remains the safety net for
  notifications missed while offline. Direct settlement assumes the NWC client
  binds notification decryption to the connection's wallet pubkey (the bundled
  SDK does).
- Removed: `listUnsettledAttempts`, `OpenReceiveHostRepository`, and the
  generated payments-repository/mark-paid/host-stub files.

### Wallet preflight

- NWC preflight now fails closed when the wallet advertises spend methods such
  as `pay_invoice`. Booting anyway requires the explicit
  `allowSpendCapableWallet: true` / `config.allow_spend_capable_wallet` /
  `OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC=true` override.

### HTTP and security

- Mounted routes implement `spec/openapi/openreceive-http.v1.yaml`.
- The host authorizes each request and resolves prices from host-owned order
  data; payer-supplied amounts are rejected.
- OpenReceive mints no authentication, recovery, or refund tokens.
- Receive-only NWC and swap-provider credentials remain server-only and are
  excluded from public APIs and logs.

### Developer experience

- The Node quickstart has one service, one host integration, and one framework
  adapter — and no reconciliation startup call: settlement rides the mounted
  routes through the durable gate.
- Removed superseded API aliases, historical response-shape normalization, and
  repository scratch documents.

### Release posture

- Hosted demo deployment templates and public demo deployment docs remain
  outside this public repository.
- The deterministic internal testkit remains private and non-payable.
- Release gates retain package, cross-language, secret, and bundle checks plus
  workflow safety validation.
