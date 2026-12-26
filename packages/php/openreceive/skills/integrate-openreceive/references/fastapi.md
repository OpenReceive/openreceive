This is the full file; follow it from Step 0.

# OpenReceive agent directions (FastAPI)

```sh
# READ THIS FIRST: this file is 48 KB and a summary drops required steps. Save it whole, then read it:
curl -fsSL https://openreceive.org/agent-directions/fastapi/full.md -o openreceive-directions.md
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

Add OpenReceive to a FastAPI application — the app you are already working in.
You do not need a copy of the OpenReceive source: the engine is on PyPI
(`openreceive[fastapi]`), the checkout UI is on npm, and the quickstart is
appended to this file in full, so you can do the whole integration without
fetching anything. Prefer the published packages and the routes the router
serves — do not reimplement wallet RPC, settlement, or pricing.

Do not clone the OpenReceive repository into this app, and do not copy a demo's
models (`ShopOrder`, a signed-cookie visitor, an in-memory catalog) over tables
that already exist. Find this application's order, product, and user models —
whatever they are actually named — and map the three hooks onto those.

Keep this application's frontend framework, authentication and database. Pick
the UI package that matches the frontend that is already here
(`@openreceive/react`, `/vue`, `/svelte`, `/angular`, or `/elements` for
plain HTML or Jinja templates) — do not add React to an HTMX app. Keep
FastAPI's dependency system: the auth dependency this app already resolves
its user with is what `authorize` should call on `context.request`, and the
database OpenReceive gets is a sync SQLAlchemy `Engine` for the SAME
database this app already uses.

## What OpenReceive is

A payment library that runs inside YOUR server. It is an `APIRouter`
(`openreceive_router`, included under `/openreceive`) that serves its HTTP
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
   `os.environ`, and a `.env` file on disk is not in it. Start the dev server
   with `uvicorn --env-file .env` (update the app's run script or Procfile, not
   just your own command). Under Docker Compose, give the service
   `env_file: .env` instead, with no `--env-file` in its command: the image
   has no `.env`. Restart the server after writing the file.
   Under Compose, recreate the container with `docker compose up -d`:
   `docker compose restart` keeps its old environment.
   Doctor reads `.env` from its working directory by itself. Under Compose,
   run it in the service (`docker compose exec`), which already has the codes:
   never copy `.env` into a container. Never `source`, `export` or `cat` the
   file: the codes contain `&`, and the shell prints the pieces.

Do not invent placeholder URIs. Start the quickstart only once `NWC_URI` is
saved and `LSC_URI_PRIMARY` is saved or explicitly declined. The first boot
runs the receive-only preflight: if it reports spend methods such as
`pay_invoice`, remove `NWC_URI` from `.env` and ask for a receive-only code
again. Never set the spend-capable override to get past it.

After the router is wired, run
`openreceive doctor --app <module>:app`. It reports
`NWC_URI` presence without printing it, probes the wallet, and names
any hook still on a placeholder and whether the migration ran. Exit code 1 is a
finding to fix, not a reason to skip the check.

### Upgrading an existing install

This is not the opening move of a new integration. When OpenReceive is ALREADY
installed here, the doctor above is the first check. Compare the installed
`openreceive` (`pip show openreceive`) and `@openreceive/browser` against the
release named at the top of this file: the headless display models below do
not exist in older versions, and the first tile click throws with nothing
saying why. Upgrade first.

Only then start the quickstart.

## After the quickstart — hand over, then stop

The quickstart is done when
`openreceive doctor --app <module>:app --url <app url>` is clean and this app
serves the checkout page for one of its orders. Doctor names any failed check
and exits nonzero; fix it before going on.

Check the app the user runs, not a copy you started. If a compose file or
Dockerfile builds it, rebuild it after your last edit
(`docker compose up -d --build`), run doctor inside that service, and open the
checkout page on its published port. A pass in your own virtualenv, or on
another port, says nothing about the shop. To try a route yourself, POST
`{"reference": "<order id>"}` as JSON to `/openreceive/checkouts/prepare` with
the buyer's cookie: it returns the amount and makes no invoice.

Give the user that checkout link. The browser check in the quickstart's step 6
(payment-method icons, wallet logos, a pay tutorial) is theirs: name it in one
line of your closing message, and do not run it yourself.

You cannot pay the invoice: the code is receive-only. Do not pay, settle or
mark an order paid, and do not look for a way to (a wallet control port, a
test endpoint, another wallet). If the user wants a real settlement test, they
pay on that link from their own wallet, and `on_paid` marks the order paid.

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
- The host owns the price. `amount_for` reads it from your own data; reject
  payer-supplied amounts. A donation is no exception: its amount is saved
  by your own route first (Donations, below).
- `authorize` runs on every request, and the `resource` it receives is a CLAIM
  the payer made, not proof. Read the Starlette request's session, cookie or
  auth dependency; never trust a body field.
- `on_paid` must be idempotent. Its database fulfillment commits once per `reference` — your order id, one
  per thing you fulfill, created before checkout, kept across retries, never
  reused. A fresh id per page load lets one order be paid twice.
- The app's own tests run with no wallet code, as on CI: build their app with
  `openreceive_lifespan(..., lazy=True)`, as the quickstart shows. The served
  app keeps the default, which stops a deploy with a missing or bad code.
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
  the price from `amount_for` and both drop-ins render it above the amount.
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
- Include the router under the prefix — `app.include_router(
  openreceive_router(host, engine=engine), prefix="/openreceive")` — and give
  the app `lifespan=openreceive_lifespan(host, engine=engine)` so a bad wallet
  stops the deploy. Do not add a CSRF layer for these routes: FastAPI has
  none and the engine's `Sec-Fetch-Site: cross-site` refusal is the
  protection. Behind a reverse proxy run uvicorn with `--proxy-headers`, or
  `rate_limiting` counts the proxy as the one payer.
- The engine is synchronous by design: the router's endpoint runs in
  Starlette's threadpool. Do not wrap it in `async def` code of your own, and
  do not hand OpenReceive an async database session — it wants a sync
  SQLAlchemy `Engine`.
- HTTP JSON is snake_case, and so is the Python API (`payment_hash`,
  `amount_msats`).
- Money is integers or decimal strings — never binary floats.

## Your tables, not ours

`openreceive scaffold payments --alembic` (or `--sql`) emits
`openreceive_payments` and `openreceive_meta` for THIS application's database.
That is the whole persistence OpenReceive needs. It does not replace your
orders, users, or products, and you do not join them.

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
  `amount_for` reads only that order — never a payer-supplied amount, never a
  live catalog lookup that could re-price a cart already placed. Return
  `{"currency", "value"}` as a decimal STRING, plus a `description` of what
  they are buying.
- **Donations and pay-what-you-want are fine.** The amount is the payer's
  choice, so it enters through YOUR route, never OpenReceive's: the donate form
  posts it to your own handler, which checks it and saves it on a new donation
  row, made like an order. That row's id is the `reference`, and `amount_for`
  reads the amount from the row, as it does for an order. Check it in that
  handler: a floor and a cap ($1 and $10,000 unless the owner gave others) and
  at most two decimal places. Refuse an amount outside them with a message;
  never round it. Small amounts may be Lightning-only for some coins: the
  checkout says which coins an amount is too small for.
- **Users own the order; OpenReceive never sees them.** `authorize` uses the
  same ownership check this app already uses on the order show / pay page —
  the `current_user` dependency, a session cookie, whatever it is, resolved
  from `context.request`. `context.resource["reference"]` is a claim the
  payer sent, not proof.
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
  `<openreceive-checkout>`: `on_paid` has already marked the order paid. Keep
  that checkout mounted: it is the payer's receipt.
- **Pass a sync SQLAlchemy `Engine` for this app's database.** Do not add an
  ORM relationship from Order to `openreceive_payments`, and do not implement
  `PaymentRepository` unless no SQLAlchemy engine can reach this database.
  `reference` is not unique (many attempts per order). Fulfillment is a
  guarded transition on YOUR order row inside `on_paid` — `UPDATE … WHERE
  state = 'awaiting_payment'` (or this app's equivalent) through
  `settlement.connection`, the settlement transaction's own connection, not a
  second session from your ORM. Database writes only in the hook; emails,
  jobs, and pushes in `after_paid` or after commit.

### If the database is Supabase

Supabase is Postgres, so the tables above go there like any others. Three
things differ; https://openreceive.org/guides/supabase.md has each in full.

- Connect through its transaction pooler (port `6543`, user
  `postgres.<project-ref>`). Run migrations through the session pooler
  (port `5432` on the same host). The transaction pooler keeps no prepared statements: give the SQLAlchemy
  engine `connect_args={"prepare_threshold": None}`.
- Verify Supabase's certificate authority: commit the project's
  `prod-ca-2021.crt` (it is not a secret) and add
  `?sslmode=verify-full&sslrootcert=prod-ca-2021.crt` to the URL.
- After the migration, close both tables to Supabase's Data API, or anyone
  with the project's anon key can read `swap_data`:

  ```sql
  alter table openreceive_payments enable row level security;
  alter table openreceive_meta enable row level security;
  revoke all on table openreceive_payments, openreceive_meta from anon, authenticated;
  ```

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
- https://openreceive.org/agent-directions/flask.md — the same engine as a Flask Blueprint: follow those directions instead if this app is Flask after all
- https://openreceive.org/guides/payment-safety-upgrade.md — coordinated upgrades and reviewed repair of existing attempts
- https://openreceive.org/guides.md — the index, if what you need is not above

Questions, or a problem with the library itself:
https://openreceive.org/contact

---

## The quickstart, in full

Inlined verbatim so this file needs no network access — follow it once Step 0
passes. The page it comes from is https://openreceive.org/guides/quickstart-fastapi.

## FastAPI quickstart

FastAPI + React. Requires Python ≥ 3.10, FastAPI ≥ 0.115 (Starlette ≥ 0.40)
and a SQLAlchemy 2 `Engine` for OpenReceive's two tables.

### 1. Install

```sh
pip install "openreceive[fastapi]"
npm install @openreceive/react
```

OpenReceive is one Python distribution with framework extras.
`openreceive[fastapi]` brings FastAPI, Starlette and SQLAlchemy. The base
package includes the wallet client (websockets, coincurve, cryptography), the
HTTP engine and the `openreceive` CLI. The npm package is the checkout UI for
your frontend. On a different stack, swap the two: use `openreceive[django]`
with the Django quickstart. A page without a bundler uses
`@openreceive/elements` instead of React.

|          | Packages                                                                                                                      |
| -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Server   | `openreceive[fastapi]`, `openreceive[django]`, `openreceive[sqlalchemy]` (Flask and plain WSGI/ASGI: [the Flask quickstart](https://openreceive.org/guides/quickstart-flask.md)) |
| Frontend | `@openreceive/react`, `@openreceive/vue`, `@openreceive/svelte`, `@openreceive/angular`, `@openreceive/elements` (plain HTML) |

Use `uv` or a virtualenv on Python 3.10 to 3.13. A system Python 3.9 cannot
install the package, and 3.14 cannot yet, because `coincurve` has no build for it.

### 2. Migrate the payment tables

```sh
openreceive scaffold payments --alembic --dialect postgres    # or sqlite | mysql
```

`openreceive scaffold payments --alembic` writes one Alembic revision into
`alembic/versions/`. The DDL is frozen in the file, and it creates two tables:

- `openreceive_payments`, the payment attempts
- `openreceive_meta`, the reconcile gate

Set the revision's `down_revision` to your current head (`alembic heads`).
Then apply it the way you apply your own revisions: `alembic upgrade head`.
The command never opens a database connection.
→ [openreceive scaffold payments](https://openreceive.org/guides/api-reference.md#openreceive-scaffold-payments-python)

No Alembic? `openreceive scaffold payments --sql --dialect postgres` prints
the same DDL. Feed it to `psql`, a Flyway file, or whatever runs your
migrations. In code, `payments_schema_sql(dialect)` from
`openreceive.storage.sql` returns the same string. OpenReceive owns the
tables' logic at runtime: locking, write-once settlement, and the
reconciliation state machine. There is nothing else to generate. Details: [Payment storage](https://openreceive.org/guides/storage.md).

### 3. Add wallet credentials

Put the credentials in the server's environment. That can be a `.env` your
process manager loads, `uvicorn --env-file .env`, or your secret store:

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

OpenReceive reads `os.environ`, so a `.env` file on disk is not enough on its
own. `uvicorn --env-file .env` loads one in development. In production, the
process manager or secret store injects the values.
[Environment variables](https://openreceive.org/guides/environment-variables.md) lists every variable.

### 4. Wire OpenReceive

The wiring takes twelve lines:

- your three hooks as a `Host`
- a router included under a prefix
- a lifespan that checks the wallet at startup

The router builds the wallet client from `NWC_URI` and mounts the
framework-free engine. There is no background reconciler, meaning no job that checks pending
payments on a timer. Settlement runs during normal requests instead, through
the durable reconcile gate.

```python
from fastapi import FastAPI
from sqlalchemy import create_engine
from openreceive.fastapi import openreceive_lifespan, openreceive_router
from openreceive.server import Host
from .app import current_user, orders  # your existing models and auth dependency

# OpenReceive's own sync Engine for its two tables — the SAME database as
# your orders, its own connection pool. On SQLite give it a dedicated Engine.
engine = create_engine("postgresql+psycopg://…")

host = Host(
    # The price for a reference — here, your order id — from your own data;
    # OpenReceive converts it into the Lightning invoice. Return None when
    # there is nothing to pay for. `value` is a decimal STRING from the order
    # row, never a float and never a request param. `description` is what the
    # payer is buying, in your own words.
    amount_for=lambda reference: (
        {"currency": "USD", "value": str(order.total), "description": order.summary}
        if (order := orders.find(reference))
        else None
    ),
    # Your own access check: may this caller do this action to this reference?
    # `context.request` is the untouched Starlette Request — reuse the same
    # dependency your order page uses. `context.resource["reference"]` is a
    # claim the payer's browser sent, not proof.
    authorize=lambda context: orders.viewer_may(
        current_user(context.request), context.resource["reference"], context.action
    ),
    # INSIDE the settlement transaction; runs only for the reference's first
    # settled attempt. Use `settlement.connection` (that transaction) for the
    # order write, never a second session. The WHERE clause is the lock.
    # `settlement.paid_at` is Unix seconds: a DateTime column takes
    # `datetime.fromtimestamp(settlement.paid_at, tz=UTC)`.
    on_paid=lambda settlement: settlement.connection.execute(
        orders.claim_paid(settlement.reference, settlement.paid_at)
    ),
)

# The router carries the options. Build it before the lifespan: through
# 0.4.21 the lifespan bound first and refused the router's options.
router = openreceive_router(
    host,
    engine=engine,
    # Recommended for public web shops: `rate_limiting=True` caps invoice
    # creation at 60 per client IP per hour. Leave it off (the default) for
    # point-of-sale deployments, where many payers share the terminal's IP.
    rate_limiting=True,
)
app = FastAPI(lifespan=openreceive_lifespan(host, engine=engine))
app.include_router(router, prefix="/openreceive")
```

`authorize` receives the Starlette `Request`. Cookies, headers, and whatever
`SessionMiddleware` or auth dependency this app already has are readable
there. FastAPI ships no session of its own, so you must bind the payer's
`reference` to something the request proves. Behind a reverse proxy, run
uvicorn with `--proxy-headers`. Otherwise `rate_limiting` counts the proxy as
the one payer.

**There is no CSRF layer to add.** FastAPI has no CSRF (cross-site request
forgery) layer, and OpenReceive does not want one. Every mounted route refuses
a request whose `Sec-Fetch-Site` header says `cross-site`. That stops another
origin's page from minting or refunding on a logged-in payer's behalf. The
Express and Fastify adapters rely on exactly the same protection. Its limit is
the header itself. A client that does not send it, such as a non-browser or an
old browser, is not refused. So `authorize` stays the actual boundary.
[Security](https://openreceive.org/guides/security.md) has the full account.

`openreceive_lifespan` runs the receive-only wallet preflight when uvicorn
starts. It stops the process if the code is missing or able to spend. That way
the deploy fails instead of the first payer. A relay that does not answer at
start does not stop it: the app starts, logs one line, and checkouts get a
retryable `503 WALLET_UNAVAILABLE` until the wallet answers. The first
checkout after a short wait (1 s, doubling to 60 s) checks again, so payments
come back without a restart.

Your own tests and CI have no wallet code, and this lifespan would stop the
app there. Build the app with `lazy=True` in tests, and keep the default
everywhere else:

```python
# conftest.py, or your test setup: before a TestClient starts the app
from openreceive.fastapi import openreceive_lifespan
from main import app, engine, host

app.router.lifespan_context = openreceive_lifespan(host, engine=engine, lazy=True)
```

A test that starts uvicorn itself serves a factory that builds the app the
same way (`uvicorn --factory main:create_test_app`). With `lazy=True` the
first OpenReceive request checks the wallet, and the payment routes answer
`503 WALLET_UNAVAILABLE` until the check passes. A build step that imports
the app with no secrets can do the same.
→ [openreceive_router](https://openreceive.org/guides/api-reference.md#openreceive_router) ·
[openreceive_lifespan](https://openreceive.org/guides/api-reference.md#openreceive_lifespan) ·
[the authorize context](https://openreceive.org/guides/api-reference.md#host-python)

`rate_limiting=True` is for public web shops. Leave it off for point-of-sale,
where many payers share one IP. → [Rate limiting](https://openreceive.org/guides/rate-limiting.md)

A payer who pays and leaves is settled by the next payment request from
anyone, which on a quiet site can be hours later. If fulfillment should not
wait, run one worker, `openreceive notifications --app main:app`, which settles
within a second of the payment. Where you can only schedule commands, run
`openreceive reconcile --app main:app` from cron every minute instead.
→ [When the payer leaves the page](https://openreceive.org/guides/deploying.md#when-the-payer-leaves-the-page) ·
[openreceive notifications](https://openreceive.org/guides/api-reference.md#openreceive-reconcile--openreceive-notifications)

Your app also needs an ordinary order-creation route that validates the cart,
prices with exact decimal math, and returns the order id the page will pass as
the `reference`. OpenReceive never prices from payer input.

The `reference` is a string you choose, and it is the fulfillment identity:
your order id. Use one per thing you fulfill, create it before checkout, keep
it across retries, and never reuse it. OpenReceive never looks inside it, but
the reference still matters:

- `on_paid` commits fulfillment once per reference.
- A new checkout under a reference that already settled is refused with 409.
- A fresh id per page load lets one order be paid twice.

Naming boundary: the Python API is snake_case (`payment_hash`,
`amount_msats`), and so is everything on the wire. The mounted HTTP routes and
the browser snapshots use the same names.

### 5. Render checkout

The `openreceive` package carries the checkout's script and stylesheet, so a
Jinja template needs no npm. Serve them from the installed copy:

```python
from importlib.resources import files
from fastapi.staticfiles import StaticFiles

CHECKOUT_ASSETS = files("openreceive") / "django" / "static" / "openreceive"
app.mount("/checkout-assets", StaticFiles(directory=str(CHECKOUT_ASSETS)), name="checkout-assets")
```

Then render the checkout on the order's own page:

```html
<link rel="stylesheet" href="/checkout-assets/openreceive-checkout.css">
<script type="module" src="/checkout-assets/openreceive-checkout.js"></script>
<openreceive-checkout id="checkout" reference="{{ order.id }}" prefix="/openreceive" resumable
  resume-payment-hash="{{ order.swap_payment_hash or '' }}"></openreceive-checkout>
```

The checkout renders, polls, and settles itself. The script is an ES module:
a plain `<script>` tag runs nothing. A frontend built with React, Vue, Svelte
or Angular uses `@openreceive/react` (or `/vue`, `/svelte`, `/angular`) from
npm instead, with `<Checkout reference={order.id} prefix="/openreceive" />`
and the package's `styles.css`.

The stylesheet is self-contained and scoped: every rule applies only inside
what OpenReceive renders. Serve it without Tailwind processing, and do not
`@import` it into your app's Tailwind entry. Its rules have low specificity,
so your page's styles can override checkout styles.

**With swaps on**, a swap deposit that arrives short or late is refunded on a
later visit, sometimes hours later or from another browser. Keep the swap's
payment hash on the order row, and hand it back as `resume-payment-hash`:

```html
<script type="module">
  const checkout = document.getElementById("checkout");
  let saved = checkout.getAttribute("resume-payment-hash");
  checkout.addEventListener("openreceive-state", ({ detail: { state } }) => {
    if (state.rail !== "swap" || !state.payment_hash || state.payment_hash === saved) return;
    saved = state.payment_hash;
    fetch(`/orders/${checkout.getAttribute("reference")}/swap-hash`, {
      method: "POST",
      body: new URLSearchParams({ payment_hash: saved }),
    });
  });
</script>
```

`/orders/:id/swap-hash` is a route of your own. It checks that the order
belongs to this payer, as your order page does, and that the hash is 64 hex
characters, then saves it in a `swap_payment_hash` column, empty until a swap
starts. Not in browser storage: another browser has none, and a payer who
returns after the swap's half hour would land on the payment methods with the
refund off-screen ([Swap refunds](https://openreceive.org/guides/swap-refunds.md)).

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

Buy a Button is a runnable illustration of the boundary
(`examples/buttons/server/fastapi`).
It is not a template to copy models from. It keeps products, visitors and
orders in SQLite, and the three hooks are the only bridge to OpenReceive. It
is the smallest correct FastAPI integration of the packaged checkout. Map that
shape onto the models in THIS app.

### 6. Verify

```sh
openreceive doctor --app main:app
```

Doctor reads `.env` from the working directory for the variables the
environment does not set, as `uvicorn --env-file .env` does. Under Docker
Compose, run it inside the service, which has the variables from `env_file`:
`docker compose exec web openreceive doctor …`. Never `source` or
`export` `.env` in a shell: the codes contain `&`, and the shell splits the
line and prints the pieces.

`openreceive doctor` checks Python, `NWC_URI`, and swap-provider
configuration. It also probes the wallet relay to confirm the code is
receive-only. With `--app module:attr` (your FastAPI app, the router, or an
`OpenReceiveApp`), it also confirms the migration ran and names any hook still
on a placeholder. Add `--url http://localhost:8000` to confirm the routes are
mounted. Every failing line states its own fix, and the command exits with
code 1 when anything fails. `openreceive debug-report` prints the same output
as a redacted support report.
→ [openreceive doctor](https://openreceive.org/guides/api-reference.md#openreceive-doctor-python)

Then open the checkout in a browser, confirm the payment-method icons and
wallet logos render, and open a wallet's pay tutorial to check its screenshots.
If an image is missing, inspect the console for CSP violations and the Network
panel for failed JavaScript chunks. Allow `data:` in `img-src` and deploy the
complete build output. Do not add image routes, copy package source images, or
use registry `icon_path` / tutorial `path` keys as browser URLs.

Swap credentials (`LSC_URI_*`) stay server-side too. The provider order id and
token live in the attempt's server-only `swap_data` column. They never reach a
response or a log ([Automated swaps](https://openreceive.org/guides/automated-swaps.md)).
