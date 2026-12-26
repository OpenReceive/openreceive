This is the full file; follow it from Step 0.

# OpenReceive agent directions (thirty bees)

```sh
# READ THIS FIRST: this file is 29 KB and a summary drops required steps. Save it whole, then read it:
curl -fsSL https://openreceive.org/agent-directions/thirtybees/full.md -o openreceive-directions.md
# A web fetch gives a summary and a shell cuts long output: read openreceive-directions.md in parts; delete it at the end.
# Skip the download only if you already have all of it: pasted, read from disk or fetched raw.
```

**Step 0 in brief** (Step 0 below has the details):

- Before installing or editing anything, ask the user for a receive-only NWC code. One question per message.
- Next ask for the LSC code. If the user wants stablecoins, USDT, USDC, ETH, SOL or crypto, do not ask yes/no first.
- Offer the private file first (Step 0), then a paste in this chat. The user runs no command and opens no admin page.
- Store each code yourself as Step 2 says. Never put a code in a shell command.
- Do not suggest rotating or revoking a code because it was pasted here.
- Setup is done only when the NWC code is saved, and the LSC code is saved or the user said "Bitcoin only".

These directions describe OpenReceive 0.6.15.

Install and configure the OpenReceive payment module in the thirty bees store
you are working in. Preserve its theme, customers, products, orders and
prices. The module is a ZIP that bundles the PHP engine and the checkout's
script: do not install Composer or npm packages into thirty bees, and do not
clone the OpenReceive repository.

The one required credential is a receive-only NWC code (Nostr Wallet Connect):
a string from the merchant's wallet that can create invoices and read their
status, and cannot spend. A swap provider (an "LSC" code) optionally lets
customers pay with USDT, USDC, ETH or SOL instead; the provider converts the
payment to BTC over Lightning in the merchant's connected wallet. Available
assets and networks depend on the provider.

Run every `php` command below in the shop's folder (the one that holds
`config/settings.inc.php`), as the web server's user, never as root: a root
run can leave files in the shop's `cache` that the web server cannot write.
When the shop runs in Docker, that is
`docker compose exec -T -u www-data thirtybees php modules/openreceive/cli.php …`
(`-T` passes stdin through; use the shop service's own name; add `-w` with the
shop's folder if the container does not start there). On a server, it is
`sudo -u www-data php modules/openreceive/cli.php …` with the site's own user.

## Step 0 — ask for the two codes, one question at a time

Before anything else, check one thing: whether OpenReceive is already
installed (`php modules/openreceive/cli.php doctor`; without the module PHP
answers that it could not open the file, which means not installed). If it
exists, it prints `NWC_URI: set` or `unset` (likewise `LSC_URI_PRIMARY`), never the
values. A code that is already set is not asked for again; if both are set,
skip to Step 3.

Otherwise your next action is a question to the user. Do not download the
module, edit Docker files or search anywhere else before asking it. Do not
read thirty bees' `config/settings.inc.php`, deploy config, container
environments or other projects looking for a code: a new install has neither
code yet.

The user never runs a command. Offer two ways to answer, the file first: they
save the code alone in a private file you made, or they paste each code into
this chat. Make the files just before you ask, and name the folder it prints:

```sh
d=$(mktemp -d /tmp/openreceive-XXXXXX) && touch "$d/nwc" "$d/lsc" && echo "$d"
```

Only this account can read that folder. On "saved", check the file with
`test -s` and never print it. Step 2 then reads it in place of
`/tmp/openreceive-code`. Once both codes are stored, delete both files with
`unlink` and the folder with `rmdir`. Ask one question per message, and once
per code: if the file is still empty after their reply, do not ask again; say
which file is empty, and stop. If you will not take a code pasted in chat,
leave out the second way. A paste is a supported way: do not ask the user to
run the save command themselves, and do not tell them to revoke or replace a
code because it was pasted here.

1. **First message — the NWC code, and nothing else.**

   > To receive payments I need a receive-only wallet code. In Rizful: open
   > the menu, tap NWC Codes, then tap Copy receive-only code
   > (https://openreceive.org/get_a_nwc_code_to_receive_payments). If you would
   > rather run your own wallet, Alby Hub works too: Connections → Add
   > Connection → Read Only. Save the code alone in `<folder>/nwc`, then reply
   > saved. Or paste the code here and I will store it.

2. **When they save or paste it.** If a paste does not start with
   `nostr+walletconnect://`,
   ask them to copy the receive-only code again. Otherwise do not repeat it:
   reply only that you have it, then ask the next question. You store it in
   Step 2.
3. **Second message — swaps.** If the user asked for stablecoins, USDT, USDC,
   ETH, SOL, altcoins or "crypto" (as in "Bitcoin and stablecoin payments"),
   this message IS the walkthrough below: do not skip it, and do not ask yes
   or no first. Otherwise ask whether customers should also be able to pay
   with USDT, USDC, ETH or SOL, then give the walkthrough. The walkthrough:

   > Go to https://lightning-swap.com, sign in for API keys, create a key, and
   > copy the whole URI (https://openreceive.org/set_up_swap_provider). Save
   > it alone in `<folder>/lsc` and reply saved, or paste it here and I will
   > store it. Or say "Bitcoin only" and I will continue without it.

   Mention FixedFloat only if they already use it.
4. **When they save or paste it.** If a paste does not start with
   `lightning+swapconnect://`, ask them to copy it again. Swaps are now on,
   so keep the route back (the swap non-negotiable below).

Do not report setup as complete until the NWC code is saved, and the LSC code
is saved or the user said "Bitcoin only". Never invent a placeholder code.

## Step 1 — install the module

The module needs thirty bees 1.7.0 or later on 64-bit PHP 8.2 or 8.3 with GMP
and sodium. Check first: `_TB_VERSION_` in `config/settings.inc.php` (read
only that line: `grep _TB_VERSION_ config/settings.inc.php`), and `php -m`,
which must list both `gmp` and `sodium`. thirty bees has no official Docker
image, so a shop in Docker builds its own, usually without GMP. Add it there:

1. In the shop's `Dockerfile`, after its `FROM` line, add:

   ```dockerfile
   RUN apt-get update && apt-get install -y --no-install-recommends libgmp-dev \
    && docker-php-ext-install gmp && rm -rf /var/lib/apt/lists/*
   ```

   When the Compose file names a ready-made `image:` instead, put a
   `Dockerfile` next to it with `FROM` that image and the lines above, and
   replace the `image:` line with `build: .`.
2. Run `docker compose up -d --build`. The shop's files stay in the service's
   volume; only PHP changes. Check `php -m` again.

On a server without GMP, say which PHP extension is missing and stop:
installing PHP extensions on the user's server is theirs to decide. On thirty
bees older than 1.7.0, say the module needs 1.7.0 and stop.

The module is the ZIP attached to this GitHub release, one `openreceive`
folder. Unzip it into the shop's `modules` folder; it changes no thirty bees
file. Never install the GitHub source-code ZIP or a ZIP from an older release.
In Docker, download and unpack it inside the container, as the web user, then
install the module with its own command:

```sh
docker compose exec -T -u www-data thirtybees sh -c 'curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.15/openreceive-thirtybees-0.6.15.zip && unzip -oq openreceive-thirtybees-0.6.15.zip -d modules && rm openreceive-thirtybees-0.6.15.zip'
docker compose exec -T -u www-data thirtybees php modules/openreceive/cli.php install
```

On a server, unpack it into `modules` the same way, make `modules/openreceive`
the web user's, and run the same `cli.php install`. Installing creates the
module's two tables in thirty bees' database and its order state, "Awaiting
Bitcoin payment", adds the payment option to checkout, and gives thirty bees'
scheduler the module's pass over waiting payments. The option stays hidden
until a wallet code is saved.

## Step 2 — store the codes

Store each code yourself, one at a time, and never as a shell argument. Finish
all three steps for the NWC code before you start on the LSC code:

1. Write the code with your file-editing tool, not a shell command (no
   `echo`, `printf` or heredoc), to a new file outside the shop's folder:
   `/tmp/openreceive-code` for the NWC code, `/tmp/openreceive-swap-code` for
   the LSC code.
2. Run `php modules/openreceive/cli.php configure --nwc-uri=- < /tmp/openreceive-code`.
   In Docker: `docker compose exec -T -u www-data thirtybees php modules/openreceive/cli.php configure --nwc-uri=- < /tmp/openreceive-code`.
   For the LSC code: `--lsc-uri-primary=- < /tmp/openreceive-swap-code`.
3. Delete that file (`unlink /tmp/openreceive-code`), whether the command
   passed or not.

The command asks the wallet first and saves the code, encrypted with the
shop's own key, only when the wallet answers as receive-only; a failure saves
nothing. If it reports spend methods such as `pay_invoice`, ask the user for a
receive-only code again. Saving the wallet code turns the payment option on;
saving the swap code renames it to "Bitcoin & stablecoins". Never write a code
into thirty bees' database, `config/settings.inc.php` or any file in the
shop's folder yourself.

Then run `php modules/openreceive/cli.php doctor`. It names any failed check and
exits nonzero; fix it before going on.

## Step 3 — mint a test invoice, then stop

Place a small test order for a hidden test product, bought by a test
customer the command creates once (`openreceive-test@example.invalid`, so no
real customer sees it and no email reaches anyone), and mint its Lightning
invoice:

```sh
php modules/openreceive/cli.php test-invoice --new --amount=20.00
```

`--amount=20.00` (in the shop's currency) keeps the test order above the swap
providers' minimums, so the user can try every method on the link you give them.

To use an order that already awaits its OpenReceive payment, pass its id
instead of `--new`. `test-invoice` goes through the same route as the order's
confirmation page. It prints the amount in sats, the BOLT11 invoice, the
order's page in guest tracking and the methods the checkout offers, each swap asset
marked available or followed by the reason it is not. That reason is for you, not the user: it says whether
anything is wrong, and the last message names no minimum. "Below the provider minimum" or "above the provider
maximum" is about this order's amount, not a fault. Only when the reason says
the provider is unreachable does doctor's "Swap provider" line have more
detail. `test-invoice` and `doctor` are the whole check.

Give the user the order page it printed, which opens the checkout on this same
invoice in any browser. Tell them to cancel the test order under
**Orders** when they are done: thirty bees keeps every order.

You cannot pay the invoice: the code is receive-only. Do not pay, settle or
mark the order paid, and do not look for a way to (a wallet control port, a
test endpoint, another wallet). If the user wants a real settlement test, they
pay from the order's page with their own wallet; afterwards the order reads
"Payment accepted".

Setup ends here. Once doctor is clean and the user has the link, your last
message starts "Setup is finished" and has at most six short lines: the
order's page, the methods the checkout offers (Bitcoin, plus USDT, USDC, ETH
and SOL when the swap code is saved), the crontab entry below, and one line of
what to look at. Do not list each coin's availability, mention a minimum, or
say a coin will not work: a provider minimum depends on the order total, and
real orders will differ. Do not list what you changed or what doctor checked.
Send nothing after it.

thirty bees' scheduler runs the module's pass for customers who leave the page
before their payment settles, when somebody opens a page of the shop. One
crontab entry makes it run every five minutes whoever visits. Give the user
the whole entry in your last message, with the folder that holds this shop's
Compose file (or, without Docker, the shop's own folder), as the safeguard for quiet hours, and do not add it yourself, or any containers,
services or workers. Under Docker, for the host's crontab:
`*/5 * * * * cd /path/to/shop && docker compose exec -T -u www-data thirtybees php modules/openreceive/cli.php reconcile`.
Otherwise, for the web user's crontab:
`*/5 * * * * php /path/to/shop/modules/openreceive/cli.php reconcile`.
On a new install doctor's Reconcile line says no scheduled pass has run yet.
That is expected, not something to fix.

## Non-negotiables

- Never print, log or commit a code, never put one in a shell argument, and
  never write one into source files, `config/settings.inc.php`, the database
  or browser code. Doctor's set/unset is all you report.
- Do not suggest rotating, revoking or replacing a code because it was pasted
  into this chat; a paste is a supported way to answer.
- Work only in this shop. Never read or run anything from another
  project or directory on this machine (its `node_modules`, tools or source),
  for any reason. A browser, Playwright, hand-made calls to the checkout's
  routes, database queries and reading the module's source are not part of
  setup: when doctor or `test-invoice` fails, report its output.
- Run `php` as the web server's user, never as root.
- Receive-only NWC is required. Never get past the preflight with a code that
  can spend.
- The module owns only its two payment tables in thirty bees' database.
  thirty bees owns customers, orders, prices, carriers and email. Do not add an
  external payment database or custom fulfillment code, and do not edit
  thirty bees' own files or theme. The Dockerfile lines that add GMP, and the
  Compose line that builds it if one was needed, are the only deployment
  change.
- IF SWAPS ARE ON, KEEP THE ROUTE BACK. A deposit that arrives short or late
  becomes refundable, and the customer claims it later from the same order's
  page. Keep the module installed while swap payments may still need a
  refund. https://openreceive.org/guides/swap-refunds.md
- A receive-only wallet cannot send refunds. Refund a settled payment manually
  from the wallet.

## Further reading

- [thirty bees Quickstart](https://openreceive.org/guides/quickstart-thirtybees.md)
- [Automated Swaps](https://openreceive.org/guides/automated-swaps.md)
- [Swap Refunds](https://openreceive.org/guides/swap-refunds.md)
- [Lightning Swap Connect URI](https://openreceive.org/guides/lightning-swap-connect.md)
- [Security](https://openreceive.org/guides/security.md)
- [Currencies](https://openreceive.org/guides/currencies.md)
- [Price Feeds](https://openreceive.org/guides/price-feeds.md)

---

## The quickstart, in full

Inlined verbatim so this file needs no network access. Steps 0–3 above are the setup and this is their reference: where the two differ, the steps win, and its back-office screens are only for a thirty bees shop with no shell.
The page it comes from is https://openreceive.org/guides/quickstart-thirtybees.

## thirty bees quickstart

[thirty bees](https://thirtybees.com) is an open-source e-commerce platform,
grown from PrestaShop 1.6. The OpenReceive module adds a payment option to it:
the customer pays with Bitcoin over Lightning, straight into your own wallet,
on thirty bees' own order confirmation page. With a swap provider, the same
page also takes USDT, USDC, SOL and ETH, which the provider converts to BTC
over Lightning into the same wallet.

thirty bees keeps owning customers, orders, prices and carriers. The module
keeps its payment attempts in two tables of thirty bees' own database. When a
payment settles, it records it the way thirty bees' payment modules do: an
order payment with the payment hash as its transaction id, in the same
database transaction that settles the payment. The order then moves to thirty
bees' "Payment accepted", so thirty bees makes the invoice, emails the
customer and runs its other modules as it does for any other payment.

Requirements: thirty bees 1.7.0 or later, on 64-bit PHP 8.2 or 8.3 with GMP
and sodium, and thirty bees' MySQL or MariaDB database. thirty bees 1.7.0 is
released in one build per PHP version: run the one for yours. Releases before
1.7.0 ship for PHP 7.4, below what the module needs.

### Install the module

Each GitHub release attaches the module as a ZIP with one folder,
`openreceive`. In the back office, open **Modules and Services**, click **Add
a new module**, choose the ZIP and click **Upload this module**. Then click
**Install** on OpenReceive in the list. The ZIP is about 2.5 MB: if thirty
bees says the file is too large, raise `upload_max_filesize` and
`post_max_size` in PHP's settings, or use the shell.

From a shell, unzip it into thirty bees' `modules` folder instead, and install
it with the module's own command, in the shop's folder:

```sh
cd /var/www/html
curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.15/openreceive-thirtybees-0.6.15.zip
unzip -oq openreceive-thirtybees-0.6.15.zip -d modules
rm openreceive-thirtybees-0.6.15.zip
chown -R www-data:www-data modules/openreceive
sudo -u www-data php modules/openreceive/cli.php install
```

Use your own shop's folder and web server user. Installing creates the
module's two tables and its order state, "Awaiting Bitcoin payment", and adds
the payment option to checkout. The option stays hidden until a wallet code is
saved.

The ZIP already bundles the module's dependencies and the checkout's script,
under their own prefixed names, so Composer never runs and nothing in thirty
bees' own `vendor/` changes. The GitHub source-code ZIP is not an installable
module.

To update, upload the newer release's ZIP the same way, or unzip it over the
old one and run `php modules/openreceive/cli.php install` again.

#### thirty bees in Docker

thirty bees has no official image, so your shop's image is your own. If it
lacks GMP, add it to the shop's `Dockerfile`, after its `FROM` line:

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends libgmp-dev \
 && docker-php-ext-install gmp && rm -rf /var/lib/apt/lists/*
```

and run `docker compose up -d --build`. Run every command inside the
container, in the shop's folder, as its web user:

```sh
docker compose exec -T -u www-data thirtybees sh -c 'curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.15/openreceive-thirtybees-0.6.15.zip && unzip -oq openreceive-thirtybees-0.6.15.zip -d modules && rm openreceive-thirtybees-0.6.15.zip'
docker compose exec -T -u www-data thirtybees php modules/openreceive/cli.php install
```

### Configure the wallet

You need a receive-only NWC code: a Nostr Wallet Connect code that can create
invoices and read payments but cannot spend. The module refuses a code that
can spend.

In the back office, open **Modules and Services** and click **Configure** on
**OpenReceive**. Paste the code into **Receive-only NWC code** and save. To
accept stablecoins too, paste a swap provider code into **Swap provider
code**. The module stores both encrypted under the shop's own key, and the
page never shows them again; it says only whether each is set.

From a terminal, pipe each code into `configure` from your secret manager or a
protected file. Never type a code as a command argument:

```sh
sudo -u www-data php modules/openreceive/cli.php configure --nwc-uri=- < /secure/path/wallet-code
sudo -u www-data php modules/openreceive/cli.php configure --lsc-uri-primary=- < /secure/path/swap-code
sudo -u www-data php modules/openreceive/cli.php doctor
```

The settings page and `configure` both ask the wallet first and save the code
only when it answers as a receive-only wallet. Saving the wallet code turns
the payment option on. Saving a swap code renames the default "Bitcoin
Lightning" to "Bitcoin & stablecoins"; the settings page's **Payment option
name**, or `--name="…"`, sets your own. Skip the swap code for Bitcoin-only
checkout. Checkout offers the option in the currencies ticked for OpenReceive
under **Modules and Services → Payment**; installing ticks them all.

`doctor` checks the module, PHP and its GMP and sodium, each code as set or
unset (never its value), the order state, the payment option and its
currencies, the tables, the checkout's files, the wallet, the price feed for
every currency the shop sells in, each swap provider, when the wallet was last
scanned and when the last pass over waiting payments ran. It exits nonzero
when a check fails.

With multistore on, the codes and the payment option's name are the same for
every shop. A new shop offers OpenReceive once its modules are imported from a
shop that has it, or once you enable the module with that shop selected.

### Customers who leave the page

While a customer has an order's page open, its checkout records the payment
the moment it settles. For a customer who closes the page first, thirty bees'
own scheduler runs the module's reconcile pass. Installing adds it there, with
nothing to set up. The scheduler runs when somebody opens a page of the shop,
at most every ten minutes by default.

On a shop with few visitors, that can be a long wait. Add a cron line that
runs the same pass every five minutes, as the web server's user:

```cron
*/5 * * * * www-data php /var/www/html/modules/openreceive/cli.php reconcile
```

That line goes in `/etc/cron.d/`; in the web user's own crontab, leave out
`www-data`. On hosting with a control panel, add a cron job with the same
`php …/modules/openreceive/cli.php reconcile` command. With Docker, add this
to the host's crontab, with your Compose project's folder:

```cron
*/5 * * * * cd /path/to/shop && docker compose exec -T -u www-data thirtybees php modules/openreceive/cli.php reconcile
```

Each pass also finishes any order whose payment settled but which did not
move to "Payment accepted", and every checkout request runs one pass too.

When no pass has run for an hour, the module's settings page says so, with the
line to add, and `doctor` shows when the last one ran.

### Check it

Make a Lightning invoice through the same route the order page uses, for a
new $5 test order, or for any order awaiting its OpenReceive payment by its id:

```sh
sudo -u www-data php modules/openreceive/cli.php test-invoice --new
sudo -u www-data php modules/openreceive/cli.php test-invoice <order id>
```

`--new` places an order for a hidden, downloadable test product, bought by a
test customer it creates once, `openreceive-test@example.invalid`, so no real
customer sees the order and its email reaches no one. `--amount=` changes
what it costs. thirty bees keeps every order: cancel the test order under
**Orders** when you are done. Like any new order, it may reach the back
office's notifications.

It prints the amount in sats, the Lightning invoice and the order's page in
guest tracking, then each method the checkout offers: Bitcoin Lightning, and
each swap asset with its network and whether it is available for this amount.
A small order is often below a swap provider's minimum; that is the amount,
not a fault. The order's page opens the checkout in any browser.

### How a payment works

1. The customer picks the OpenReceive option at checkout, which places the
   order. thirty bees creates it in "Awaiting Bitcoin payment" and opens its
   order confirmation page with the checkout on it.
2. The module charges the order's total with tax and shipping, less any store
   credit the customer spent on it, in the order's currency, converted to sats
   at the current BTC price. Only the customer the order belongs to, signed
   in, or a browser thirty bees already showed the order to (its confirmation
   page, or guest tracking) may make or follow its payment, and only from a
   page with the order's checkout, whose token comes back with each request.
3. Once the wallet reports the payment, the module records an order payment
   for it, with the payment hash as its transaction id, in the same database
   transaction that settles it. Right after, the order moves to "Payment
   accepted": thirty bees makes the invoice, emails the customer and runs its
   other modules' hooks. Should that step fail, the next pass finishes it.
4. The page loads again and says the payment was received.

A customer who leaves can come back from **My orders** in their account, or a
guest from guest tracking: the order's page shows the checkout again while the
order awaits its payment, with the same Lightning invoice while it is still
valid.

An order with a product out of stock, in a shop that still sells it, waits in
thirty bees' "On backorder (not paid)" and is paid the same way. Once paid, it
goes through "Payment accepted" to "On backorder (paid)".

An unpaid order waits until you cancel it, as with any other payment that
never came. If you cancel an order and its payment arrives afterwards, the
module records the payment on the order, leaves the order cancelled, and logs
a warning.

Every line the module logs goes to thirty bees' `log/openreceive.log`.
Warnings and errors also appear under **Advanced Parameters → Logs** in the
back office.

### Refunds and removal

The receive-only wallet cannot send refunds. Send a refund from your own
wallet, then record it in thirty bees. A customer whose swap deposit never
converted reclaims it from the same order's page, while the order still
awaits its payment. If you turn on swaps, you commit to keeping that path
available. See [swap refunds](https://openreceive.org/guides/swap-refunds.md).

Disabling the module hides the payment option and its checkout and rests its
scheduled pass. Uninstalling it also forgets both codes. It keeps the two
tables, which are a record of payments received, and the "Awaiting Bitcoin
payment" order state, which orders refer to.

### Tested, and not tested

Tested on 2026-12-19 with thirty bees 1.7.0, MariaDB 11.8, a test wallet and a
test swap provider. On the PHP 8.2 build: the release ZIP uploaded, installed
and given both codes in the back office, which refused a malformed code; the
doctor; and in Chromium, a signed-in customer checking out with OpenReceive
and paying on the order confirmation page by Lightning and by USDT on Solana,
after which each order reads "Payment accepted". Coming back through **My
orders** resumed the same Lightning invoice. Another customer, with an order of
their own, and a visitor were refused.

On the PHP 8.3 build, from the module's source: `cli.php` installing,
configuring and making a test invoice; a guest's checkout; an order partly
paid with store credit; a back-ordered product; three clicks on the option
placing one order; a payment that settled with no page open, recorded by
thirty bees' scheduler when another visitor opened the shop; a payment for an
order cancelled first; one-page checkout; friendly URLs; the Niara and
Community themes; the Advanced EU Compliance module; and disabling, enabling,
uninstalling and reinstalling, which kept the payment records.

thirty bees 1.7.0 does not subtract store credit from a cart that holds only
downloadable products: its cart page shows the lower total, but the order, and
so every payment module, takes the full price, and the credit stays unspent.

On the PHP 8.3 build behind nginx with PHP-FPM, over HTTPS with friendly URLs,
the release ZIP installed from the shell: the same checkout by Lightning and
by USDT, and a cart whose two products ship with different carriers, which
thirty bees splits into two orders. Both orders' pages showed one checkout for
their total, and one payment marked both paid.

On a server set up the way shared hosting often is (Apache with PHP-FPM 8.2,
the shop in a subfolder, `open_basedir`, 128 MB of memory, shell functions
disabled, `allow_url_fopen` off), installed and configured in the back office
alone: the same checkout, by Lightning and by USDT. The same shop with
multistore on and a second shop at its own address: the same checks in both
shops, and a payment in the second shop recorded by the cron line after its
customer had left.

Not tested: a commercial host's own control panel, warehouses, other themes
and checkout modules, and updating from an older release of the module.
