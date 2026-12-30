This is the full file; follow it from Step 0.

# OpenReceive agent directions (Go)

```sh
# READ THIS FIRST: this file is 47 KB and a summary drops required steps. Save it whole, then read it:
curl -fsSL https://openreceive.org/agent-directions/go/full.md -o openreceive-directions.md
# A web fetch gives a summary and a shell cuts long output: read openreceive-directions.md in parts; delete it at the end.
# Skip the download only if you already have all of it: pasted, read from disk or fetched raw.
```

**Step 0 in brief** (Step 0 below has the details):

- Before installing or editing anything, ask the user for a receive-only NWC code. One question per message.
- Next ask for the LSC code. If the user wants stablecoins, USDT, USDC, ETH, SOL or crypto, do not ask yes/no first.
- Offer the file first: the user adds each code to .env and replies saved. Or they paste it in this chat.
- Write a pasted code into .env yourself, as Step 0 says. Never echo it or put it in a shell command.
- Never list the environment (printenv, env), even names. Test one name where the app runs: `[ -n "$NAME" ] && echo set`
- Start the quickstart only once the NWC code is saved, and the LSC code is saved or the user said "Bitcoin only".

These directions describe OpenReceive 0.6.21.

Add OpenReceive to a Go application — the one you are already working in. You
do not need a copy of the OpenReceive source: `go get` brings the module, the
browser checkout is a small download from the GitHub release or an npm package,
and the quickstart is appended to this file in full, so you can do the whole
integration without fetching anything else. Do not reimplement wallet RPC,
settlement, pricing or the routes that `openreceivehttp` serves.

Do not clone the OpenReceive repository into this app, and do not copy the
example programs' tables (`orders` with a random buyer cookie, a one-product
catalog) over tables that already exist. Find this application's order,
product, and user tables — whatever they are actually named — and map the
hooks onto those.

Keep this application's router, templates, authentication, migration tool and
database driver. The handler is an ordinary `http.Handler` for `net/http`, chi,
Gin, Echo or Fiber. `html/template` pages get the `<openreceive-checkout>`
element; only a front end that already has a JavaScript build uses
`@openreceive/react`, `/vue`, `/svelte` or `/angular` instead. Do not add npm to
an app without it. The login this app already has is what `Authorize` checks,
and the database OpenReceive gets is the `*sql.DB` this app already uses.

A program with no web pages (a bot, an API, a terminal) calls the engine
directly and mounts no routes: the quickstart's "Or take payments without the
checkout page".

## What OpenReceive is

A payment library that runs inside YOUR program. It is an `openreceive.Engine`
over the application's own database, and an `http.Handler` mounted under
`/openreceive`. It issues Lightning invoices against a wallet the merchant
already controls, and calls back into your code when one settles. There is no OpenReceive account and no API key, and
OpenReceive never holds the funds — the sats land in the wallet the merchant
connected.

The one required credential is a receive-only NWC code (Nostr Wallet Connect):
a string from the merchant's wallet that can create invoices and read their
status, and cannot spend. A swap provider (an "LSC" code) optionally lets the
payer send USDT, USDC, ETH or SOL instead, converted into that same
Lightning payment. Step 0 collects those credentials from the user; you write
three hooks — `Authorize`, `AmountFor`, `OnPaid`;
OpenReceive supplies invoices, polling, settlement and the checkout UI. It never
owns orders, users, prices, or fulfillment.

## Step 0 — ask for the two codes, one question at a time

Before anything else, check one file: the project's `.env`, if it exists.
`grep -E '^(NWC_URI|LSC_URI_PRIMARY)=.' .env | cut -d= -f1` names the codes
it sets without printing them. Check with that, here and after each write,
not by reading the file, and never print the values. A code that is already
set is not asked for again; if both are set, make sure `.gitignore` covers
`.env` (and `.dockerignore`, made if a Dockerfile copies the app), then skip to step 5
(making the server load the file), then the quickstart.

Otherwise your next action is a question to the user. Do not install packages,
edit the app, write `.env.example`, or search anywhere else before asking
it. Do not read deploy config (compose files, platform secrets), Docker containers, or process environments, and never run
`printenv`. A new shop has neither code yet: hunting for one burns the turn and
can leak other secrets into the transcript.

Two server-only URIs are needed before the quickstart:

- `NWC_URI` — a receive-only Nostr Wallet Connect code,
  `nostr+walletconnect://…`. Required for Bitcoin.
- `LSC_URI_PRIMARY` — a Lightning Swap Connect URI,
  `lightning+swapconnect://…`. Required for USDT, USDC, ETH and SOL. Skip it
  only when the user says they want Bitcoin alone.

Ask one question per message, and offer two ways to answer, the file first:
the user adds `NWC_URI=<your code>` to `.env` in this project and replies
saved, or they paste each code into the chat and you store it.
(`LSC_URI_PRIMARY` for the swap code.) Name the real path and a placeholder,
never a value. On "saved", check by name, make sure git ignores the file, and
go on. Ask once per code: if it is still unset, do not ask again; say which
line in which file is missing, and stop. If you will not take a code pasted in
chat, leave out the second way.

1. **First message — the NWC code, and nothing else.** Ask for it and walk them
   through getting it:

   > To receive payments I need a receive-only wallet code. In Rizful: open
   > the menu, tap NWC Codes, then tap Copy receive-only code
   > (https://openreceive.org/get_a_nwc_code_to_receive_payments). If you would
   > rather run your own wallet, Alby Hub works too: Connections → Add
   > Connection → Read Only. Add the line `NWC_URI=<your code>` to `.env` in
   > this project (make the file if there is none), then reply saved. Or paste
   > the code here and I will store it.

2. **When they save or paste it.** If a paste does not start with
   `nostr+walletconnect://`, ask them to copy the receive-only code again. Otherwise write
   `NWC_URI=<paste>` into the project's `.env` with your file-editing tool,
   creating the file if needed. Never write it with a shell command (`echo`,
   `printf`, a heredoc): the command line shows the code. Make sure
   `.gitignore` covers `.env` (and `.dockerignore`, made if a Dockerfile copies
   the app).
   Never echo the value, commit it, or put it in client code. Reply only that
   it is saved, then ask the next question.
3. **Second message — swaps.** If the user asked for stablecoins, USDT, USDC,
   ETH, SOL, altcoins or "crypto" (as in "Bitcoin and stablecoin payments"),
   this message IS the walkthrough below: send it as it is, and do not ask yes
   or no first. Otherwise ask whether payers should also be able to pay with
   USDT, USDC, ETH or SOL, then give the walkthrough. The walkthrough:

   > Go to https://lightning-swap.com, sign in for API keys, create a key, and
   > copy the whole URI (https://openreceive.org/set_up_swap_provider). Add
   > the line `LSC_URI_PRIMARY=<your code>` to `.env` and reply saved, or
   > paste it here and I will store it. Or say "Bitcoin only" and I will
   > continue without it.

   Mention FixedFloat only if they already use it.
4. **When they save or paste it.** If a paste does not start with
   `lightning+swapconnect://`, ask them to copy it again. Otherwise edit
   `.env` with the file-editing tool again: put the line
   `LSC_URI_PRIMARY=<paste>` under `NWC_URI`. Never append it in a shell
   (`>> .env`): the command line shows the code. Swaps are now on, so build
   the refund route back (the swap non-negotiable below) as part of this
   integration. On a guest shop the payer is known by a cookie: give it a
   `MaxAge` of 30 days, or it ends when the browser closes and takes the refund
   with it. If they chose Bitcoin only, leave `LSC_URI_PRIMARY` unset and skip that route.
5. **Make the program load the file — yourself.** OpenReceive reads no
   environment variable: the program passes `os.Getenv("NWC_URI")` in, and a
   `.env` file on disk is not in the environment. Use what this project already
   loads its settings with. Under Docker Compose, give the service
   `env_file: .env`; under systemd, `EnvironmentFile=`. If the project has
   nothing, call `godotenv.Load()` (`github.com/joho/godotenv`) first in
   `main`. Restart the program after writing the file. Under Compose, recreate
   the container with `docker compose up -d`: `docker compose restart` keeps
   its old environment. Never `source`, `export` or `cat` the file: the codes
   contain `&`, and the shell prints the pieces.

Do not invent placeholder URIs. Start the quickstart only once `NWC_URI` is
saved and `LSC_URI_PRIMARY` is saved or explicitly declined. The quickstart's
`Preflight` call checks the wallet when the program starts: if it reports that
the code can spend, remove `NWC_URI` from `.env` and ask for a receive-only
code again. Never set `AllowSpendCapableWallet` to get past it.

There is no doctor command for Go. `openreceive.New` names a missing table or a
code it cannot read, and `Preflight` names what is wrong with the wallet. Both
print no secret.

### Upgrading an existing install

This is not the opening move of a new integration. When OpenReceive is ALREADY
in `go.mod`, compare its version (`go list -m
github.com/OpenReceive/openreceive/packages/go`) against the release named at
the top of this file and upgrade first, with the checkout's files and npm
packages at the same version.

Only then start the quickstart.

## After the quickstart — hand over, then stop

The quickstart is done when the program starts with the user's code, logs no
OpenReceive error, and this app serves the checkout page for one of its orders.

Check the app the user runs, not a copy you started. If a compose file or
Dockerfile builds it, rebuild it after your last edit
(`docker compose up -d --build`) and open the checkout page on its published
port. A pass on another port says nothing about the shop. To try a route
yourself, POST `{"reference": "<order id>"}` as JSON to
`/openreceive/checkouts/prepare` with the buyer's cookie: it returns the amount
and makes no invoice. A 403 means that `Authorize` does not see the session, a
404 that `AmountFor` does not know the order or the handler is not mounted.

Give the user that checkout link. The browser check in the quickstart's
"Test it" section (payment icons and wallet logos) is theirs: name it in one
line of your closing message, and do not run it yourself.

You cannot pay the invoice: the code is receive-only. Do not pay, settle or
mark an order paid, and do not look for a way to (a wallet control port, a
test endpoint, another wallet). If the user wants a real settlement test, they
pay on that link from their own wallet, and `OnPaid` marks the order paid.

Setup ends here. Your last message starts "Setup is finished" and has at most
five short lines (about 80 characters each), like this:

> Setup is finished. Open <shop url> and click Buy: it opens the checkout.
> It offers Bitcoin, USDT, USDC, ETH and SOL.
> Check that the payment icons and wallet logos show.
> Limits per payer on coin payments are yours to add: https://openreceive.org/guides/rate-limiting#if-you-take-coin-payments

A fifth line is only for something that does not work. Send nothing after it.
Do not list what changed, copy out the quickstart's browser checklist, offer
more work, or end the message on a question.

- The link is to a real unpaid order. Keep that order; do not delete it.
- When this app's orders belong to a session or cookie, the user's browser
  cannot open the order you made. Then the link is the shop's own page:
  "Open <shop url> and click Buy: it opens the checkout." Do not explain order
  ownership or mention your test order.
- Name the methods it offers: Bitcoin, plus USDT, USDC, ETH and SOL when
  `LSC_URI_PRIMARY` is saved. Do not mention minimums, and never say a coin
  will not work or will not be offered.
- The limits line is only for a saved `LSC_URI_*` code. Those limits are their
  app's to add; do not build them.

## Non-negotiables

The quickstart below has the code. These are the rules it cannot state for
itself, and they hold for every integration.

- OpenReceive never owns orders, users, prices, or fulfillment. The section
  below is how those tables sit next to the library — not a second order model,
  and not an ORM relation to `openreceive_payments`.
- Keep `NWC_URI` / `LSC_URI_*` server-only. Never put them in browser code,
  logs, or assets.
- A code pasted into this chat is a supported way to answer.
- Work only in this application. Never read or run anything from another
  project on this machine (its `node_modules`, tools or source), for any
  reason. A browser and Playwright are not part of setup.
- The project's own rules (its `AGENTS.md`, contributing guide) win over these
  directions. If one forbids a step here, such as running migrations, ask the
  owner and wait for the answer. Do not move the step somewhere the rule does not name, such as app startup.
- Restart only this app's server, on the port it already uses: stop the
  process you started, or the one listening on that port, by its pid (or
  restart its Compose service). Never `pkill` or `killall` by name: that
  stops other people's servers too. Start it the way this project already
  does (its README, Procfile, compose file or package script), on its own
  port, not a port you pick.
- Run commands where the app runs. When a compose file builds it, run its
  build, tests and migrations inside that service (`docker compose exec` or
  `run`), and rebuild the image after adding a module. This machine's Go
  version and database path are not the app's.
- To check that the running program sees the codes, start it: `New` refuses an
  empty `WalletURI` by name and never prints a value. Never print the
  environment (`printenv`, `env`, `docker compose config`), even filtered to
  names.
- The host owns the price. `AmountFor` reads it from your own data; reject
  payer-supplied amounts. A donation is no exception: its amount is saved
  by your own route first (Donations, below).
- `Authorize` runs on every request, and `call.Reference` is a CLAIM the payer
  made, not proof. Read this app's session from the `*http.Request`; never trust
  a body field. `engine.Lookup`, `Check`, `Attempts` and the swap methods do not
  check who is asking: do it before you call them from a route of your own.
- `OnPaid` must be idempotent. Its database fulfillment commits once per
  `reference` — your order id, one per thing you fulfill, created before
  checkout, kept across retries, never reused. A fresh id per page load lets one order be paid twice.
- Receive-only NWC is required; a spend-capable code fails closed at boot unless
  explicitly overridden.
- There is NO merchant-initiated refund of a settled Lightning payment, because
  the wallet cannot spend. Swap refunds — a payer reclaiming a deposit that
  never converted — are the only refund OpenReceive performs, and only from the
  `refund_required` provider state. Do not build, promise, or imply a Lightning
  refund path.
- IF YOU TURN SWAPS ON, BUILD THE ROUTE BACK. A deposit that arrives short or
  late becomes `refund_required`, and the payer claims it on a later visit,
  often hours later, after fetching an address from another wallet. So put the
  checkout on the order's own page with `resumable`, and the swap's `payment_hash` saved on your order row (never
  browser storage) by a small route of your own on `openreceive-state`, and
  handed back as `resume-payment-hash` (`resumePaymentHash` in the npm
  packages). Re-picking the coin is no substitute: after about half an hour it mints a NEW deposit address. `Authorize` must
  still know the payer on that visit: on a guest shop, a long-lived random
  cookie (Step 0), never a wallet or swap code.
  https://openreceive.org/guides/swap-refunds.md
- Show the payer WHAT THEY ARE BUYING. Set `Description` beside the price in
  `AmountFor` and both drop-ins render it above the amount. Without it the checkout is a QR and "$1.00" with no sign of what the dollar
  is for.
- Show the payer the transaction record, collapsed behind a caret, on the live
  checkout AND on your own receipt page: a payment hash and a deposit txid are
  their only evidence that they paid you. The drop-ins already render it and
  the `description`, so this costs code only on a custom UI, never a reason to
  replace the drop-in. A receipt page mounts the checkout (below). Build it
  with `createTransactionDetails(...)`, or `renderTransactionDetailsHtml` with
  no bundler (the standalone file has no `createTransactionDetails`, and one
  bad import stops the whole page), and render the caret only when it returns
  rows.
- Make one `Engine` for the whole program and share it: never one per request.
  Mount the handler outside a CSRF middleware that checks a token on every
  POST, or send that token with the element's `csrf-header` attribute. The
  handler refuses a request marked `Sec-Fetch-Site: cross-site` by itself.
  Behind a reverse proxy set `ClientIP`, or `MintLimit` counts the proxy.
- In `OnPaid`, write through `tx` and never through the `*sql.DB`: that is
  another connection, outside the transaction, and with a pool of one it waits
  for itself.
- Run `engine.Run(ctx)` in the program, or `engine.Reconcile(ctx)` from its
  scheduler, so that a payer who closes the page is still delivered.
- HTTP JSON is snake_case (`payment_hash`, `amount_msats`).
- Money is integers or decimal strings: `openreceive.Sats(1000)` or
  `openreceive.Fiat("USD", "12.50")`. Never build either from a `float64`.

## Your tables, not ours

The SQL for this app's database, copied into its own migrations, creates
`openreceive_payments` and `openreceive_meta` in THIS application's database.
Print it with a few lines of Go around `openreceive.Migration(dialect, "", "")`,
or copy it from the module folder that
`go list -m -f '{{.Dir}}' github.com/OpenReceive/openreceive/packages/go` names,
in `migrations/`. That is the whole persistence OpenReceive needs. It does not
replace your orders, users, or products, and you do not join them.

- **Find this app's tables first.** They may be named `Order`, `Invoice`,
  `Booking`, `Product`, `Variant`, `User`, `Account` — anything. Wire the hooks
  to those. Do not generate a parallel `ShopOrder` / `ShopProduct` / `ShopUser`
  stack.
- **The payable row's id is the `reference`.** Create it before checkout, keep
  it across retries, never reuse it. Pass that id to `<Checkout>` /
  `<openreceive-checkout>`. A fresh id per page load lets one order be paid
  twice.
- **Products (or the catalog) are the price authority.** Order creation reads
  live prices into the order (snapshot line items if this app has them).
  `AmountFor` reads only that order — never a payer-supplied amount, never a
  live catalog lookup that could re-price a cart already placed. Return
  `openreceive.Fiat(currency, value)` with a decimal STRING, plus a
  `Description` of what they are buying. Integer cents become a string with
  `fmt.Sprintf("%d.%02d", cents/100, cents%100)`.
- **Donations and pay-what-you-want are fine.** The amount is the payer's
  choice, so it enters through YOUR route, never OpenReceive's: the donate form
  posts it to your own handler, which checks it and saves it on a new donation
  row, made like an order. That row's id is the `reference`, and `AmountFor`
  reads the amount from the row, as it does for an order. Check it in that
  handler: a floor and a cap ($1 and $10,000 unless the owner gave others) and
  at most two decimal places. Refuse an amount outside them with a message;
  never round it. Small amounts may be Lightning-only for some coins: the
  checkout says which coins an amount is too small for.
- **Users own the order; OpenReceive never sees them.** `Authorize` uses the
  same ownership check this app already uses on the order show / pay page. It
  gets the `*http.Request`, with whatever your middleware put in its context.
  `call.Reference` is a claim the payer sent, not proof.
- **The order is unpaid or paid.** Do not copy `pending` / `expired` / `failed`
  / `attention` onto it. Those are attempt statuses on `openreceive_payments`. An
  expired invoice does not cancel the order; a later checkout may mint another
  attempt. The library refuses a new checkout under a reference that already
  settled (409).
- **A paid order's page says it is paid and offers no way to pay.** For its
  receipt, mount the same checkout with no settled handler: for a paid order
  it opens on its receipt and transaction record, never on the payment
  methods. Never read `openreceive_payments` for a receipt: `swap_data` holds
  the swap provider's credentials. Add the settled handler, and any line about
  coming back to pay or for a refund, only while the order is unpaid. When it
  settles on the page, update the page's status line from the
  `openreceive-settled` event on `<openreceive-checkout>`: `OnPaid` has
  already marked the order paid. Keep that checkout mounted: it is the payer's
  receipt.
- **Pass this app's own `*sql.DB`.** Do not add a foreign key or an ORM relation
  from your orders to `openreceive_payments`. `reference` is not unique (many
  attempts per order). Fulfillment is a guarded transition on YOUR order row
  inside `OnPaid` — `UPDATE … WHERE state = 'awaiting_payment'` (or this app's
  equivalent) through `tx`. Database writes only in the hook; emails, jobs, and
  pushes in `AfterPaid` or, to never lose one, from an outbox row.

## If you build your own checkout UI

The drop-ins (`<Checkout>`, `<openreceive-checkout>`) already obey all of this.
This list is the short form of https://openreceive.org/guides/checkout-ux.md, for a
UI built on `@openreceive/browser/headless`. Read that before writing
components.

- Check Bitcoin → Switch payment method → Bitcoin: the grid must hide the
  Lightning invoice, then restore the same bolt11 without another mint.
- `createCheckoutController` is the engine. Do not hand-roll a poll loop.
- `createCheckoutStatusModel` for the status line. Do not draw a
  Cart → Pay → Done stepper. Read the model's `phase`, not the snapshot's.
- `resolveWizardSelection` decides whether to ask "which network?". A tile
  only selects: show the amount with `session.quoteSwap`, and call
  `startSwap` from Continue. Key `selectedAssetByGroup` by group (`USDT`),
  valued by `pay_in_asset` (`USDT_TRON`).
- `createMethodGridDisplay` for tiles, including `limitMessage` so an
  unavailable method says the minimum in the payer's currency.
- `createSwapDisplayModel` → `display.copyRows` for deposits: address, memo,
  and the bare amount each get a copy row. Render `swap.networkWarning*` as
  the model gives it.
- `swap.deposit_amount` is the only amount a payer is told to send. Never put
  a fiat valuation of it (`swap.fee.pay_in_fiat`) next to a stablecoin amount:
  "$50.03" under "50.05 USDC" reads as a typo, and the payer asks which one to
  send. While a swap waits to be paid, show no order total and add no "Total"
  row. Render `display.feeBreakdown` (`youSend`, `fee`, `feePercent`) as
  the model gives it; do not build the rows from `swap.fee`.
- `createCheckoutSession` owns mint and swap start. To start swaps, pass its
  `swap` option (`selection`, `prefix`, `fetch`) together. Without it
  `startSwap` reports through `onError`.
- `createQrSvg` is async. Use `createQrSvgController` so you do not render
  `[object Promise]`.
- `checkoutLabels` for every payer-facing string. Only write copy it lacks.
- `stageSwapRefund` then `confirmSwapRefund` — only the second submits.
  Validate with `getSwapRefundFormError`. Treat `409` as a normal outcome.
- Pass `{ resumable: true }` to `createSwapDisplayModel` when the payer has
  a URL they can come back to, and render `display.refundReturnLabel`.
  Resume helpers (`createGuestCheckoutResume`, `createGuestOrderFetcher`)
  are on `@openreceive/browser`, not `/headless`.
- A refund replaces the deposit panel. On `refund_required` also drop
  "switch payment method".
- No "Open wallet" or "Pay in wallet" button, and no `lightning:` link. Cash
  App cancels an invoice opened from a link and pays the same invoice scanned
  or pasted. Show the QR code and a Copy invoice button.
- Wallet suggestions: `getPaymentWizardRoutes()` +
  `createWizardRouteDisplays`. Lightning only. Logos are data URIs. Tutorial
  images come from `loadPayTutorialImages()` when a tutorial opens (show the
  caption until then), never from an image route or a registry path
  (https://openreceive.org/guides/headless-checkout.md). Pass
  `providerPreviewLimit` and build "show all" from `display.providerCount`,
  or ~37 wallets push the QR off the screen.

## More documentation

Fetch one when the moment comes. Each is raw markdown, so a plain GET is
enough; drop the `.md` for the same page a person would read.

- https://openreceive.org/guides/authorization.md — before you write `Authorize`
- https://openreceive.org/guides/environment-variables.md — every variable, and what is deliberately not one
- https://openreceive.org/guides/storage.md — the payment tables and the attempt state machine
- https://openreceive.org/guides/frontend-checkout.md — the drop-in's props, attributes and slots
- https://openreceive.org/guides/mobile-apps.md — when a mobile app takes the payment: the checkout page it opens, and what the App Store and Google Play allow
- https://openreceive.org/guides/checkout-ux.md — read before building any custom UI
- https://openreceive.org/guides/headless-checkout.md — the controller, the display models, refunds
- https://openreceive.org/guides/provider-registry.md — where the wallet logos and pay
  tutorials come from: inside the JavaScript, nothing to serve. This is the page
  that owns the image rule, not the summary in checkout-ux.md
- https://openreceive.org/guides/automated-swaps.md — only if `LSC_URI_PRIMARY` is set
- https://openreceive.org/guides/swap-refunds.md — the refund flow, and the route back to it. Read it before you turn swaps on
- https://openreceive.org/guides/lightning-swap-connect.md — what an `LSC_URI_*` code actually is
- https://openreceive.org/guides/currencies.md — supported currencies
- https://openreceive.org/guides/price-feeds.md — where the fiat→sats rate comes from, and how to replace it
- https://openreceive.org/guides/host-testing.md — testing your three hooks without a live wallet or provider
- https://openreceive.org/guides/rate-limiting.md — before a public shop goes live
- https://openreceive.org/guides/security.md and https://openreceive.org/guides/deploying.md — before this goes anywhere real
- https://openreceive.org/guides/api-reference.md — every route, option and error code
- https://openreceive.org/guides/custom-checkout-route.md — advanced: replacing the shipped adapter's routes with your own
- https://openreceive.org/guides/react-material-ui-recipe.md — a worked custom UI on a component library
- https://openreceive.org/guides/payment-safety-upgrade.md — coordinated upgrades and reviewed repair of existing attempts
- https://openreceive.org/guides.md — the index, if what you need is not above

Questions, or a problem with the library itself:
https://openreceive.org/contact

---

## The quickstart, in full

Inlined verbatim so this file needs no network access — follow it once Step 0
passes. The page it comes from is https://openreceive.org/guides/quickstart-go.

## Go quickstart

Take Bitcoin payments over Lightning in any Go application: a web shop, an
API, a bot, or a program with no web pages at all. Payments go straight to
your own wallet, and the records stay in the database your application already
has.

A payer can also send **USDT, USDC, SOL or ETH** if you configure a swap
provider. The provider converts the payment to **BTC over Lightning** in your
wallet. Swaps are optional, and the provider decides which assets and networks
are available.

You need Go 1.26 or newer and a `database/sql` connection to SQLite,
PostgreSQL, MySQL 8 or MariaDB.

### Install

```sh
go get github.com/OpenReceive/openreceive/packages/go
```

The package is named `openreceive`, so import it under that name:

```go
import (
	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/openreceivehttp" // the checkout's routes
	"github.com/OpenReceive/openreceive/packages/go/testkit"         // for your tests
)
```

It brings no database driver. Use the one you have. OpenReceive's tests run on
these:

| Database | Tested driver |
| --- | --- |
| PostgreSQL 18 | `github.com/jackc/pgx/v5/stdlib` |
| MySQL 8.4, MariaDB 11.8 | `github.com/go-sql-driver/mysql` |
| SQLite | `modernc.org/sqlite` |

An ORM that sits on `database/sql` hands you the `*sql.DB`: GORM's `db.DB()`,
Bun's `db.DB`, sqlx's `db.DB`. A `pgxpool.Pool` becomes one with
`stdlib.OpenDBFromPool(pool)`.

### Create the two tables

OpenReceive keeps its payment attempts in two tables beside your own,
`openreceive_payments` and `openreceive_meta`. Your migration tool creates
them. Copy the file for your database into your migrations folder:

- `migrations/postgres.sql`
- `migrations/mysql.sql`, also for MariaDB
- `migrations/sqlite.sql`

The same statements come from code, for a program that applies its own:

```go
statements, err := openreceive.Migration(openreceive.Postgres, "", "")
if err != nil {
	return err
}
for _, statement := range statements {
	if _, err := db.ExecContext(ctx, statement); err != nil {
		return err
	}
}
```

Each statement can run again without harm. To undo the migration, drop the two
tables. That deletes the payment records, so do it only when no payment is
open and you no longer need them.

On SQLite, open the database in WAL mode with a busy timeout, and with every
transaction written to disk before it counts:

```go
db, err := sql.Open("sqlite", "file:shop.db?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=busy_timeout(5000)")
```

### Add wallet credentials

```dotenv
NWC_URI=
LSC_URI_PRIMARY=
LSC_URI_BACKUP=
```

1. Get a receive-only NWC code from a compatible wallet
   ([get one here](https://openreceive.org/get_a_nwc_code_to_receive_payments)).
   Put it in `NWC_URI`.
2. Optional: set up a [swap provider](https://openreceive.org/set_up_swap_provider).
   Put its connection string in `LSC_URI_PRIMARY`, and a second one in
   `LSC_URI_BACKUP` if you have one.

Never put these values in browser code. Your app refuses to start if the NWC
code also advertises spend methods such as `pay_invoice`. Create a
receive-only code instead ([Security](https://openreceive.org/guides/security.md)).

They are two kinds of secret. The wallet code can make invoices and read
payments, and cannot spend. The swap code is an account at the provider: it
can place and follow swap orders, and holds none of your money.

The Go module reads no environment variables and no `.env` file. Your program
passes the codes in, from wherever it keeps its secrets.

### Create the engine

Make one `Engine` when the program starts and share it. It is safe for
concurrent use.

```go
func openPayments(ctx context.Context, db *sql.DB) (*openreceive.Engine, error) {
	options := openreceive.Options{
		WalletURI: os.Getenv("NWC_URI"),
		OnPaid:    deliver,
	}
	for _, name := range []string{"LSC_URI_PRIMARY", "LSC_URI_BACKUP"} {
		if uri := os.Getenv(name); uri != "" {
			options.SwapURIs = append(options.SwapURIs, uri)
		}
	}
	engine, err := openreceive.New(ctx, db, options)
	if err != nil {
		return nil, err // a missing table, or a code that cannot be read
	}
	// Ask the wallet now, so that a code that can spend stops the program here
	// and not at a customer's checkout.
	switch _, err := engine.Preflight(ctx); {
	case errors.Is(err, openreceive.ErrWalletUnavailable):
		log.Print("the wallet does not answer yet, checkouts will try again: ", err)
	case err != nil:
		return nil, errors.Join(err, engine.Close())
	}
	return engine, nil
}

// deliver runs inside the transaction that records the payment. PaidAt is a
// time.Time: write paid.PaidAt.Unix() if your column holds Unix seconds.
func deliver(ctx context.Context, tx openreceive.Tx, paid openreceive.Attempt) error {
	_, err := tx.ExecContext(ctx,
		"UPDATE orders SET state = 'paid', paid_at = $1 WHERE id = $2 AND state = 'awaiting_payment'",
		paid.PaidAt, paid.Reference)
	return err
}
```

`New` makes no network call. The database stays yours: the engine never
migrates it, changes its settings or closes it. Prices are in US dollars
unless you list others in `Options.PriceCurrencies`
([Currencies](https://openreceive.org/guides/currencies.md)).

#### Fulfill exactly once

`OnPaid` runs once for each order, and what it writes through `tx` is saved
together with the payment or not at all. If it returns an error, both are
rolled back and a later look tries again.

- **Write only through `tx`, and only to the database.** The order's lock is
  held while it runs. With a pool of one connection, using your `*sql.DB` here
  would wait for itself.
- **Return the error of a failed statement.** Some failures end the whole
  transaction. The engine then refuses every later statement and tries the
  order again.
- **Send emails and webhooks afterwards.** Write an outbox row in `OnPaid` and
  let your own job send it. `Options.AfterPaid` runs after the commit too, but
  a process that stops at that moment never calls it.
- **Keep the `WHERE state = 'awaiting_payment'`.** If an admin or another
  payment processor can also mark the order paid, that condition decides who
  was first.

If a payer pays a second invoice of the same order, the payment is recorded
with `status_reason = 'duplicate_settlement'` and `OnPaid` does not run again.
The money is in your wallet, and the payer may want it back.

#### The reference

Everything is about one `Reference`: a string you choose, up to 200
characters. Use your order's id. Create the order before the checkout, keep the
same id when the payer tries again, and never use it for a second order. Once
a reference is paid, it takes no new invoice (`ErrAlreadyPaid`).

### Show a checkout page

The `openreceivehttp` package serves the routes that OpenReceive's checkout
component talks to, as a standard `http.Handler`:

```go
payments, err := openreceivehttp.New(engine, openreceivehttp.Options{
	// Who may act on this order? The reference comes from the payer's browser
	// and proves nothing: check it against your own session.
	Authorize: func(r *http.Request, call openreceivehttp.Call) (bool, error) {
		user := sessionUser(r) // your own login
		if user == "" {
			return false, nil
		}
		var owner string
		err := db.QueryRowContext(r.Context(), "SELECT user_id FROM orders WHERE id = $1", call.Reference).Scan(&owner)
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		return err == nil && owner == user, err
	},
	// What does it cost? Your order row decides, never the request.
	AmountFor: func(ctx context.Context, reference string) (openreceivehttp.Order, error) {
		var total, title string
		err := db.QueryRowContext(ctx, "SELECT total::text, title FROM orders WHERE id = $1", reference).Scan(&total, &title)
		if errors.Is(err, sql.ErrNoRows) {
			return openreceivehttp.Order{}, openreceive.ErrUnknownReference
		}
		return openreceivehttp.Order{Amount: openreceive.Fiat("USD", total), Description: title}, err
	},
})
if err != nil {
	log.Fatal(err)
}
mux.Handle("/openreceive/", payments)
```

The amount is a decimal string, such as `"12.50"`, or whole satoshis with
`openreceive.Sats(20_000)`. Never build it from a `float64`. `Description` is
what the payer is buying: the checkout and the payer's wallet show it.

The handler reads the whole request path, so it fits every router that can
mount an `http.Handler`:

| Router | Mount |
| --- | --- |
| `net/http` | `mux.Handle("/openreceive/", payments)` |
| chi | `router.Mount("/openreceive", payments)` |
| Gin | `router.Any("/openreceive/*path", gin.WrapH(payments))` |
| Echo | `e.Any("/openreceive/*", echo.WrapHandler(payments))` |
| Fiber | `app.All("/openreceive/*", adaptor.HTTPHandler(payments))` |

Set `Options.Prefix` to mount it elsewhere, or to `"/"` when your router takes
the prefix off.

The routes need no CSRF token. They accept only JSON and refuse a request that
a browser marks as coming from another site. If your router checks a token on
every POST, send it with the element's `csrf-header` attribute
([Frontend checkout](https://openreceive.org/guides/frontend-checkout.md)). A request can wait for the wallet
for some seconds, so leave `http.Server.WriteTimeout` unset or give it at least
60 seconds.

#### Put the checkout on the order's page

**With `html/template`:** every
[GitHub release](https://github.com/OpenReceive/openreceive/releases) has a
`standalone-checkout-<version>.tar.gz` with one script and one stylesheet.
Unpack it into a folder of your app. The files sit in one top folder inside the
tarball, and `--strip-components=1` leaves it out:

```sh
mkdir -p openreceive-checkout
curl -fsSL https://github.com/OpenReceive/openreceive/releases/download/v<version>/standalone-checkout-<version>.tar.gz \
  | tar -xz --strip-components=1 -C openreceive-checkout
```

Then serve that folder:

```go
mux.Handle("GET /openreceive-checkout/",
	http.StripPrefix("/openreceive-checkout/", http.FileServer(http.Dir("openreceive-checkout"))))
```

```html
<link rel="stylesheet" href="/openreceive-checkout/openreceive-checkout.css">
<script type="module" src="/openreceive-checkout/openreceive-checkout.js"></script>

<openreceive-checkout reference="{{.Order.ID}}" prefix="/openreceive" resumable></openreceive-checkout>
```

**With a JavaScript build:** use `@openreceive/react`, `/vue`, `/svelte`,
`/angular` or `/elements` from npm, with the same `reference` and `prefix`
([Frontend checkout](https://openreceive.org/guides/frontend-checkout.md)).

The checkout makes the invoice, shows the QR code and changes to a receipt when
the payment arrives. It fires `openreceive-settled` for your own page. Give the
order a page of its own, so that a payer can reload it or come back to it. When
the order is paid, that page should say so.

Everything the checkout draws is inside the script. If your
Content-Security-Policy limits `img-src`, allow `data:`.

**With swaps on**, a deposit that arrives late or with the wrong amount is
refunded on a later visit, perhaps hours later or from another browser. Keep
the swap's payment hash on your order, in a column that is empty until a swap
starts, and give it back to the checkout:

```html
<openreceive-checkout id="checkout" reference="{{.Order.ID}}" prefix="/openreceive"
  resumable resume-payment-hash="{{.Order.SwapPaymentHash}}"></openreceive-checkout>
<script type="module">
  const checkout = document.getElementById("checkout");
  let saved = checkout.getAttribute("resume-payment-hash");
  checkout.addEventListener("openreceive-state", ({ detail: { state } }) => {
    if (state.rail !== "swap" || !state.payment_hash || state.payment_hash === saved) return;
    saved = state.payment_hash;
    const body = new URLSearchParams({ payment_hash: saved });
    fetch(`/orders/${checkout.getAttribute("reference")}/swap`, { method: "POST", body });
  });
</script>
```

```go
mux.HandleFunc("POST /orders/{id}/swap", func(w http.ResponseWriter, r *http.Request) {
	id, hash := r.PathValue("id"), r.FormValue("payment_hash")
	// The payment has to be one of this order's.
	if _, err := engine.Lookup(r.Context(), id, hash); err != nil {
		http.Error(w, "unknown payment", openreceive.AsError(err).Status)
		return
	}
	// The WHERE clause checks who is asking.
	if _, err := db.ExecContext(r.Context(),
		"UPDATE orders SET swap_payment_hash = $1 WHERE id = $2 AND user_id = $3", hash, id, sessionUser(r)); err != nil {
		http.Error(w, "try again", http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
})
```

A visitor without a login needs a cookie that outlives the browser, such as
one with a `MaxAge` of 30 days. → [Swap refunds](https://openreceive.org/guides/swap-refunds.md)

### Or take payments without the checkout page

A bot, a terminal, a game or an API can call the engine directly and needs none
of the routes above:

```go
checkout, err := engine.IssueLightning(ctx, openreceive.LightningRequest{
	Reference:   order.ID,
	Amount:      openreceive.Fiat("USD", "12.50"),
	Description: "Two coffees",
})
switch {
case errors.Is(err, openreceive.ErrAlreadyPaid):
	// deliver it, or show the receipt
case err != nil:
	known := openreceive.AsError(err)
	fmt.Println(known.Message, known.Retryable) // safe to show; whether to try again
default:
	// Show it as a QR code and as text to copy.
	fmt.Println(checkout.Bolt11, "until", checkout.ExpiresAt)
}
```

The invoice is in your database before you get it. Asking again returns the
same one until it is about to expire, so an order never has two open Lightning
invoices. An unpaid invoice made for another price is `ErrAmountChanged`.

To see whether an order is paid:

- `engine.Check(ctx, reference, paymentHash)` looks at the wallet if it is time
  to, and then reads your database. A page that waits calls this.
- `engine.Lookup(ctx, reference, paymentHash)` reads the database alone.
- `engine.Attempts(ctx, reference)` lists every attempt of the order.

None of them checks who is asking. Do that first, with your own session.

Swaps work the same way: `PaymentMethods` lists what a payer can send,
`CreateSwap` returns the deposit address and the exact amount, `SwapStatus`
follows it, and `RefundSwap` asks for a deposit back. Show `DepositAmount` as
the only amount to send. `ProviderState: "completed"` is not a payment: an
order is paid when its `Status` is `Settled`.

### Find payments when nobody is looking

A payer can pay and close the page. The handler and `engine.Check` find that
payment at the next visit from anyone, which on a quiet site can be hours
later. Run one of these so that the order does not wait:

**A worker**, for a process that keeps running. It listens to the wallet, so an
order is paid within about a second:

```go
worker := make(chan error, 1)
go func() { worker <- engine.Run(ctx) }()
// … serve until ctx ends …
err := <-worker
```

`Run` returns `nil` when `ctx` ends. Any number of processes can run it over
one database.

**A job every minute**, from cron or your own scheduler:

```go
pass, err := engine.Reconcile(ctx) // an error means: nothing was lost, run it again
```

Both are safe beside each other and beside the routes: a lock in the database
lets one look at the wallet happen at a time. When no payment is awaited,
nothing is sent to the wallet.

A restart loses nothing. After it, the next look finds what was paid in the
meantime. Call `engine.Close()` before you close the database: it stops `Run`
and waits for calls in progress.

### Limits per visitor

A public shop can cap new invoices for each address:

```go
options.MintLimit = openreceive.MintLimit{PerHour: 60}
```

The handler counts the address of the connection. Behind a proxy that is the
proxy, so read the header your own proxy sets:

```go
openreceivehttp.Options{
	ClientIP: func(r *http.Request) string { return r.Header.Get("X-Real-IP") },
	// …
}
```

Use only a header that your proxy overwrites, or a payer can choose their own
address. A limit per user or per order is yours to add in
`openreceivehttp.Options.RateLimit`, or in `LightningRequest.BeforeMint`.
→ [Rate limiting](https://openreceive.org/guides/rate-limiting.md)

### Errors and logs

Every method returns an `*openreceive.Error`. `Message` is safe for a payer.
`Detail()` is for your log: it can hold the wallet's or the database's own
words, with the codes taken out. Use `errors.Is` with the `Err…` values, or
just read `Retryable`.

The engine and the handler log to `Options.Logger`, or to `slog.Default()`.
They never log a wallet code, a swap code or an invoice.

### Things an operator should know

- **`attention`** is a payment that the wallet still calls in flight long after
  its invoice expired. A payer does not see that status. List them with
  `SELECT reference, payment_hash FROM openreceive_payments WHERE status = 'attention'`
  and look the payment hash up in the wallet.
- **A payment after the end.** An unpaid attempt is closed 15 minutes after its
  invoice expired, once the wallet's history shows no payment, and is not
  looked at again. If the wallet does show a later payment for it, or for an
  `attention` one, open it again. The next look records it and runs `OnPaid`,
  and only if the wallet says that it was paid:

  ```sql
  UPDATE openreceive_payments
  SET status = 'pending', status_reason = 'operator_requeued'
  WHERE payment_hash = '…' AND status IN ('expired', 'attention');
  ```

- **Changing the wallet.** OpenReceive watches the wallet whose code it has
  now. An invoice made before the change still pays the old one, and nobody
  sees that payment. So change wallets when no checkout is open. A new code for
  the same wallet changes nothing
  ([When you change wallets](https://openreceive.org/guides/deploying.md#when-you-change-wallets)).
- **One wallet and one engine for each pair of tables.** Do not let another
  language's OpenReceive engine write to the same tables. Use
  `Options.PaymentsTable` and `Options.MetaTable` for a second set.
- **Upgrades.** A release that changes the tables says so in the
  changelog. An engine refuses to start on tables that a
  newer release wrote (`ErrSchemaTooNew`), so run a newer migration only when
  you will not go back to the older program.

### Test it

The `testkit` package has a wallet, a swap provider and a clock that need no
network. Your real `OnPaid` runs:

```go
clock := testkit.NewClock(time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC))
wallet := testkit.NewWallet(clock.Now)
engine, err := openreceive.New(ctx, db, openreceive.Options{
	Wallet: wallet, PriceSource: testkit.Prices{}, Clock: clock.Now, OnPaid: deliver,
})
// …
checkout, err := engine.IssueLightning(ctx, request)
err = wallet.Settle(checkout.PaymentHash) // the payer pays
_, err = engine.Reconcile(ctx)            // deliver runs
```

→ [Testing your integration](https://openreceive.org/guides/host-testing.md#inject-a-fake-wallet-client-go)

Then try the real thing. Start your app with your code, open an order's page,
and check that the payment icons and wallet logos show. To see an order become
paid, pay a small one from your own wallet.

Two complete programs are in
`packages/go/examples`: a shop with the
checkout page, and one that uses the engine directly. Both run with a pretend
wallet when `NWC_URI` is not set.
