This is the full file; follow it from Step 0.

# OpenReceive agent directions (React Router)

```sh
# READ THIS FIRST: this file is 39 KB and a summary drops required steps. Save it whole, then read it:
curl -fsSL https://openreceive.org/agent-directions/react-router/full.md -o openreceive-directions.md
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

Add OpenReceive to a React Router application in framework mode — the app
you are already working in, on Node. OpenReceive ships no React Router
package: the integration is one resource route that hands each request to
`@openreceive/http`. You do not need a copy of the OpenReceive source: the
packages are on npm, and the React Router recipe is appended to this file in
full as the quickstart, so you can do the whole integration without fetching
anything. Prefer the published packages and the handler they export — do not
reimplement wallet RPC, settlement, or pricing.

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

A payment library that runs inside YOUR server. It mounts as ONE resource
route (`app/routes/openreceive.ts`, registered as `openreceive/*` in
`app/routes.ts`, on Node) in the application you are editing, issues Lightning
invoices against a wallet the merchant already controls, and calls back into
your code when one settles. There is no OpenReceive account and no API key, and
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

On a hosted builder (v0, Vercel, Replit, Lovable), the user may say instead
that both codes are already set as the project's environment variables or
secrets. Believe them: do not ask for the codes, do not write `.env`, and
do not read or print the variables. Skip step 5's file loading: the platform already puts them in `process.env`. Do not add them to a compose file or any other deploy config
either: they already reach the app, and a line such as `NWC_URI: ${NWC_URI}`
replaces them with an empty value.

Otherwise your next action is a question to the user. Do not install packages,
edit the app, write `.env.example`, or search anywhere else before asking
it. Do not read deploy config (compose files, Vercel or platform secrets), Docker containers, or process environments, and never run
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
   `NWC_URI=<paste>` into the project's `.env` with your file-editing
   tool, creating the file if needed. Never write it with a shell command
   (`echo`, `printf`, a heredoc, `python -c`): the command line shows the
   code. Make sure `.gitignore` covers `.env` (and `.dockerignore`, made if a Dockerfile copies the app). Never echo the value, commit it, or put it in client
   code. Reply only that it is saved, then ask the next question.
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
   `process.env`. `react-router dev` loads `.env` into it, but
   `react-router-serve` does not: start the built server with
   `node --env-file=.env node_modules/.bin/react-router-serve ./build/server/index.js`.
   When the app is started with Docker Compose, give the service
   `env_file: .env`. Never give a code a `VITE_` prefix: that puts it in the
   browser bundle. Restart the server after writing the file.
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

Give the user that checkout link. The browser check of that page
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
- After a production build, run `npx openreceive doctor --scan-build build/client`. Never grep a build for a code.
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
- The handler lives in a `.server.ts` module, and the stack is built on the
  first request, never at import, so the build never connects to the wallet.
  The route is a resource route — a `loader` and an `action`, no default
  export — so React Router returns its Responses untouched. It runs on Node
  (`react-router-serve` or the app's own server), never an edge runtime.
- `authorize` gets the Web `request`: read the app's session from its cookie
  header, as its loaders do (`getSession(request.headers.get("cookie"))`). A
  loader sees no socket address, so `rateLimiting.ip` reads only a header
  that your own reverse proxy sets and overwrites, such as `x-real-ip`; never
  one a client can send. Without such a proxy the limit does not apply.
- `<Checkout>` comes from `@openreceive/react`, with
  `@openreceive/react/styles.css` imported from the route module, on the
  order's own page: its resumable URL.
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
  `getSession(request.headers.get("cookie"))`, a cookie, whatever it is.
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
  `<Checkout>`: `onPaid` has already marked the order paid. Keep that checkout
  mounted: it is the payer's receipt. Never reload the page from that handler:
  a paid order settles again at once, so the page reloads forever.
- **Pass this app's `db` handle.** Do not add a Prisma/Drizzle relation from
  Order to `openreceive_payments`, and do not implement `PaymentRepository`
  unless no supported handle can reach this database. `reference` is not unique
  (many attempts per order). Fulfillment is a guarded transition on YOUR order
  row inside `onPaid` — `UPDATE … WHERE state = 'awaiting_payment'` (or this
  app's equivalent) through the `query` the library hands you, on that same
  settlement transaction, not a second connection from your ORM. Database writes
  only in the hook; emails, jobs, and pushes after commit. Placeholder style is
  the dialect you declared: `?` on sqlite and mysql, `$1` on postgres.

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
- https://openreceive.org/guides/quickstart-next.md — each hook explained step by step, on Next.js; they are the same here
- https://openreceive.org/guides/payment-safety-upgrade.md — coordinated upgrades and reviewed repair of existing attempts
- https://openreceive.org/guides.md — the index, if what you need is not above

Questions, or a problem with the library itself:
https://openreceive.org/contact

---

## The quickstart, in full

Inlined verbatim so this file needs no network access — follow it once Step 0
passes. The page it comes from is https://openreceive.org/guides/react-router-recipe.

## React Router recipe

OpenReceive ships no React Router package. In React Router's framework mode
(formerly Remix), a resource route's `loader` and `action` take a
Web-standard `Request` and can return a `Response`, and so does
`@openreceive/http`, so the integration is the route below. Your server code
creates each Lightning invoice, the payment goes straight to your wallet, and
payment attempts are stored in your app's database. There is no OpenReceive
account and no background worker.

Optional swaps let customers pay with **USDT, USDC, SOL, and ETH**. A swap
provider you configure converts the payment to **BTC over Lightning**, and it
settles into the same wallet. Available assets and networks depend on the
provider.

This recipe was checked with `react-router` 8.4 (the default template, with
Tailwind) and `@openreceive/*` 0.4.25. The built app ran on Node in Docker
(`react-router-serve`), with Postgres and a test wallet on a public NWC
relay. In Chromium, the buyer's checkout page showed the Lightning invoice. A
stranger got 403 from the payment routes and 404 from the page, and a request
that named its own amount got 400. When the wallet marked the invoice paid,
the page showed it paid and `onPaid` marked the order paid.

```sh
npm install @openreceive/http @openreceive/react pg
```

### Where it runs

On Node, with `react-router-serve` or your own Express server. The wallet
connection and your database driver need Node, so the route cannot run on an
edge runtime. On Vercel or Netlify, read
[Bitcoin checkout on serverless hosts](https://openreceive.org/guides/serverless.md) first. For
Cloudflare Workers, the [TanStack Start recipe](https://openreceive.org/guides/tanstack-start-recipe.md#where-it-runs)
explains what a Worker needs. This recipe was not run on those hosts.

### The payment route

Keep the handler in a `.server.ts` module. React Router refuses to bundle one
into browser code:

```ts
// app/lib/openreceive.server.ts
import { createStack, type Stack } from "@openreceive/http";
import { db } from "./db.server"; // your existing pg Pool
import { currentVisitor, findOrder } from "./orders.server"; // your own orders

let stack: Stack | undefined;

// Built on the first request, not at import, so the build never connects
// to the wallet.
function openReceive(): Stack {
  stack ??= createStack({
    wallet: { nwc: process.env.NWC_URI ?? "" },
    storage: {
      db,
      // Runs once, inside the transaction that records the payment.
      onPaid: async ({ reference, paidAt, query }) => {
        // `paidAt` is Unix seconds. If your column is a date (timestamptz), write
        // `paid_at = to_timestamp($1)`: the bare number fails, and no order turns paid.
        await query(
          "UPDATE orders SET state = 'paid', paid_at = $1 WHERE id = $2 AND state = 'awaiting_payment'",
          [paidAt, reference],
        );
      },
    },
    // The price comes from the order row, never from the request.
    amountFor: async (reference) => {
      const order = await findOrder(reference);
      return order?.state === "awaiting_payment"
        ? { currency: order.currency, value: order.amount, description: order.title }
        : null;
    },
    // Only the buyer may pay for their order.
    authorize: async ({ request, resource }) => {
      const order = resource.reference ? await findOrder(resource.reference) : undefined;
      const visitor = await currentVisitor(request);
      return Boolean(order && visitor && order.visitor === visitor);
    },
    // A loader sees no socket address. Read the header your reverse proxy
    // sets and overwrites; never one a client can send through it.
    rateLimiting: {
      ip: ({ request }) => request.headers.get("x-real-ip") ?? undefined,
    },
  });
  return stack;
}

export function handleOpenReceive(request: Request): Promise<Response> {
  return openReceive().handler(request);
}
```

```ts
// app/routes/openreceive.ts
import { handleOpenReceive } from "~/lib/openreceive.server";
import type { Route } from "./+types/openreceive";

// A resource route: no component, so React Router returns these Responses as-is.
export const loader = ({ request }: Route.LoaderArgs) => handleOpenReceive(request);
export const action = ({ request }: Route.ActionArgs) => handleOpenReceive(request);
```

```ts
// app/routes.ts
import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("openreceive/*", "routes/openreceive.ts"), // every route under /openreceive/
  route("checkout/:reference", "routes/checkout.tsx"),
] satisfies RouteConfig;
```

`authorize` sees the incoming request with its cookies, so check it with the
session your app already has. With `createCookieSessionStorage`,
`currentVisitor` is `(await getSession(request.headers.get("cookie"))).get("visitor")`.
The [Next.js quickstart](https://openreceive.org/guides/quickstart-next.md) explains each hook.
They are the same here.

One stack serves the whole server process. A loader cannot see the
connection, so the client address comes from a header. Without a proxy that
sets it, the limit does not apply ([Rate limiting](https://openreceive.org/guides/rate-limiting.md)).

### Your database

`db` is a `pg` Pool, `node:sqlite` or `better-sqlite3`, or one of the
adapters in [Node ORM recipes](https://openreceive.org/guides/node-orms.md). With Drizzle, pass
the `pg` Pool underneath it.

Create OpenReceive's two tables with your migrations
(`npx openreceive scaffold payments --orm <your orm>`), or run
`paymentsSchemaSql("postgres")` from `@openreceive/http` once. It is
idempotent. See [Payment storage](https://openreceive.org/guides/storage.md).

### The checkout page

```tsx
// app/routes/checkout.tsx
import { Checkout } from "@openreceive/react";
import "@openreceive/react/styles.css";
import { useRef } from "react";
import { data } from "react-router";
import { currentVisitor, findOrder } from "~/lib/orders.server";
import type { Route } from "./+types/checkout";

export async function loader({ params, request }: Route.LoaderArgs) {
  const order = await findOrder(params.reference);
  if (!order || order.visitor !== (await currentVisitor(request))) {
    throw data("Not found", { status: 404 });
  }
  return { reference: order.id, swapPaymentHash: order.swapPaymentHash ?? undefined };
}

export default function OrderCheckout({ loaderData: order }: Route.ComponentProps) {
  const saved = useRef(order.swapPaymentHash); // the order row's swap_payment_hash
  return (
    <Checkout
      reference={order.reference}
      prefix="/openreceive"
      resumable
      resumePaymentHash={order.swapPaymentHash}
      onState={(state) => {
        // With swaps on: keep a new swap's payment hash on the order row.
        if (state.rail !== "swap" || !state.payment_hash || state.payment_hash === saved.current) return;
        saved.current = state.payment_hash;
        void fetch(`/orders/${order.reference}/swap-hash`, {
          method: "POST",
          body: new URLSearchParams({ payment_hash: state.payment_hash }),
        });
      }}
    />
  );
}
```

Import `styles.css` from the route module, as above. Do not `@import` it
into your Tailwind entry (`app/app.css`); the checkout styles are compiled
already. The page renders on the server and starts the checkout in the
browser. The payer picks Bitcoin and gets the invoice.

With swaps on, a swap deposit that arrives short or late is refunded on a later
visit to this page, sometimes hours later or from another browser. So the page
is `resumable`, and `onState` keeps the swap's payment hash on the order row,
which `resumePaymentHash` hands back.

`/orders/:reference/swap-hash` is a route `action` of your own. It checks that
the order belongs to this payer, as the page's `loader` does, and that the hash
is 64 hex characters, then saves it in a `swap_payment_hash` column, empty
until a swap starts. Not in browser storage: another browser has none, and a
payer who returns after the swap's half hour would land on the payment methods
with the refund off-screen ([Swap refunds](https://openreceive.org/guides/swap-refunds.md)).

### Settings

- `NWC_URI`: a receive-only code from your wallet
  ([get one](https://openreceive.org/get_a_nwc_code_to_receive_payments)).
- `DATABASE_URL`: your Postgres. On serverless hosts use the pooled URL.
- Optional: `LSC_URI_PRIMARY` for swaps
  ([set one up](https://openreceive.org/set_up_swap_provider)), and
  `LSC_URI_BACKUP`.

The route reads them from `process.env` when the first request arrives.
`react-router dev` loads `.env` into `process.env`. In production, set them
in the server's environment: `react-router-serve` does not read `.env`. Never
give them a `VITE_` prefix, which would put them in the browser bundle.

No worker or cron job is required. Each request to the payment routes also
checks the wallet for settled invoices, through a lock in your database. A
payer who closes the tab is settled on the next request from anyone.
On a quiet site that can be hours later. If fulfillment should not wait, see
[When the payer leaves the page](https://openreceive.org/guides/deploying.md#when-the-payer-leaves-the-page).
