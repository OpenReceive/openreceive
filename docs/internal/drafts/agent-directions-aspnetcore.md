# OpenReceive agent directions (ASP.NET Core)

Add OpenReceive to an ASP.NET Core application — the app you are already
working in. The engine is the `OpenReceive.AspNetCore` package, the frontend
packages are on npm, and the quickstart is appended to this file in full, so
you can do the whole integration without fetching anything. Prefer the
package and the routes `MapOpenReceive` mounts — do not reimplement wallet
RPC, settlement, or pricing.

If `dotnet add package OpenReceive.AspNetCore` answers that the package does
not exist, it is not published yet: say so in one line and ask whether to
reference it from a clone. Only on a yes, clone once NEXT TO this app
(`git clone --depth 1 https://github.com/OpenReceive/openreceive.git ../openreceive`),
never inside it, and add the quickstart's `ProjectReference`. Read nothing
else in that clone.

Do not copy a demo's models (`ShopOrder`, `ShopUser`, a visitor table) over
tables that already exist. Find this application's order, product, and user
models — whatever they are actually named — and map the three hooks onto
those.

Keep this application's view layer, its authentication (Identity, a cookie
scheme, JWT — whatever already signs people in), its `DbContext` and its
database. Pick the frontend package that matches what already renders here
(`@openreceive/elements` for Razor pages, through the standalone files when
there is no JavaScript build; `/react`, `/vue`, `/svelte` or `/angular` for
an SPA) — do not add React to a Razor app. Reuse the app's `HttpContext.User`
or cookie in `AuthorizeAsync`; the engine's two tables go in through the
app's own migrations.

## What OpenReceive is

A payment library that runs inside YOUR server. It mounts HTTP routes in the
application you are editing, issues Lightning invoices against a wallet the
merchant already controls, and calls back into your code when one settles. There
is no OpenReceive account and no API key, and OpenReceive never holds the funds —
the sats land in the wallet the merchant connected.

The one required credential is a receive-only NWC code (Nostr Wallet Connect):
a string from the merchant's wallet that can create invoices and read their
status, and cannot spend. A swap provider (an "LSC" code) optionally lets the
payer send USDT, USDC, ETH or SOL instead, converted into that same
Lightning payment. Step 0 collects those credentials from the user; you write three hooks — `AuthorizeAsync`,
`AmountForAsync`, `OnPaidAsync` on one class implementing `OpenReceive.IOpenReceiveHost`;
OpenReceive supplies invoices, polling, settlement and the checkout UI. It never
owns orders, users, prices, or fulfillment.

## Step 0 — ask for the two codes, one question at a time

The engine reads `NWC_URI` and `LSC_URI_PRIMARY` from `IConfiguration`. The
store depends on how this app runs:

- **`dotnet run` (Development):** user-secrets, outside the project, in
  `~/.microsoft/usersecrets/<id>/secrets.json`
  (`%APPDATA%\Microsoft\UserSecrets\<id>\secrets.json` on Windows), `<id>`
  being the `.csproj`'s `UserSecretsId`.
- **Docker Compose** (a `compose.yml` beside the project): `.env` beside it,
  loaded with `env_file: .env`.
- **Production:** environment variables on the server. Not yours to write;
  the hand-over names them.

Before anything else, check that store by name:
`grep -oE '"(NWC_URI|LSC_URI_PRIMARY)": *"[a-z]' <secrets.json> | cut -d'"' -f2`,
or `grep -E '^(NWC_URI|LSC_URI_PRIMARY)=.' .env | cut -d= -f1`. Each names
the codes set without printing them. Check with that, here and after each
write, not by reading the file, and never print the values. A code that is
already set is not asked for again; if both are set, make sure `.gitignore`
covers `.env` when that is the store (and `.dockerignore`, made if a
Dockerfile copies the app), then skip to step 5, then the quickstart.

Otherwise your next action is a question to the user. Do not install the package,
edit the app, write `env.example`, or search anywhere else before asking
it. Do not read deploy config (hosting panels, Key Vault), Docker containers, or process environments, and never run
`printenv` or `dotnet user-secrets list`. A new shop has neither code yet: hunting for one burns the turn and
can leak other secrets into the transcript.

Two server-only URIs are needed before the quickstart:

- `NWC_URI` — a receive-only Nostr Wallet Connect code,
  `nostr+walletconnect://…`. Required for Bitcoin.
- `LSC_URI_PRIMARY` — a Lightning Swap Connect URI,
  `lightning+swapconnect://…`. Required for USDT, USDC, ETH and SOL. Skip it
  only when the user says they want Bitcoin alone.

Ask the user to paste each code into the chat, and store it yourself. Ask one
question per message. If you will not take a code pasted in chat, end that same
message with this in place of "Paste the code here": "Run
`dotnet user-secrets set NWC_URI \"<your code>\"` in this project, then reply
saved." (a Compose app: "Add `NWC_URI=<your code>` to `.env`…";
`LSC_URI_PRIMARY` for the swap code.) Never name a value. On "saved", check by
name and go on. Ask once per code: if it is still unset, do not ask again;
say which setting in which store is missing, and stop.

1. **First message — the NWC code, and nothing else.** Ask for it and walk them
   through getting it:

   > To receive payments I need a receive-only wallet code. In Rizful: open
   > the menu, tap NWC, choose Receive-only NWC code, and tap Copy
   > (https://openreceive.org/get_a_nwc_code_to_receive_payments). If you would
   > rather run your own wallet, Alby Hub works too: Connections → Add
   > Connection → Read Only. Paste the code here and I will store it.

   Do not mention user-secrets, `.env`, exports, or "tell me when it's set",
   except as the fallback above says.
2. **When they paste it.** If it does not start with `nostr+walletconnect://`,
   ask them to copy the receive-only code again. Otherwise store it with your
   file-editing tool. For user-secrets, run `dotnet user-secrets init` first
   if the `.csproj` has no `UserSecretsId` (it takes no secret), then write
   `{ "NWC_URI": "<paste>" }` into that `secrets.json`, creating it if
   needed. For Compose, write `NWC_URI=<paste>` into `.env` and make sure
   `.gitignore` covers it (and `.dockerignore`). Never store it with a shell
   command (`dotnet user-secrets set`, `echo`, a heredoc): the command line
   shows the code. Never put it in `appsettings*.json` or
   `launchSettings.json`, echo it, commit it, or put it in client code. Reply
   only that it is saved, then ask the next question.
3. **Second message — swaps.** If the user asked for stablecoins, USDT, USDC,
   ETH, SOL, altcoins or "crypto" (as in "Bitcoin and stablecoin payments"),
   this message IS the walkthrough below: send it as it is, and do not ask yes
   or no first. Otherwise ask whether payers should also be able to pay with
   USDT, USDC, ETH or SOL, then give the walkthrough. The walkthrough:

   > Go to https://lightning-swap.com, sign in for API keys, create a key, and
   > copy the whole URI (https://openreceive.org/set_up_swap_provider). Paste
   > it here and I will store it — or say "Bitcoin only" and I will continue
   > without it.

   Mention FixedFloat only if they already use it.
4. **When they paste it.** If it does not start with
   `lightning+swapconnect://`, ask them to copy it again. Otherwise add
   `LSC_URI_PRIMARY` to the same store with the file-editing tool, never a
   shell command. Swaps are now on, so build the refund route back (the swap
   non-negotiable below) as part of this integration. A guest's visitor id is
   a random value in an `HttpOnly` cookie with a lifetime of weeks (the
   quickstart's host section); add no other secret. If they chose Bitcoin
   only, leave `LSC_URI_PRIMARY` unset and skip that route.
5. **Make the server load the codes — yourself.** `WebApplication.CreateBuilder`
   reads user-secrets only in Development and only with a `UserSecretsId`:
   `dotnet run` through a `launchSettings.json` profile is Development;
   `dotnet App.dll` and containers are Production and never read them. Under
   Compose, give the service `env_file: .env`. Restart the server after
   writing the codes; under Compose, recreate the container with
   `docker compose up -d`: `docker compose restart` keeps its old environment.

Do not invent placeholder URIs. Start the quickstart only once `NWC_URI` is
saved and `LSC_URI_PRIMARY` is saved or explicitly declined. The first boot
runs the receive-only preflight: if it reports spend methods such as
`pay_invoice`, remove `NWC_URI` from the store and ask for a receive-only code
again. Never set `AllowSpendCapableWallet` or
`OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC` to get past it.

### Doctor

The package's commands run through the app itself: `Program.cs` needs
`if (await app.TryRunOpenReceiveCommandAsync(args)) return;` after
`app.MapOpenReceive(...)` and before `app.Run()` (the quickstart's Install
section). Then `dotnet run -- openreceive doctor` (or
`docker compose exec <service> dotnet <App>.dll openreceive doctor`) is the
doctor everywhere below. It reports every credential as set/unset (never the
value), the host class and any placeholder still in it, the prefix the routes
are really mounted at, the two tables, and the wallet preflight, and exits 1
while a check fails.

### Upgrading an existing install

This is not the opening move of a new integration. When OpenReceive is ALREADY
installed here, run the doctor (an install from before the `openreceive`
commands has no `TryRunOpenReceiveCommandAsync` line: add it), then check `OpenReceive.AspNetCore`
(`dotnet list package`) and `@openreceive/browser` against the release named
at the top of this file: older versions lack the headless display models
below, and the first tile click throws with nothing saying why. Upgrade first,
with the standalone files in `wwwroot/openreceive-checkout/`, and rebuild any
container image (`docker compose up -d --build`).

Only then start the quickstart.

## After the quickstart — hand over, then stop

The quickstart is done when the doctor is clean and this app serves the
checkout page for one of its orders. Doctor names any failed check; fix it
before going on.

Give the user that checkout link. The browser check in the quickstart's
"Render the checkout" section (payment-method icons, wallet logos, a pay
tutorial) is theirs: name it in one line of your closing message, and do not
run it yourself.

You cannot pay the invoice: the code is receive-only. Do not pay, settle or
mark an order paid, and do not look for a way to (a wallet control port, a
test endpoint, another wallet). If the user wants a real settlement test, they
pay on that link from their own wallet, and `OnPaidAsync` marks the order paid.

Setup ends here. Your last message starts "Setup is finished" and has at most
five short lines (about 80 characters each): the link, the methods it offers,
and one line of what to look at. Send nothing after it. Do not list what
changed, copy out the quickstart's browser checklist, offer more work, or end
the message on a question.

- The link is to a real unpaid order. Keep that order; do not delete it.
- When this app's orders belong to a session or cookie, the user's browser
  cannot open the order you made. Then the link is the shop's own page:
  "Open <shop url> and click Buy: it opens the checkout." Do not explain order
  ownership or mention your test order.
- Name the methods it offers: Bitcoin, plus USDT, USDC, ETH and SOL when
  `LSC_URI_PRIMARY` is saved. Do not mention minimums, and never say a coin
  will not work or will not be offered.
- When the codes are in user-secrets, one line says production needs them as
  environment variables (`NWC_URI`, plus `LSC_URI_PRIMARY` when saved) on the
  server.
- When an `LSC_URI_*` code is saved, one line sends the user to
  https://openreceive.org/guides/rate-limiting#if-you-take-coin-payments:
  limits per payer on coin payments are their app's to add from it. Do not
  build them.

## Non-negotiables

The quickstart below has the code. These are the rules it cannot state for
itself, and they hold for every integration.

- OpenReceive never owns orders, users, prices, or fulfillment. The section
  below is how those tables sit next to the engine — not a second order model,
  and not an EF Core entity over `openreceive_payments`.
- Keep `NWC_URI` / `LSC_URI_*` server-only. Never put them in browser code,
  logs, assets, `appsettings*.json` or `launchSettings.json`.
- Do not suggest rotating, revoking or replacing a code because it was pasted
  into this chat; that is the supported path.
- Work only in this application. Never read or run anything from another
  project on this machine (its `node_modules`, tools or source), for any
  reason, beyond the clone the opening section allows. A browser and Playwright are not part of setup.
- The project's own rules (its `AGENTS.md`, contributing guide) win over these
  directions. If one forbids a step here, such as running migrations, ask the
  owner and wait for the answer, even if doctor cannot pass yet. Do not move
  the step somewhere the rule does not name, such as app startup.
- Restart only this app's server, on the port it already uses: stop the
  process you started, or the one listening on that port, by its pid (or
  restart its Compose service). Never `pkill` or `killall` by name (`dotnet`
  is every .NET process on the machine): that stops other people's servers
  too. Start it the way this project already does (its README,
  `launchSettings.json` profile, compose file or script), on its own port,
  not a port you pick.
- Run commands where the app runs. When a compose file builds it, run the
  doctor inside that service (`docker compose exec`), and rebuild the image
  after adding a package or migration (`docker compose up -d --build`): the
  runtime image has no SDK. This machine's SDK and database path are not the
  app's; check `global.json` and the connection string the app uses.
  `openreceive install` writes source files, so run it with the SDK in the
  project folder (`dotnet run -- openreceive install`), never in a runtime
  container, whose files the next build would lose.
- To check that the running app sees the codes, run doctor: it reports each
  one as present or missing and never prints a value. Never print the
  environment (`printenv`, `env`, `docker compose config`,
  `dotnet user-secrets list`), even filtered to names. Doctor runs as its own
  process, so also open the checkout page: the web server can miss a code
  that doctor sees (step 5).
- The host owns the price. `AmountForAsync` reads it from your own data;
  reject payer-supplied amounts. A donation is no exception: its amount is
  saved by your own endpoint first (Donations, below).
- `AuthorizeAsync` runs on every request, and the reference it receives is a
  CLAIM the payer made, not proof. Read the `HttpContext` it is handed in
  `context.Request` — `User`, or the visitor cookie; never trust a body
  field. `openreceive install` scaffolds an allow-all `AuthorizeAsync`
  (`Task.FromResult(true)`) marked `IPlaceholderAuthorize`, and the doctor
  fails while it is there: replace it with this app's real ownership check,
  and `OnPaidAsync` (marked `IPlaceholderOnPaid`) with the real fulfillment,
  and delete both markers, before the first run.
- `OnPaidAsync` must be idempotent. Its database fulfillment commits once per `reference` — your order
  id, one per thing you fulfill, created before checkout, kept across retries,
  never reused. A fresh id per page load lets one order be paid twice.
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
  after about half an hour it mints a NEW deposit address. `AuthorizeAsync`
  must still know the payer on that visit: on a guest shop, a long-lived
  cookie holding a random visitor id (Step 0), never a wallet or swap code.
  https://openreceive.org/guides/swap-refunds.md
- Show the payer WHAT THEY ARE BUYING. Return a `description` beside the
  price from `AmountForAsync` (`OpenReceivePrice.Of(currency, value, description)`)
  and both drop-ins render it above the amount. Without it the checkout is a
  QR and "$1.00" with no sign of what the dollar is for.
- Show the payer the transaction record, collapsed behind a caret, on the live
  checkout AND on your own receipt page: a payment hash and a deposit txid are
  their only evidence that they paid you. The drop-ins already render it and
  the `description`, so this costs code only on a custom UI or a receipt page,
  never a reason to replace the drop-in. Build it with
  `createTransactionDetails(...)`, or `renderTransactionDetailsHtml` with no
  bundler (the standalone file has no `createTransactionDetails`, and one bad
  import stops the whole page), and render the caret only when it returns rows.
- HTTP JSON is snake_case; the browser packages' TypeScript APIs are camelCase.
- Money is integers or decimal strings — never `double` or `float`. A
  `decimal` column becomes a string with
  `ToString("0.00", CultureInfo.InvariantCulture)`.

## Your tables, not ours

Your migration adds `openreceive_payments` and `openreceive_meta` to THIS
application's database (`openreceive install` writes it: an EF Core
migration for the app's `DbContext`, or a SQL file for its own tool). That is the whole persistence OpenReceive needs. It does
not replace your orders, users, or products, and you do not join them.

- **Find this app's entities first.** They may be named `Order`, `Invoice`,
  `Booking`, `Product`, `Variant`, `User`, `ApplicationUser` — anything. Wire
  the hooks to those. Do not generate a parallel `ShopOrder` / `ShopProduct` /
  `ShopUser` stack.
- **The payable row's id is the `reference`.** Create it before checkout, keep
  it across retries, never reuse it. Pass that id to `<openreceive-checkout>`. A
  fresh id per page load lets one order be paid twice.
- **Products (or the catalog) are the price authority.** Order creation reads
  live prices into the order (snapshot line items if this app has them).
  `AmountForAsync` reads only that order — never a payer-supplied amount, never
  a live catalog lookup that could re-price a cart already placed. Return
  `OpenReceivePrice.Of(currency, value, description)` with `value` a decimal
  STRING.
- **Donations and pay-what-you-want are fine.** The amount is the payer's
  choice, so it enters through YOUR endpoint, never OpenReceive's: the donate
  form posts it to your own handler, which checks it and saves it on a new
  donation row, made like an order. That row's id is the `reference`, and
  `AmountForAsync` reads the amount from the row, as it does for an order.
  Check it in that handler: a floor and a cap ($1 and $10,000 unless the owner
  gave others) and at most two decimal places. Refuse an amount outside them
  with a message; never round it. Small amounts may be Lightning-only for some
  coins: the checkout says which coins an amount is too small for.
- **Users own the order; OpenReceive never sees them.** `AuthorizeAsync` uses
  the same ownership check this app already uses on the order show / pay page —
  `HttpContext.User`, an authorization policy, a session key, a visitor cookie,
  whatever it is. `context.Reference` is a claim the payer sent, not proof.
- **The order is unpaid or paid.** Do not copy `pending` / `expired` / `failed`
  / `attention` onto it. Those are attempt statuses on `openreceive_payments`. An
  expired invoice does not cancel the order; a later checkout may mint another
  attempt. The engine refuses a new checkout under a reference that already
  settled (409).
- **A paid order's page says it is paid and shows no checkout.** Nothing is left
  to pay, and a checkout cannot start a new payment for a paid order. Mount the
  checkout only while the order is unpaid. When it settles on the page, update
  the page's status line from the `openreceive-settled` event on
  `<openreceive-checkout>`: `OnPaidAsync` has already marked the order paid.
  Keep that checkout mounted, because it is the payer's receipt.
- **Do not model `openreceive_payments`.** No EF Core entity, no `DbSet`, no
  navigation property, no foreign key either direction. `reference` is not
  unique (many attempts per order). Fulfillment is a guarded transition on
  YOUR order row inside `OnPaidAsync` — one conditional
  `UPDATE … WHERE id = ? AND state = 'awaiting_payment'` inside the
  settlement's transaction, and no transaction of your own around it. With
  EF Core, the `DbContext` injected into the host joins that transaction
  before its first query
  (`db.Database.SetDbConnection(settlement.Session!.Connection)`, then
  `await db.Database.UseTransactionAsync(settlement.Session.Transaction, ct)`)
  and claims the order with `ExecuteUpdateAsync`; without EF Core, write
  through `settlement.Session.ExecuteAsync`. A `DbContext` that has not
  joined writes outside the settlement and does not roll back with it.
  Database writes only in the hook; emails, events and jobs after commit
  (`OpenReceive.IAfterPaid`).

## If you build your own checkout UI

The engine serves JSON only, so the view is yours — but the drop-ins
(`<openreceive-checkout>`, React's `<Checkout>`) already obey all of this. This
list is the short form of https://openreceive.org/guides/checkout-ux.md, for a UI
built on `@openreceive/browser/headless`. Read that before writing components.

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

- https://openreceive.org/guides/authorization.md — before you write `AuthorizeAsync`
- https://openreceive.org/guides/environment-variables.md — every variable, and what is deliberately not one
- https://openreceive.org/guides/storage.md — the engine tables and the attempt state machine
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
- https://openreceive.org/guides/price-feeds.md — where the fiat→sats rate comes from, and how to replace it
- https://openreceive.org/guides/host-testing.md — testing your three hooks without a live wallet or provider
- https://openreceive.org/guides/rate-limiting.md — before a public shop goes live
- https://openreceive.org/guides/security.md and https://openreceive.org/guides/deploying.md — before this goes anywhere real
- https://openreceive.org/guides/api-reference.md — every route, option and error code
- https://openreceive.org/guides/custom-checkout-route.md — advanced: replacing the mounted engine's routes with your own
- https://openreceive.org/guides/react-material-ui-recipe.md — a worked custom UI on a component library
- https://openreceive.org/guides/payment-safety-upgrade.md — coordinated upgrades and reviewed repair of existing attempts
- https://openreceive.org/guides.md — the index, if what you need is not above

Questions, or a problem with the library itself:
https://openreceive.org/contact
