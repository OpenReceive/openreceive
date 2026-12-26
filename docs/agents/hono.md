This is the full file; follow it from Step 0.

# OpenReceive agent directions (Hono)

```sh
# READ THIS FIRST: this file is 50 KB and a summary drops required steps. Save it whole, then read it:
curl -fsSL https://openreceive.org/agent-directions/hono/full.md -o openreceive-directions.md
# A web fetch gives a summary and a shell cuts long output: read openreceive-directions.md in parts; delete it at the end.
# Skip the download only if you already have all of it: pasted, read from disk or fetched raw.
```

**Step 0 in brief** (Step 0 below has the details):

- Before installing or editing anything, ask the user for a receive-only NWC code. One question per message.
- Next ask for the LSC code. If the user wants stablecoins, USDT, USDC, ETH, SOL or crypto, do not ask yes/no first.
- Offer the file first: the user adds each code to .env and replies saved. Or they paste it in this chat.
- Write a pasted code into .env yourself, as Step 0 says. Never echo it or put it in a shell command.
- Do not suggest rotating or revoking a code because it was pasted here.
- Start the quickstart only once the NWC code is saved, and the LSC code is saved or the user said "Bitcoin only".

These directions describe OpenReceive 0.6.15.

Add OpenReceive to a Hono application — the app you are already working in, on
Node, Bun, Deno or Cloudflare Workers. You do not need a copy of the
OpenReceive source: the packages are on npm, and the quickstart is appended to
this file in full, so you can do the whole integration without fetching
anything. Prefer the published packages and the routes the middleware serves —
do not reimplement wallet RPC, settlement, or pricing.

Do not clone the OpenReceive repository into this app, and do not copy a demo's
models (`ShopOrder`, a signed-cookie visitor, an in-memory catalog) over tables
that already exist. Find this application's order, product, and user models —
whatever they are actually named — and map the three hooks onto those.

Keep this application's frontend framework, authentication and database. Pick
the UI package that matches the frontend that is already here
(`@openreceive/react`, `/vue`, `/svelte`, `/angular`, or `/elements` for
plain HTML) — do not add React to a Vue app. Reuse the app's existing
session/auth in `authorize` and its existing database handle in `storage.db`.

## What OpenReceive is

A payment library that runs inside YOUR server. It mounts as Hono middleware
(`@openreceive/hono`, `app.use("/openreceive/*", …)`) that serves its HTTP
routes inside the application you are editing, issues Lightning invoices
against a wallet the merchant already controls, and calls back into your code
when one settles. There is no OpenReceive account and no API key, and
OpenReceive never holds the funds — the sats land in the wallet the merchant
connected.

The one required credential is a receive-only NWC code (Nostr Wallet Connect):
a string from the merchant's wallet that can create invoices and read their
status, and cannot spend. A swap provider (an "LSC" code) optionally lets the
payer send USDT, USDC, ETH or SOL instead, converted into that same
Lightning payment. Step 0 collects those credentials from the user; you write three hooks — `authorize`, `amountFor`,
`onPaid`;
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
   `nostr+walletconnect://`,
   ask them to copy the receive-only code again. Otherwise write
   `NWC_URI=<paste>` into the project's `.env` with your file-editing tool,
   creating the file if needed. Never write it with a shell command (`echo`,
   `printf`, a heredoc, `python -c`): the command line shows the code. Make
   sure `.gitignore` covers `.env` (and `.dockerignore`, made if a Dockerfile copies the app).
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
   integration. A guest shop also needs a secret to sign the payer's
   long-lived cookie: if `.env` sets no `SESSION_SECRET` (check by name), add
   one in a separate command, with no code in it:
   `printf '\nSESSION_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env`. That
   makes it in the shell and never shows it. An app that already signs its
   cookies keeps its own secret. If they chose Bitcoin only, leave
   `LSC_URI_PRIMARY` unset and skip that route.
5. **Make the server load the file — yourself.** OpenReceive reads
   `process.env`, and a `.env` file on disk is not in it. On Node, put
   `import "dotenv/config";` at the top of the server entry, as the quickstart
   does. Bun loads `.env` itself; Deno needs `--env-file` in the app's own
   start command. On Cloudflare Workers, `wrangler dev` reads `.env`, or
   `.dev.vars` when the project has one: write the codes there instead. For
   production, the user sets them as Worker secrets: name
   `npx wrangler secret put NWC_URI` (and `LSC_URI_PRIMARY`) in one line of
   your closing message for them to run, and do not run it yourself. When the
   app is started with Docker Compose, give the service
   `env_file: .env`. Restart the server after writing the file.
   Under Compose, recreate the container with `docker compose up -d`:
   `docker compose restart` keeps its old environment.

Do not invent placeholder URIs. Start the quickstart only once `NWC_URI` is
saved and `LSC_URI_PRIMARY` is saved or explicitly declined. The first boot
runs the receive-only preflight: if it reports spend methods such as
`pay_invoice`, remove `NWC_URI` from `.env` and ask for a receive-only code
again. Never set the spend-capable override to get past it.

### Upgrading an existing install

This is not the opening move of a new integration. When OpenReceive is ALREADY
installed here, `npx openreceive doctor` reports every credential as set/unset
(never the value) and probes the wallet. Check the installed
`@openreceive/node` and `@openreceive/browser` against the release named at the
top of this file: the headless display models below do not exist in older
versions, and the first tile click throws with nothing saying why. Upgrade
first.

Only then start the quickstart.

## After the quickstart — hand over, then stop

The quickstart is done when
`npx openreceive doctor --db <file-or-url> --url <app url>` is clean and this
app serves the checkout page for one of its orders. Doctor names any failed
check and exits nonzero; fix it before going on.
Doctor reads `.env` itself. Never source it into a shell: the `&` in a
code splits the value and prints the pieces.

Check the app the user runs, not a copy you started. If a compose file or
Dockerfile builds it, rebuild it after your last edit
(`docker compose up -d --build`), run doctor inside that service, and open the
checkout page on its published port. A pass in your own virtualenv, or on
another port, says nothing about the shop. In the service, let its own shell
fill in the database address, so nothing prints it:
`sh -c 'npx openreceive doctor --db "$DATABASE_URL" --url <app url>'`. To try
a route yourself, POST `{"reference": "<order id>"}` as JSON to
`/openreceive/checkouts/prepare` with the buyer's cookie: it returns the
amount and makes no invoice.

Give the user that checkout link. The browser check in the quickstart's step 6
(payment-method icons, wallet logos, a pay tutorial) is theirs: name it in one
line of your closing message, and do not run it yourself.

You cannot pay the invoice: the code is receive-only. Do not pay, settle or
mark an order paid, and do not look for a way to (a wallet control port, a
test endpoint, another wallet). If the user wants a real settlement test, they
pay on that link from their own wallet, and `onPaid` marks the order paid.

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
  and not a Prisma/Drizzle relation to `openreceive_payments`.
- Keep `NWC_URI` / `LSC_URI_*` server-only. Never put them in browser code,
  logs, or assets.
- Do not suggest rotating, revoking or replacing a code because it was pasted
  into this chat; a paste is a supported way to answer.
- Work only in this application. Never read or run anything from another
  project on this machine (its `node_modules`, tools or source), for any
  reason. A browser and Playwright are not part of setup.
- The project's own rules (its `AGENTS.md`, contributing guide) win over these
  directions. If one forbids a step here, such as running migrations, ask the
  owner and wait for the answer, even if doctor cannot pass yet. Do not move
  the step somewhere the rule does not name, such as app startup.
- Restart only this app's server, on the port it already uses: stop the
  process you started, or the one listening on that port, by its pid (or
  restart its Compose service). Never `pkill` or `killall` by name: that
  stops other people's servers too. Start it the way this project already
  does (its README, Procfile, compose file or package script), on its own
  port, not a port you pick.
- Run commands where the app runs. When a compose file builds it, run its
  package manager, generators, migrations and doctor inside that service
  (`docker compose exec` or `run`), and rebuild the image after adding a
  package. This machine's language version and database path are not the
  app's.
- To check that the running app sees the codes, run doctor: it reports each
  one as present or missing and never prints a value. Never print the
  environment (`printenv`, `env`, `docker compose config`), even filtered to
  names.
- The host owns the price. `amountFor` reads it from your own data; reject
  payer-supplied amounts. A donation is no exception: its amount is saved
  by your own route first (Donations, below).
- `authorize` runs on every request, and the `resource` it receives is a CLAIM
  the payer made, not proof. Read a framework session; never trust a body field.
- `onPaid` must be idempotent. Its database fulfillment commits once per `reference` — your order id, one
  per thing you fulfill, created before checkout, kept across retries, never
  reused. A fresh id per page load lets one order be paid twice.
- Receive-only NWC is required; a spend-capable code fails closed at boot unless
  explicitly overridden.
- There is NO merchant-initiated refund of a settled Lightning payment, because
  the wallet cannot spend. Swap refunds — a payer reclaiming a deposit that
  never converted — are the only refund OpenReceive performs, and only from the
  `refund_required` provider state. Do not build, promise, or imply a Lightning
  refund path.
- IF YOU TURN SWAPS ON, BUILD THE ROUTE BACK. A deposit that arrives short or
  late becomes `refund_required`, and the payer claims it on a later visit,
  often hours later, after fetching an address from another wallet. The
  quickstart below has the code: the checkout on the order's own page with
  `resumable`, and the swap's `payment_hash` saved on your order row (never
  browser storage) and handed back as `resumePaymentHash`
  (`resume-payment-hash` on the element). Re-picking the coin is no substitute:
  after about half an hour it mints a NEW deposit address. `authorize` must
  still know the payer on that visit: on a guest shop, a long-lived cookie
  signed with the app's own secret (Step 0), never a wallet or swap code.
  https://openreceive.org/guides/swap-refunds.md
- Show the payer WHAT THEY ARE BUYING. Return an optional `description` beside
  the price from `amountFor` and both drop-ins render it above the amount.
  Without it the checkout is a QR and "$1.00" with no sign of what the dollar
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
- Mount the middleware with `app.use("/openreceive/*", openReceiveHono({ … }))`,
  after the app's session or auth middleware. Its `prefix` is the full path:
  inside `app.route("/api", …)` or `basePath("/api")`, pass
  `prefix: "/api/openreceive"`. Do not add a body parser. `rateLimiting` needs
  the client IP named: `trustProxyIpHeader: true` behind a reverse proxy,
  `"cf-connecting-ip"` on Cloudflare, or `rateLimiting.ip` with `getConnInfo`
  on a server the payers reach directly. On Cloudflare Workers use the
  per-request form, `openReceiveHono((c) => ({ … }))`, with the pool opened and
  closed in the app's own middleware, as the quickstart shows: a stack or a
  pool kept in module scope hangs on the next request.
- HTTP JSON is snake_case; TypeScript APIs are camelCase.
- Money is integers or decimal strings — never binary floats.

## Your tables, not ours

`npx openreceive scaffold payments` emits `openreceive_payments` and
`openreceive_meta` for THIS application's database. That is the whole
persistence OpenReceive needs. It does not replace your orders, users, or
products, and you do not join them.

- **Find this app's models first.** They may be named `Order`, `Invoice`,
  `Booking`, `Product`, `Variant`, `User`, `Account` — anything. Wire the hooks
  to those. Do not generate a parallel `ShopOrder` / `ShopProduct` / `ShopUser`
  stack.
- **The payable row's id is the `reference`.** Create it before checkout, keep
  it across retries, never reuse it. Pass that id to `<Checkout>` /
  `<openreceive-checkout>`. A fresh id per page load lets one order be paid
  twice.
- **Products (or the catalog) are the price authority.** Order creation reads
  live prices into the order (snapshot line items if this app has them).
  `amountFor` reads only that order — never a payer-supplied amount, never a
  live catalog lookup that could re-price a cart already placed. Return
  `{ currency, value }` as a decimal STRING, plus a `description` of what they
  are buying.
- **Donations and pay-what-you-want are fine.** The amount is the payer's
  choice, so it enters through YOUR route, never OpenReceive's: the donate form
  posts it to your own handler, which checks it and saves it on a new donation
  row, made like an order. That row's id is the `reference`, and `amountFor`
  reads the amount from the row, as it does for an order. Check it in that
  handler: a floor and a cap ($1 and $10,000 unless the owner gave others) and
  at most two decimal places. Refuse an amount outside them with a message;
  never round it. Small amounts may be Lightning-only for some coins: the
  checkout says which coins an amount is too small for.
- **Users own the order; OpenReceive never sees them.** `authorize` uses the
  same ownership check this app already uses on the order show / pay page —
  `sessions.currentUser(native)`, a cookie, whatever it is. Pass `native` (the
  Hono Context) to this app's own session helpers: what its auth middleware
  set with `c.set()` is `native.get(…)`, and a cookie is Hono's
  `getCookie(native, …)`. Never pass `request`: that one is the bare Web
  Request, a helper written for the Context finds nothing on it, and every
  payer gets a 403.
  `resource.reference` is a claim the payer sent, not proof.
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
  settles on the page, update the page's status line from `onSettled` on
  `<Checkout>`, or the `openreceive-settled` event on
  `<openreceive-checkout>`: `onPaid` has already marked the order paid. Keep
  that checkout mounted: it is the payer's receipt.
- **Pass this app's `db` handle.** Do not add a Prisma/Drizzle relation from
  Order to `openreceive_payments`, and do not implement `PaymentRepository`
  unless no supported handle can reach this database. `reference` is not unique
  (many attempts per order). Fulfillment is a guarded transition on YOUR order
  row inside `onPaid` — `UPDATE … WHERE state = 'awaiting_payment'` (or this
  app's equivalent) through the `query` the library hands you, on that same
  settlement transaction, not a second connection from your ORM. Database writes
  only in the hook; emails, jobs, and pushes after commit. Placeholder style is
  the dialect you declared: `?` on sqlite and mysql, `$1` on postgres.

### If the database is Supabase

Supabase is Postgres, so the tables above go there like any others. Three
things differ; https://openreceive.org/guides/supabase.md has each in full.

- Connect through its transaction pooler (port `6543`, user
  `postgres.<project-ref>`). Run migrations through the session pooler
  (port `5432` on the same host).
- Verify Supabase's certificate authority: delete `sslmode` from the URL and
  give `pg` `ssl: { ca }`, the text of the project's `prod-ca-2021.crt` (an
  environment variable such as `SUPABASE_CA_CERT`; it is not a secret). Never
  `rejectUnauthorized: false`.
- After the migration, close both tables to Supabase's Data API, or anyone
  with the project's anon key can read `swap_data`:

  ```sql
  alter table openreceive_payments enable row level security;
  alter table openreceive_meta enable row level security;
  revoke all on table openreceive_payments, openreceive_meta from anon, authenticated;
  ```

`npx openreceive scaffold payments --supabase` writes the HTTPS-API route for a
TanStack Start app on Cloudflare Workers. A Hono app uses the connection above,
on Workers too, through the transaction pooler.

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
  send. The one fiat figure on a USDT/USDC deposit panel is the cart total
  (`payout_fiat`); express "you send" and the fee in the token. Use
  `createSwapFeeBreakdown(fee, swap)` — with the swap, not the fee alone — and
  it applies this for you; SOL and ETH keep a fiat breakdown.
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

- https://openreceive.org/guides/authorization.md — before you write `authorize`
- https://openreceive.org/guides/environment-variables.md — every variable, and what is deliberately not one
- https://openreceive.org/guides/storage.md — the payment tables and the attempt state machine
- https://openreceive.org/guides/supabase.md — when the database is Supabase: its pooler, its certificate, and locking the tables away from its Data API
- https://openreceive.org/guides/serverless.md — when the app runs serverless (Netlify, AWS Lambda, Cloud Run, Google AI Studio): pooled database URLs, timeouts, and when a scheduled pass helps
- https://openreceive.org/guides/node-orms.md — recipes for Prisma, Drizzle, Knex, TypeORM, Sequelize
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
passes. The page it comes from is https://openreceive.org/guides/quickstart-hono.

## Hono quickstart

Hono + React. Runs on Node ≥ 22, Bun, Deno and Cloudflare Workers.

### 1. Install

```sh
npm install @openreceive/hono @openreceive/react
```

Install the adapter for your server and the UI package for your frontend. The
wallet client, HTTP handler, and contracts come along as dependencies. The
`openreceive` package is only the CLI, and `npx openreceive …` below needs no
install. On a different stack, swap the two packages; the rest of this guide
stays the same.

|          | Packages                                                                                                                      |
| -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Server   | `@openreceive/hono`, `@openreceive/express`, `@openreceive/fastify`, `@openreceive/next`                                      |
| Frontend | `@openreceive/react`, `@openreceive/vue`, `@openreceive/svelte`, `@openreceive/angular`, `@openreceive/elements` (plain HTML) |

Express: [Express quickstart](https://openreceive.org/guides/quickstart-node.md) · Fastify:
[Fastify quickstart](https://openreceive.org/guides/quickstart-fastify.md) · Next.js:
[Next.js quickstart](https://openreceive.org/guides/quickstart-next.md). This page is the Hono one.

On a fresh Node project, also install what this guide assumes you already
have: the framework, its Node server, and an env loader
(`npm install hono @hono/node-server dotenv`). Bun and Deno need neither
`@hono/node-server` nor `dotenv`. Install your ORM before step 2 too
(`npm install prisma @prisma/client` on the Prisma path).
`openreceive scaffold` emits files for the ORM you name, but it never installs
that ORM.

Some editor sandboxes run npm with `ignore-scripts`. That setting skips
Prisma's engine download and esbuild's binary postinstall. If a typecheck or
build fails only in such an environment, the environment is the cause, not
your code.

### 2. Migrate the payment tables

```sh
npx openreceive scaffold payments --orm prisma   # or drizzle | typeorm | sequelize | knex
```

`openreceive scaffold payments` writes one schema or migration file for your
ORM, plus a wiring guide. It never touches a database.
→ [openreceive scaffold payments](https://openreceive.org/guides/api-reference.md#openreceive-scaffold-payments)

Then run the generated migration the way you normally do (for example
`npx prisma migrate dev`). OpenReceive runs the tables' logic at runtime, so
there is nothing else to generate. Details:
[Payment storage](https://openreceive.org/guides/storage.md), [Node ORM recipes](https://openreceive.org/guides/node-orms.md).

No ORM? You can pass a bare driver handle (`pg`, `node:sqlite`,
`better-sqlite3`) as the `db` in step 4. The scaffold has no flavor for it.
`node:sqlite` needs Node 22.13 or newer: before that it sits behind
`--experimental-sqlite`.
Instead of scaffolding, run the same DDL once yourself, using
`paymentsSchemaSql(dialect)` from `@openreceive/http`. Your adapter already
pulls that package in, but this import is yours, so install it too:
`npm install @openreceive/http`. The DDL is idempotent, so an app that already
creates its own schema when it starts can run it there, beside its own tables.

### 3. Add wallet credentials

Create a server-only `.env`:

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

OpenReceive reads `process.env`, so creating a `.env` file is not enough on
its own. [Environment variables](https://openreceive.org/guides/environment-variables.md) explains how that
file or your production secrets get into the process. On Node, `dotenv` loads
it. Bun loads `.env` itself, and Deno does with `deno run --env-file`. On
Cloudflare Workers, `wrangler dev` reads `.env` (or `.dev.vars`, when the
project has one), and in production the codes are Worker secrets:
`npx wrangler secret put NWC_URI`.

### 4. Wire OpenReceive

One middleware takes your hooks and a database handle. The middleware builds
the wallet client and the host. There is no background reconciler, meaning no
job that checks pending payments on a timer. Settlement runs during normal
requests instead, through the durable reconcile gate.

Three things are specific to Hono:

- Mount it with `app.use("/openreceive/*", …)`. It answers only paths under
  its prefix and calls `next()` for the rest. The prefix is the full path:
  inside `app.route("/api", …)` or a `basePath("/api")` app, pass
  `prefix: "/api/openreceive"`.
- You add no body parser. The middleware reads the request body itself, and a
  body that earlier middleware read through `c.req.json()` still reaches it.
- `native` is the Hono Context. What your auth middleware set with `c.set()`
  is `native.get(…)` in `authorize`.

```ts
import "dotenv/config"; // loads .env into process.env on Node; Bun and Deno load it themselves
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { type Context, Hono } from "hono";
import { openReceiveHono } from "@openreceive/hono";
import { db, orders, sessions } from "./app.ts"; // your existing database handle and models

const app = new Hono();

app.use(
  "/openreceive/*",
  openReceiveHono({
    wallet: { nwc: process.env.NWC_URI! }, // receive-only NWC code; your app refuses to start otherwise
    storage: {
      db, // pg Pool/Client, mysql2 Pool, node:sqlite, better-sqlite3, or a custom adapter
      onPaid: async ({ reference, paidAt, query }) => {
        // Settlement transaction; runs only for the first settled attempt for a
        // reference. The WHERE clause is the lock: a second fulfillment path of
        // yours (admin action, replayed job) updates zero rows and does nothing.
        // Use `query` here, not your ORM's other connection. `?` on sqlite and
        // mysql, `$1` on postgres. MySQL has no RETURNING: after the UPDATE,
        // `SELECT ROW_COUNT() AS claimed` tells you the same thing. `paidAt` is
        // Unix seconds: for a timestamp column write `to_timestamp($1)` on
        // postgres or `FROM_UNIXTIME(?)` on mysql in place of its placeholder.
        const claimed = await query(
          "UPDATE orders SET state = 'paid', paid_at = ? WHERE id = ? AND state = 'awaiting_payment' RETURNING id",
          [paidAt, reference],
        );
        if (claimed.length === 0) return;
      },
    },
    // The price for a reference — here, your order id — from your own data;
    // OpenReceive converts it into the Lightning invoice. Return null when
    // there is nothing to pay for. `value` is a decimal STRING from the order
    // row, never a float and never a request param. `description` is what the
    // payer is buying, in your own words.
    amountFor: async (reference) => {
      const order = await orders.find(reference);
      return order
        ? {
            currency: "USD",
            value: order.total.toString(),
            description: `${order.lines.length} items`,
          }
        : null;
    },
    // Your own access check: may this caller do this action to this reference?
    // `resource.reference` is your own order id, sent back by the payer's
    // browser — a claim, not proof — already validated as a non-empty string.
    // `native` is the Hono Context: read the session your auth middleware set
    // on it, or the cookie with Hono's getCookie(native, …).
    authorize: async ({ action, native, resource }) =>
      orders.viewerMay(
        await sessions.currentUser(native as Context),
        resource.reference,
        action,
      ),
    // Recommended for public web shops: caps invoice creation at 60 per client IP
    // per hour. Leave it off (the default) for point-of-sale deployments, where
    // many payers share the terminal's IP. A Web Request carries no client IP,
    // so name its source: the socket here, or behind a reverse proxy
    // `trustProxyIpHeader: true` (x-forwarded-for) in place of `ip`.
    rateLimiting: { ip: ({ native }) => getConnInfo(native as Context).remote.address },
  }),
);

serve({ fetch: app.fetch, port: 3000 });
```

Mount it after whichever middleware gives you sessions or auth, because
`native` is the same Context. The first request checks the wallet. Later
OpenReceive requests also settle pending invoices, so a payer who closes the
tab is still covered. `authorize` runs on every request.
→ [openReceiveHono](https://openreceive.org/guides/api-reference.md#openreceivehono) ·
[authorize context](https://openreceive.org/guides/api-reference.md#the-authorize-context)

`rateLimiting` is for public web shops. Leave it off for point-of-sale, where
many payers share one IP. On Cloudflare, pass
`trustProxyIpHeader: "cf-connecting-ip"`, which Cloudflare sets and a client
cannot. → [Rate limiting](https://openreceive.org/guides/rate-limiting.md)

On Bun, export the app instead of calling `serve`
(`export default { port: 3000, fetch: app.fetch }`), and on Deno call
`Deno.serve({ port: 3000 }, app.fetch)`. Read the socket IP there with
`getConnInfo` from `@hono/bun` or `@hono/deno` (on Hono 4, `hono/bun` or
`hono/deno`).

#### On Cloudflare Workers

A Worker cannot keep a wallet connection or a database pool between requests,
and `c.env` exists only inside one. Pass a function of the Context in place
of the options: it runs once per OpenReceive request, and the middleware
closes the stack it builds before the response returns. Open the pool in
middleware of your own and close it when the route is done:

```ts
import { Hono } from "hono";
import pg from "pg";
import { openReceiveHono } from "@openreceive/hono";

const app = new Hono();

app.use("/openreceive/*", async (c, next) => {
  const pool = new pg.Pool({ connectionString: c.env.DATABASE_URL, max: 1 });
  c.set("pool", pool);
  try {
    await next();
  } finally {
    await pool.end();
  }
});

app.use(
  "/openreceive/*",
  openReceiveHono((c) => ({
    wallet: { nwc: c.env.NWC_URI },
    storage: { db: c.get("pool"), onPaid },
    amountFor,
    authorize,
    rateLimiting: true,
    trustProxyIpHeader: "cf-connecting-ip",
  })),
);

export default app;
```

Turn on `nodejs_compat` in `wrangler.jsonc` for `pg`, and reach Postgres
through a transaction pooler ([Serverless hosts](https://openreceive.org/guides/serverless.md#pooled-connection-strings)).
Swaps read `LSC_URI_PRIMARY` from `process.env`, which Workers fills from the
same variables and secrets with `nodejs_compat` on. The prefix goes in the
second argument here: `openReceiveHono((c) => ({ … }), { prefix: "/api/openreceive" })`.

A payer who pays and leaves is settled by the next payment request from
anyone, which on a quiet site can be hours later. If fulfillment should not
wait, run one worker, `startNotificationWorker({ service, host })`: it listens
for wallet payment notifications and settles within a second.
→ [When the payer leaves the page](https://openreceive.org/guides/deploying.md#when-the-payer-leaves-the-page) ·
[startNotificationWorker](https://openreceive.org/guides/api-reference.md#startnotificationworker)

You can also compose the pieces yourself (`createOpenReceive` + `createHost`)
when you need a shared wallet client or a custom repository.
→ [createOpenReceive](https://openreceive.org/guides/api-reference.md#createopenreceive) ·
[createHost](https://openreceive.org/guides/api-reference.md#createhost)

Your app also needs an ordinary route that creates the order. It validates the
cart, computes the price with exact decimal math, and returns the order id.
The page passes that id as the `reference`. OpenReceive never takes a price
from payer input.

The `reference` is a string you choose, and it identifies what gets fulfilled.
Use your order id. Make it:

- one per thing you fulfill,
- created before checkout,
- kept across retries,
- never reused.

OpenReceive never looks inside the `reference`, but it relies on it:

- `onPaid` commits fulfillment once per reference.
- A new checkout under a reference that already settled is refused with 409.
- A fresh id on every page load would let one order be paid twice.

Naming boundary: TypeScript APIs use camelCase fields (`paymentHash`,
`amountMsats`). Everything on the wire is snake_case (`payment_hash`,
`amount_msats`). The wire means the mounted HTTP routes and the browser
snapshots.

### 5. Render checkout

```tsx
import { Checkout } from "@openreceive/react";
import "@openreceive/react/styles.css";

<Checkout reference={order.id} prefix="/openreceive" />;
```

The checkout renders, polls, and settles itself.

`@openreceive/react` and `@openreceive/elements` each ship a compiled
`styles.css`. Each sheet is self-contained, so a plain
`<link rel="stylesheet">` works with no build step. Each is also scoped: every
rule applies only inside what OpenReceive renders.

Serve the compiled `styles.css` without Tailwind processing. Import it from
JavaScript if your bundler handles CSS, or use a plain
`<link rel="stylesheet">`. Do not `@import` it into your app's Tailwind entry.
Its rules have low specificity, so your page's styles can override checkout
styles. Scoping does not prevent that.

**Plain HTML pages, with no React and no JS build?** Install
`@openreceive/elements` in place of `@openreceive/react`, and serve its
standalone build straight from the package. There is nothing to build:

```ts
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";

// The package exports this path; its package.json and dist/ are not exported.
const checkoutAssets = path.dirname(
  fileURLToPath(import.meta.resolve("@openreceive/elements/standalone/openreceive-checkout.js")),
);
app.use(
  "/checkout-assets/*",
  serveStatic({
    root: checkoutAssets,
    rewriteRequestPath: (requestPath) => requestPath.replace(/^\/checkout-assets/, ""),
  }),
);
```

Then, on the order's own page:

```html
<link rel="stylesheet" href="/checkout-assets/openreceive-checkout.css">
<script type="module" src="/checkout-assets/openreceive-checkout.js"></script>
<openreceive-checkout reference="ORDER_ID" prefix="/openreceive" resumable></openreceive-checkout>
```

The script is an ES module: a plain `<script>` tag runs nothing. On Workers,
copy the two files into the Worker's static assets directory instead.

`<Checkout>` is complete as rendered. It already shows the `description` from
`amountFor` and the collapsed transaction-details panel. Do not build a custom
UI to show them. The display rules for them become your job only if you
replace the drop-in component ([Checkout UX](https://openreceive.org/guides/checkout-ux.md)).

Match the host page's theme. By default the checkout follows the payer's
stored choice, then the system color scheme. If this page always uses one
theme, lock it with `<Checkout theme="dark" … />`. On the custom element, set
the `theme` attribute. Locking the theme keeps a white card off a dark page.
CSS variables under `data-theme` style the checkout.
[Frontend checkout](https://openreceive.org/guides/frontend-checkout.md) lists the settings you can change.

Everything the checkout draws ships inside the JavaScript: the payment-method
icons, the wallet logos, and the pay tutorials. There is no image file to copy
or serve, and no asset option to set. Deploy your normal JavaScript and CSS
build output, including any generated JavaScript chunks. Bundlers with code
splitting can wait to load tutorial screenshots until a tutorial first opens.
Single-file builds, including the standalone checkout, include them from the
start. If your Content-Security-Policy has a strict `img-src`, allow `data:`
([Provider registry](https://openreceive.org/guides/provider-registry.md#assets)).

That is the whole loop. Your server owns the price and the order. The payer
gets an invoice. `onPaid` runs inside the settlement transaction. If that
transaction rolls back, the callback may run again. For delivery to outside
systems, use an outbox in your app: record the message in the transaction and
send it after commit.

#### With swaps on: the way back to a refund

A swap deposit that arrives short or late is refunded on a later visit,
sometimes hours later or from another browser. Render the checkout on the
order's own page, and keep the swap's payment hash on the order row:

```tsx
const saved = useRef(order.swapPaymentHash); // the order row's swap_payment_hash

<Checkout
  reference={order.id}
  prefix="/openreceive"
  resumable // this page is the order's own URL, so the payer can come back
  resumePaymentHash={order.swapPaymentHash || undefined}
  onState={(state) => {
    if (state.rail !== "swap" || !state.payment_hash || state.payment_hash === saved.current) return;
    saved.current = state.payment_hash;
    void fetch(`/orders/${order.id}/swap-hash`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payment_hash: state.payment_hash }),
    });
  }}
/>;
```

`/orders/:id/swap-hash` is a route of your own. It checks that the order
belongs to this payer, as your order page does, and that the hash is 64 hex
characters, then saves it in a `swap_payment_hash` column, empty until a swap
starts. Not in browser storage: another browser has none, and a payer who
returns after the swap's half hour would land on the payment methods with the
refund off-screen ([Swap refunds](https://openreceive.org/guides/swap-refunds.md)).

On the element, the same props are the `resumable` and `resume-payment-hash`
attributes and the `openreceive-state` event, whose state is at
`event.detail.state`
([Frontend checkout](https://openreceive.org/guides/frontend-checkout.md#the-way-back-to-a-refund)).

### 6. Verify

```sh
npx openreceive doctor
```

`openreceive doctor` checks Node, `NWC_URI`, and the swap-provider
configuration. It also probes the wallet relay to confirm the code is
receive-only. Add `--db <file-or-url>` to confirm the migration ran. Add
`--url http://localhost:3000` to confirm the routes are mounted. Every failing
line states its own fix.
→ [openreceive doctor](https://openreceive.org/guides/api-reference.md#openreceive-doctor)

Then open the checkout in a browser. Confirm the payment-method icons and
wallet logos render. Open a wallet's pay tutorial to check its screenshots.
If an image is missing, look in the console for CSP violations and in the
Network panel for failed JavaScript chunks. To fix it, allow `data:` in
`img-src` and deploy the complete build output. Do not add image routes or
copy package source images. Do not use registry `icon_path` or tutorial
`path` keys as browser URLs.
