# OpenReceive agent directions (nopCommerce)

Install the OpenReceive payment plugin in the nopCommerce store you are
working in. Preserve its theme, customers, products, orders and prices. The
plugin is a release ZIP (`Payments.OpenReceive`) that brings the OpenReceive
.NET engine with it: do not clone the OpenReceive repository, do not build
the plugin from source, and do not write payment code of your own.

The one required credential is a receive-only NWC code (Nostr Wallet Connect):
a string from the merchant's wallet that can create invoices and read their
status, and cannot spend. A swap provider (an "LSC" code) optionally lets
customers pay with USDT, USDC, ETH or SOL instead; the provider converts the
payment to BTC over Lightning in the merchant's connected wallet. Available
assets and networks depend on the provider.

nopCommerce has no command line for its admin. You put the plugin in place
and restart the store; the merchant installs it and saves the codes in the
admin, in their own browser. The codes never pass through you.

## Step 0 — find the store and its nopCommerce line

Find how this store runs: the folder the application runs from (it holds
`Nop.Web.dll` and a `Plugins/` folder), or the container that runs it (the
official image runs from `/app`), or, in a source checkout, the solution's
`src/Presentation/Nop.Web/Plugins/` output folder. Read the line from
`Nop.Core.dll`'s version, the image tag, or `NopVersion.CURRENT_VERSION` in
the source: OpenReceive supports **5.00** and **4.90**. On any other line,
say which line the store runs and stop.

If `Plugins/Payments.OpenReceive/plugin.json` already exists, the plugin is
already there: skip to Step 2.

## Step 1 — put the plugin in place

Download the ZIP for the store's line from
https://github.com/OpenReceive/openreceive/releases/latest:
`openreceive-nopcommerce-<version>.zip` for 5.00,
`openreceive-nopcommerce-4.90-<version>.zip` for 4.90. Then either:

- unzip it so that `Plugins/Payments.OpenReceive/plugin.json` exists in the
  folder the store runs from (in a container: `docker cp` the unzipped
  `Payments.OpenReceive` folder to `/app/Plugins/`), and restart the
  application the way this project restarts it; or
- tell the merchant to upload the ZIP in **Configuration → Local plugins →
  Upload plugin or theme** and click **Restart application** in the admin's
  header.

The folder holds compiled assemblies; do not add it to the store's solution
or project files. If the project's own rules (its `AGENTS.md`, contributing
guide, deploy process) forbid adding plugins by hand, ask the owner and wait.

## Step 2 — the merchant installs and configures it

Give the merchant these steps, in one message:

1. **Configuration → Local plugins**: find **Bitcoin Lightning
   (OpenReceive)**, click **Install**, then **Restart application to apply
   changes**.
2. **Configuration → Payment methods**: mark it active and click
   **Configure**.
3. Paste a receive-only NWC code and click **Save**. To get one in Rizful:
   open the menu, tap NWC, choose Receive-only NWC code, and tap Copy
   (https://openreceive.org/get_a_nwc_code_to_receive_payments). Alby Hub
   works too: Connections → Add Connection → Read Only.
4. Optional, for USDT, USDC, ETH or SOL: on lightning-swap.com, sign in for
   API keys, create a key, copy the whole URI
   (https://openreceive.org/set_up_swap_provider), and paste it as the
   primary swap code on the same page. If the user asked for stablecoins or
   coins other than Bitcoin, this step is not optional: say so. Mention
   FixedFloat only if they already use it.

The page asks the wallet before it saves the code: a code that cannot make
invoices, or one that can also spend, is refused and nothing is saved. If the
merchant reports spend methods such as `pay_invoice`, they need a receive-only
code instead. Ask them to tell you when the page's status report shows the
wallet code saved and the wallet preflight ok, or to paste the status report
(it shows codes as saved or not, never their values).

Do not ask the merchant to paste a code into this chat: there is nowhere for
you to store it. Never write a code into `appsettings.json`, the database,
nopCommerce's settings or any file yourself.

## Step 3 — hand over, then stop

You cannot pay an invoice: the code is receive-only. Do not pay, settle or
mark an order paid, and do not look for a way to (a wallet control port, a
test endpoint, another wallet). If the user wants a real settlement test, they
place an order and pay it on its pay page from their own wallet; afterwards
the order reads Paid.

Once the merchant reports the status clean, your last message starts "Setup
is finished" and has at most six short lines: "Open <store url>, add a product
and choose Bitcoin Lightning (OpenReceive) at checkout: confirming the order
opens the payment page", the methods the checkout offers (Bitcoin, plus USDT,
USDC, ETH and SOL when the swap code is saved), one line that the store must
keep running for its scheduled task (**OpenReceive: settle Lightning
payments**) to settle payments whose customer left the page, and one line of
what to look at. Do not mention a minimum or say a coin will not work: a
provider minimum depends on the order total. Send nothing after it.

## Non-negotiables

- Never print, log or commit a code, and never write one into source files,
  configuration files, the database or browser code. The Configure page's
  saved or not saved is all anyone reports.
- Work only in this store. Never read or run anything from another project or
  directory on this machine. A browser, Playwright, hand-made calls to the
  checkout's routes, database queries and reading the plugin's source are not
  part of setup: when the status report shows a failure, report it.
- Receive-only NWC is required. Never get past the wallet check with a code
  that can spend.
- The plugin owns only its two payment tables in the store's database and its
  encrypted settings. nopCommerce owns customers, orders, prices, shipping and
  email. Do not add an external payment database or custom fulfillment code,
  and do not edit nopCommerce's own files or the theme.
- IF SWAPS ARE ON, KEEP THE ROUTE BACK. A deposit that arrives short or late
  becomes refundable, and the customer claims it later from the order's pay
  page. Keep the plugin installed while swap payments may still need a
  refund. https://openreceive.org/guides/swap-refunds.md
- A receive-only wallet cannot send refunds. Refund a settled payment manually
  from the wallet.

## Further reading

- [nopCommerce Quickstart](https://openreceive.org/guides/quickstart-nopcommerce.md)
- [Automated Swaps](https://openreceive.org/guides/automated-swaps.md)
- [Swap Refunds](https://openreceive.org/guides/swap-refunds.md)
- [Lightning Swap Connect URI](https://openreceive.org/guides/lightning-swap-connect.md)
- [Security](https://openreceive.org/guides/security.md)
- [Price Feeds](https://openreceive.org/guides/price-feeds.md)

## Tested, and not tested

These directions are a draft and have not been run by an agent. What they
rest on was tested on 2026-11-28 in Docker (see the quickstart draft): the
release ZIP for each line uploaded through the admin of nopCommerce 5.00.1 and
4.90.8 on SQL Server, the plugin installed, a test wallet's receive-only code
saved on the Configure page, and two guest orders paid, one on its pay page
and one by the scheduled task. Not tested: the folder copy into a store that
runs outside Docker or under IIS, a source checkout's plugin folder, and an
agent trial of these steps.
