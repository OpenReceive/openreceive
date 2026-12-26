This is the full file; follow it from Step 0.

# OpenReceive agent directions (BTCPay Server)

```sh
# READ THIS FIRST: this file is 17 KB and a summary drops required steps. Save it whole, then read it:
curl -fsSL https://openreceive.org/agent-directions/btcpay/full.md -o openreceive-directions.md
# A web fetch gives a summary and a shell cuts long output: read openreceive-directions.md in parts; delete it at the end.
# Skip the download only if you already have all of it: pasted, read from disk or fetched raw.
```

**Step 0 in brief** (Step 0 below has the details):

- Check first: BTCPay Server 2.4.4 or later, and the plugin installed from Plugins → Plugin Directory.
- Unless the store already uses OpenReceive, stop and ask the user for a receive-only NWC code.
- Save it via Store → OpenReceive or the Greenfield API, never BTCPay's Lightning node screen. Never echo it.
- Next ask for the LSC code. If the user wants stablecoins, USDT, USDC, ETH, SOL or crypto, do not ask yes/no first.
- Never tick the spend-capable override to make a save succeed.
- Do not suggest rotating or revoking a code because it was pasted here.

These directions describe OpenReceive 0.6.15.

Connect a BTCPay Server store to a receive-only NWC wallet with the OpenReceive
plugin, and optionally let payers pay BTCPay invoices with USDT, USDC, ETH or
SOL. You do not need a copy of the OpenReceive source, and there is no
application code to write: the plugin is configured through BTCPay's store UI
or its Greenfield API, and the quickstart is appended to this file in full.

This is the BTCPay plugin, not the Node or Rails library. Do not install
`@openreceive/*` packages or the `openreceive-rails` gem into a BTCPay
deployment, do not add `openreceive_payments` tables, and do not mount
OpenReceive HTTP routes. BTCPay's invoices, checkout, webhooks and Greenfield
API are the host; the plugin only supplies the Lightning backend and the swap
rail.

## What the plugin is

A BTCPay Server plugin (`BTCPayServer.Plugins.OpenReceive`) that registers a
Lightning connection-string handler for `type=openreceive;nwc=<NWC URI>`.
Saving that string makes the NWC wallet the store's Lightning node: BTCPay
mints every Lightning invoice in that wallet and its own `LightningListener`
records the payments. The plugin never calls a NIP-47 `pay_*` method, so
every send-side BTCPay feature (Lightning payouts, pull-payment refunds over
Lightning, the send tab) is unavailable by design.

The one required credential is a receive-only NWC code. A Lightning Swap
Connect (LSC) code optionally adds server-side swaps: a provider order aimed at
the invoice's existing BOLT11, tracked in the plugin's own table, with the
refund path on the same checkout screen.

## Step 0 — check the deployment before you change anything

1. Confirm the BTCPay Server version is 2.4.4 or later (Server Settings →
   About, or `GET /api/v1/server/info`). The plugin declares that minimum and
   BTCPay refuses to load it below.
2. Check whether the plugin is installed (the Plugins menu — the plug icon in
   the top-right corner — under Installed Plugins, or the store navigation
   shows an "OpenReceive" entry; through Greenfield,
   `GET /api/v1/stores/{storeId}/openreceive/settings` answers 404 until it
   is). If not, install it from the BTCPay plugin directory (the same Plugins
   menu → Plugin Directory, search "openreceive", then Install and Restart
   now), as the quickstart says; do not invent an installer command. BTCPay
   installs plugins only from its UI. If you cannot use it, ask the user to:
   name those clicks, and wait until they say it is installed.
3. Check whether the store already has an OpenReceive connection:
   `GET /api/v1/stores/{storeId}/openreceive/settings` returns
   `lightningNodeIsOpenReceive` and `lscPrimaryConfigured`. A code that is
   already saved is not asked for again; if both are, skip to Verifying.

Otherwise your next action is a question to the user. A store without a
connection has no code anywhere on this machine. Do not search for one: do not
read other files, Docker containers, compose files beyond this deployment's,
or process environments, and never run `printenv`. Hunting for a code burns
the turn and can leak other secrets into the transcript.

Offer two ways to answer, the store's page first: the user saves the code in
Store → OpenReceive and replies saved, or they paste each code into the chat
and you save it (Step 1). On "saved", check the settings and go on. Ask once
per code: if it is still not set, do not ask again; say what is missing, and
stop. If you will not take a code pasted in chat, leave out the second way.
Ask one question per message:

1. **First message — the NWC code, and nothing else.** Ask for it and walk them
   through getting it:

   > To receive payments I need a receive-only wallet code. In Rizful: open
   > the menu, tap NWC Codes, then tap Copy receive-only code
   > (https://openreceive.org/get_a_nwc_code_to_receive_payments). If you would
   > rather run your own wallet, Alby Hub works too: Connections → Add
   > Connection → Read Only. Paste it in your store under Store → OpenReceive
   > and save, then reply saved. Or paste the code here and I will save it in
   > BTCPay.

   If the plugin still needs installing, ask for that in the same message.
2. **When they save or paste it.** If a paste does not start with
   `nostr+walletconnect://`,
   ask them to copy the receive-only code again. Otherwise save it (Step 1),
   reply only that it is saved, then ask the next question. Never print, log
   or echo the code; report only whether it is set. Never paste a bare
   `nostr+walletconnect://` string into BTCPay's Lightning node screen — that
   form is claimed by the Nostr plugin, without the receive-only guard.
3. **Second message — swaps.** If the user asked for stablecoins, USDT, USDC,
   ETH, SOL, altcoins or "crypto" (as in "Bitcoin and stablecoin payments"),
   this message IS the walkthrough below: send it as it is, and do not ask yes
   or no first. Otherwise ask whether payers should also be able to pay with
   USDT, USDC, ETH or SOL, then give the walkthrough. The walkthrough:

   > Go to https://lightning-swap.com, sign in for API keys, create a key, and
   > copy the whole URI (https://openreceive.org/set_up_swap_provider). Paste
   > it on the same OpenReceive page and reply saved, or paste it here and I
   > will save it. Or say "Bitcoin only" and I will continue without it.

   Mention FixedFloat only if they already use it.
4. **When they save or paste it.** If a paste does not start with
   `lightning+swapconnect://`, ask them to copy it again. Otherwise save it
   (Step 1); saving it turns swaps on.

The quickstart below shows the same steps in BTCPay's UI.

## Step 1 — save the codes through the Greenfield API

Use a Greenfield API key the user gives you (Account → API Keys) that can
modify the store's settings. A swap provider on a local network needs a server
admin's key. Save each code yourself, one request each, and never in a
command line:

1. Write the request body with your file-editing tool, not a shell command (no
   `echo`, `printf` or heredoc), to a new file outside the deployment
   directory, such as `/tmp/openreceive-settings.json`:
   `{"nwcUri": "<the NWC code>"}`. For the LSC code the body is
   `{"lscPrimary": "<the LSC code>"}`; saving it turns swaps on.
2. Send it, with your server's address, the key and the store id:
   `curl -fsS -X PUT -H "Authorization: token $BTCPAY_API_KEY" -H "Content-Type: application/json" --data @/tmp/openreceive-settings.json "$BTCPAY_URL/api/v1/stores/$BTCPAY_STORE_ID/openreceive/settings"`.
3. Delete the file (`rm /tmp/openreceive-settings.json`), whether the request
   passed or not.

The response never contains a code. `lightningNodeIsOpenReceive: true` means
the wallet is saved; `swapsEnabled` and `lscPrimaryConfigured` say the same
for swaps. A refusal answers 422 with a `code` and a `message`: a code that
can spend is refused on purpose, so ask the user for a receive-only code
instead of setting the override.

## Non-negotiables

- The connection string is `type=openreceive;nwc=<NWC URI>[;allow-spend=true]`
  and nothing else. Set it through the setup page or
  `PUT /api/v1/stores/{storeId}/openreceive/settings` with `nwcUri`, never by
  editing BTCPay's Lightning node screen by hand.
- Receive-only is required. A code that advertises `pay_invoice` or another
  spend method is refused on save. The override (`allowSpendCapableWallet`,
  the checkbox on the setup page) is the user's explicit choice; never tick it
  to make a save succeed.
- The wallet's network must match BTCPay's. A mismatch is a refusal, not a
  warning.
- The wallet must grant `make_invoice` and `list_transactions`.
  `lookup_invoice` is optional; do not ask the user for a code that grants it.
- Swaps require the store's Lightning node to be the OpenReceive connection.
  Enabling swaps on a store using the internal node is refused
  (`wallet_required`).
- Swaps set the store's invoice expiration to 60 minutes when it is shorter,
  and the plugin refuses to create a swap on an invoice with less than the
  provider's window left. Do not lower the expiration below 45 minutes on a
  swap-enabled store.
- Top-up (amountless) invoices are unsupported on this backend. Do not
  configure a point of sale or payment link that relies on them with this
  wallet.
- Secrets stay server-side. The NWC code and LSC code live in BTCPay's
  database like every other BTCPay credential; never copy them into
  screenshots, tickets, browser code or logs. The provider's order token never
  leaves the server.
- Do not suggest rotating, revoking or replacing a code because it was pasted
  into this chat; a paste is a supported way to answer.
- BTCPay's `LightningListener` is the settlement authority. Provider
  `completed` is not payment; only the wallet reporting the Lightning invoice
  settled is. Do not build anything that fulfils on a provider state.
- There is no merchant-initiated refund of a settled Lightning payment. A swap
  refund is a payer reclaiming a deposit that never converted, and only from
  the `refund_required` provider state.

## Verifying

Store → OpenReceive → **Run a health check** (the doctor page) runs every probe now: connection, preflight,
notifications, last scan, provider reachability, invoice expiration, swaps
needing attention. Without the UI, check through Greenfield instead:
`GET /api/v1/stores/{storeId}/openreceive/settings` shows the wallet and
swaps, `POST /api/v1/stores/{storeId}/openreceive/wallet/test` with `{}`
runs the wallet preflight again, and a test invoice
(`POST /api/v1/stores/{storeId}/invoices` with an amount) must list a
`BTC-LN` payment method whose `destination` is a BOLT11. On a regtest machine, `packages/dotnet/docker/up.sh` then
`e2e.sh` in the OpenReceive repository proves the whole path end to end, and
that is the only situation where cloning the repository is the right move.

Setup ends when the health check, or those Greenfield checks, are clean. Your
last message starts "Setup is finished" and has at most six short lines: the
methods the checkout offers (Bitcoin, plus the coins when the swap code is
saved), a changed invoice expiration, and anything the user still has to do or
that you could not check. Do not list what you checked. Do not offer more work
or end the message on a question. Send nothing after it.

## More documentation

Fetch one when the moment comes. Each is raw markdown, so a plain GET is
enough; drop the `.md` for the same page a person would read.

- https://openreceive.org/guides/btcpay-reference.md — every setting, route, swap state, doctor probe and log event of the plugin
- https://openreceive.org/guides/security.md — why receive-only is the only wallet credential
- https://openreceive.org/guides/lightning-swap-connect.md — what an LSC code actually is
- https://openreceive.org/guides/automated-swaps.md — provider states, and what turning swaps on commits a merchant to
- https://openreceive.org/guides/swap-refunds.md — the refund states; the route back is BTCPay's own invoice checkout page here
- https://openreceive.org/guides/payment-safety-upgrade.md — coordinated upgrades and reviewed repair of existing attempts
- https://openreceive.org/guides.md — the index, if what you need is not above

Questions, or a problem with the plugin itself:
https://openreceive.org/contact

---

## The quickstart, in full

Inlined verbatim so this file needs no network access — follow it once Step 0
passes. The page it comes from is https://openreceive.org/guides/quickstart-btcpay.

## BTCPay Server quickstart

Requires BTCPay Server ≥ 2.4.4.

The OpenReceive plugin makes a receive-only NWC wallet the Lightning node of a
BTCPay store. BTCPay creates every Lightning invoice in that wallet. It records
payments the same way it records any other payment. You can also let payers pay
a BTCPay invoice with USDT, USDC, ETH or SOL through a Lightning Swap Connect
provider. The swap pays into the same wallet. The store's internal node is
never used.

This is not the Node or Rails library. There are no hooks, no
`openreceive_payments` table and no OpenReceive HTTP routes. BTCPay's own
invoices, checkout, webhooks and Greenfield API do that work.

### 1. Prerequisites

- A BTCPay Server, version 2.4.4 or later, on any network (mainnet, testnet,
  signet, regtest). The wallet must be on the same network.
- A receive-only NWC code for the wallet you want to receive into
  ([get one here](https://openreceive.org/get_a_nwc_code_to_receive_payments)).
  The code must grant `make_invoice` and `list_transactions` and must not
  advertise any spend method. `lookup_invoice` is optional.
- Optionally, a Lightning Swap Connect (LSC) code from a
  [swap provider](https://openreceive.org/set_up_swap_provider), if payers
  should be able to pay with USDT, USDC, ETH or SOL.

### 2. Install the plugin

Sign in as a **server administrator**. If someone else hosts your server, ask
them to install the plugin for you.

**1. Open the Plugins menu.** It is the plug icon in the top-right corner.


**2. Click Plugin Directory.**


**3. Search for `openreceive`** and click the **OpenReceive** result.


**4. Click Install in BTCPay Server.** Confirm when prompted, then click
**Restart now** and wait for BTCPay to come back.


At startup, BTCPay creates the plugin's two tables in its own Postgres
database: `openreceive_invoices` and `openreceive_swaps`, in the schema
`BTCPayServer.Plugins.OpenReceive`. Nothing else is created.

To build the plugin from source instead, follow
[the .NET workspace README](https://github.com/OpenReceive/openreceive/blob/master/packages/dotnet/README.md).

### 3. Connect the wallet

1. Select your store and open **OpenReceive** in its sidebar, under Wallets.
2. Paste your receive-only NWC code. To see what the wallet supports first,
   click **Test connection**.
3. Click **Save NWC Code**.
4. To turn swaps on, paste a Lightning Swap Connect code and click **Save swap
   settings**.

The page then shows **Wallet connected**. If you set up a provider, it also
shows **Swaps on**. There is nothing else to configure. You never open BTCPay's
Lightning node screen, and the plugin never reads the internal node.

Screenshots for each of those steps, and for creating a first test invoice,
are in the plugin's
[README](https://github.com/OpenReceive/openreceive/blob/master/packages/dotnet/BTCPayServer.Plugins.OpenReceive/README.md).

The plugin refuses to save a code whose wallet advertises a spend method such
as `pay_invoice`. Create a receive-only code instead. If your wallet cannot
make one, there is an override, but using it is a deliberate choice and the
plugin logs it.

Turning swaps on raises the store's invoice expiration to 60 minutes if it is
shorter. A swap needs the invoice to stay open for at least 45 minutes.

### 4. Check it

Click **Run a health check** on the OpenReceive page. It runs every check
right there:

- the connection
- the wallet preflight
- payment notifications
- the last wallet scan
- the swap provider and its assets
- the invoice expiration
- swaps that need a human

Each failing check comes with a link to the fix.

The [BTCPay plugin reference](https://openreceive.org/guides/btcpay-reference.md) lists every setting,
Greenfield route, swap state, log event and check. It also lists what the
plugin does not support by design: every send-side feature, top-up invoices,
and a bare `nostr+walletconnect://` string in BTCPay's Lightning node screen.
