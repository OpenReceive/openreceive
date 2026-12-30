This is the full file; follow it from Step 0.

# OpenReceive agent directions (LiteCart)

```sh
# READ THIS FIRST: this file is 29 KB and a summary drops required steps. Save it whole, then read it:
curl -fsSL https://openreceive.org/agent-directions/litecart/full.md -o openreceive-directions.md
# A web fetch gives a summary and a shell cuts long output: read openreceive-directions.md in parts; delete it at the end.
# Skip the download only if you already have all of it: pasted, read from disk or fetched raw.
```

**Step 0 in brief** (Step 0 below has the details):

- Before installing or editing anything, ask the user for a receive-only NWC code. One question per message.
- Next ask for the LSC code. If the user wants stablecoins, USDT, USDC, ETH, SOL or crypto, do not ask yes/no first.
- Offer the private file first (Step 0), then a paste in this chat. The user runs no command and opens no admin page.
- Store each code yourself as Step 2 says. Never put a code in a shell command.
- Setup is done only when the NWC code is saved, and the LSC code is saved or the user said "Bitcoin only".

These directions describe OpenReceive 0.6.19.

Install and configure the OpenReceive payment module in the LiteCart store
you are working in. Preserve its theme, customers, products, orders and
prices. The module is a ZIP that bundles the PHP engine and the checkout's
script: do not install Composer or npm packages into LiteCart, and do not
clone the OpenReceive repository.

The one required credential is a receive-only NWC code (Nostr Wallet Connect):
a string from the merchant's wallet that can create invoices and read their
status, and cannot spend. A swap provider (an "LSC" code) optionally lets
customers pay with USDT, USDC, ETH or SOL instead; the provider converts the
payment to BTC over Lightning in the merchant's connected wallet. Available
assets and networks depend on the provider.

Run every `php` command below in the shop's folder (the one that holds
`includes/config.inc.php`), as the web server's user, never as root: a root
run can leave files in the shop's `cache`, `data` and `logs` that the web
server cannot write. When the shop runs in Docker, that is
`docker compose exec -T -u www-data litecart php ext/openreceive/cli.php …`
(`-T` passes stdin through; use the shop service's own name; add `-w` with the
shop's folder if the container does not start there). On a server, it is
`sudo -u www-data php ext/openreceive/cli.php …` with the site's own user.

## Step 0 — ask for the two codes, one question at a time

Before anything else, check one thing: whether OpenReceive is already
installed (`php ext/openreceive/cli.php doctor`, inside the container when the
shop runs in Docker, as above; without the module PHP answers that it could not
open the file, which means not installed). If it
exists, it prints `NWC_URI: set` or `unset` (likewise `LSC_URI_PRIMARY`), never the
values. A code that is already set is not asked for again; if both are set,
skip to Step 3.

Otherwise your next action is a question to the user. Do not download the
module, edit Docker files or search anywhere else before asking it. Do not
read LiteCart's `includes/config.inc.php`, deploy config, container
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
run the save command themselves.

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

The module needs LiteCart 2.7 on 64-bit PHP 8.2 or later with GMP, sodium and
mysqli. Check first: `grep PLATFORM_VERSION includes/app_header.inc.php`, and
`php -m`, which must list `gmp`, `sodium` and `mysqli`. In Docker, run both
inside the container. LiteCart's own Dockerfile leaves out GMP. Add it there:

1. In the shop's `Dockerfile`, after its `FROM` line, add:

   ```dockerfile
   RUN apt-get update && apt-get install -y --no-install-recommends libgmp-dev \
    && docker-php-ext-install gmp && rm -rf /var/lib/apt/lists/*
   ```

   When the Compose file names a ready-made `image:` instead, put a
   `Dockerfile` next to it with `FROM` that image and the lines above, and
   replace the `image:` line with `build: .`.
2. Check that the Compose file keeps the shop's folder in a volume or a
   mounted folder. The one in LiteCart's own repository does not. If yours
   does not, stop and say so: rebuilding would erase the shop's settings and
   pictures. The quickstart below shows how to keep the folder first, which is
   the user's to decide.
3. Run `docker compose up -d --build`, which can take a few minutes: give the
   command that long, or run it in the background. Check `php -m` again.

On a server without GMP, say which PHP extension is missing and stop:
installing PHP extensions on the user's server is theirs to decide. On another
LiteCart version, say the module needs 2.7 and stop.

The module is the ZIP attached to this GitHub release, laid out like the shop
itself. Unzip it into the shop's folder; it replaces no LiteCart file. Never
install the GitHub source-code ZIP or a ZIP from an older release. In Docker,
download and unpack it inside the container, as the web user, then install the
module with its own command:

```sh
docker compose exec -T -u www-data litecart sh -c 'curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.19/openreceive-litecart-0.6.19.zip && unzip -oq openreceive-litecart-0.6.19.zip && unlink openreceive-litecart-0.6.19.zip'
docker compose exec -T -u www-data litecart php ext/openreceive/cli.php install --url=<the shop's address>
```

`--url` is the address a browser opens the shop at, which the command line
cannot see: the shop's domain, or for a shop on this machine
`http://127.0.0.1:<port>/` with the port the Compose file publishes. Never
guess a domain.

On a server, run the same commands in the shop's folder, as the site's user.
Installing creates the module's two tables in LiteCart's database and its order
status, "Awaiting Bitcoin payment", adds the payment option to checkout, and
gives LiteCart's jobs the module's pass over waiting payments. The option stays
hidden until a wallet code is saved.

## Step 2 — store the codes

Store each code yourself, one at a time, and never as a shell argument. Finish
all three steps for the NWC code before you start on the LSC code:

1. Write the code with your file-editing tool, not a shell command (no
   `echo`, `printf` or heredoc), to a new file outside the shop's folder:
   `/tmp/openreceive-code` for the NWC code, `/tmp/openreceive-swap-code` for
   the LSC code.
2. Run `php ext/openreceive/cli.php configure --nwc-uri=- < /tmp/openreceive-code`.
   In Docker: `docker compose exec -T -u www-data litecart php ext/openreceive/cli.php configure --nwc-uri=- < /tmp/openreceive-code`.
   For the LSC code: `--lsc-uri-primary=- < /tmp/openreceive-swap-code`.
3. Delete that file (`unlink /tmp/openreceive-code`), whether the command
   passed or not.

The command asks the wallet first and saves the code, encrypted with a
key the module keeps for this shop, only when the wallet answers as
receive-only; a failure saves nothing. If it reports spend methods such as `pay_invoice`, ask the user for a
receive-only code again. Saving the wallet code turns the payment option on;
saving the swap code renames it to "Bitcoin & stablecoins". Never write a code
into LiteCart's database, its settings pages or any file in the shop's folder
yourself.

Then run `php ext/openreceive/cli.php doctor`. It names any failed check and
exits nonzero; fix it before going on.

## Step 3 — mint a test invoice, then stop

Place a small test order, with one line that is no product of the shop, for a
customer at `openreceive-test@example.invalid` (so it touches no stock and no
email reaches anyone), and mint its Lightning invoice:

```sh
php ext/openreceive/cli.php test-invoice --new --amount=20.00
```

`--amount=20.00` (in the shop's currency) keeps the test order above the swap
providers' minimums, so the user can try every method on the link you give them.

To use an order that already awaits its OpenReceive payment, pass its id
instead of `--new`. `test-invoice` goes through the same route as the order's
payment page. It prints the amount in sats, the BOLT11 invoice, the order's
payment page and the methods the checkout offers, each swap asset
marked available or followed by the reason it is not. That reason is for you, not the user: it says whether
anything is wrong, and the last message names no minimum. "Below the provider minimum" or "above the provider
maximum" is about this order's amount, not a fault. Only when the reason says
the provider is unreachable does doctor's "Swap provider" line have more
detail. `test-invoice` and `doctor` are the whole check.

Give the user the order page it printed, whole, with its `public_key`. It opens
the checkout on this same invoice in any browser. Tell them to cancel or delete
the test order under **Orders** when they are done.

You cannot pay the invoice: the code is receive-only. Do not pay, settle or
mark the order paid, and do not look for a way to (a wallet control port, a
test endpoint, another wallet). If the user wants a real settlement test, they
pay from the order's page with their own wallet; afterwards the order reads
"Processing".

Setup ends here. Once doctor is clean and the user has the link, your last
message starts "Setup is finished" and has at most six short lines: the
order's page, the methods the checkout offers (Bitcoin, plus USDT, USDC, ETH
and SOL when the swap code is saved), the crontab entry below, and one line of
what to look at. Do not list each coin's availability, mention a minimum, or
say a coin will not work: a provider minimum depends on the order total, and
real orders will differ. Do not list what you changed or what doctor checked.
Send nothing after it.

LiteCart's jobs run the module's pass for customers who leave the page before
their payment settles, when somebody opens a page of the shop, at most once an
hour. One crontab entry, LiteCart's own, makes them run every five minutes
whoever visits. Give the user the whole entry in your last message, with this
shop's address, as the safeguard for quiet hours, and do not add it yourself,
or any containers, services or workers. `doctor` prints it on its Reconcile
line: `*/5 * * * * curl -fsS -o /dev/null https://shop.example/push_jobs`.
On a new install that line also says no pass has run yet. That is expected, not
something to fix.

## Non-negotiables

- Never print, log or commit a code, never put one in a shell argument, and
  never write one into source files, `includes/config.inc.php`, the database
  or browser code. Doctor's set/unset is all you report.
- A code pasted into this chat is a supported way to answer.
- Work only in this shop. Never read or run anything from another
  project or directory on this machine (its `node_modules`, tools or source),
  for any reason. A browser, Playwright, hand-made calls to the checkout's
  routes, database queries and reading the module's source are not part of
  setup: when doctor or `test-invoice` fails, report its output.
- Run `php` as the web server's user, never as root.
- Never delete `data/openreceive.inc.php`: it holds the key the codes are
  encrypted with.
- Receive-only NWC is required. Never get past the preflight with a code that
  can spend.
- The module owns only its two payment tables in LiteCart's database.
  LiteCart owns customers, orders, prices, stock and email. Do not add an
  external payment database or custom fulfillment code, and do not edit
  LiteCart's own files or theme. The Dockerfile lines that add GMP, and the
  Compose line that builds it if one was needed, are the only deployment
  change.
- IF SWAPS ARE ON, KEEP THE ROUTE BACK. A deposit that arrives short or late
  becomes refundable, and the customer claims it later from the same order's
  page. Keep the module installed while swap payments may still need a
  refund. https://openreceive.org/guides/swap-refunds.md
- A receive-only wallet cannot send refunds. Refund a settled payment manually
  from the wallet.

## Further reading

- [LiteCart Quickstart](https://openreceive.org/guides/quickstart-litecart.md)
- [Automated Swaps](https://openreceive.org/guides/automated-swaps.md)
- [Swap Refunds](https://openreceive.org/guides/swap-refunds.md)
- [Lightning Swap Connect URI](https://openreceive.org/guides/lightning-swap-connect.md)
- [Security](https://openreceive.org/guides/security.md)
- [Currencies](https://openreceive.org/guides/currencies.md)
- [Price Feeds](https://openreceive.org/guides/price-feeds.md)

---

## The quickstart, in full

Inlined verbatim so this file needs no network access. Steps 0–3 above are the setup and this is their reference: where the two differ, the steps win, and its admin screens are only for a LiteCart shop with no shell.
The page it comes from is https://openreceive.org/guides/quickstart-litecart.

## LiteCart quickstart

[LiteCart](https://www.litecart.net) is a free, lightweight e-commerce
platform in PHP. The OpenReceive module adds a payment option to it: the
customer pays with Bitcoin over Lightning, straight into your own wallet. With
a swap provider, the same page also takes USDT, USDC, SOL and ETH, which the
provider converts to BTC over Lightning into the same wallet.

LiteCart keeps owning customers, orders, prices, stock and email. The customer
places the order in LiteCart's checkout, then pays on the next page. When the
payment settles, the order gets the payment's id as its transaction number and
moves to "Processing", or to the status you choose.

Requirements: LiteCart 2.7, on 64-bit PHP 8.2 or later with GMP, sodium and
mysqli, and LiteCart's MySQL or MariaDB database. LiteCart itself runs on much
older PHP, so check your host's version first. On a server that lacks any of
these, the module stays hidden at checkout and its settings page says what is
missing; the rest of the shop is not affected.

### Install the module

Each GitHub release attaches the module as a ZIP laid out like the shop
itself. Unzip it into the shop's root folder, the one that holds LiteCart's
`index.php` and its `includes` folder. It adds files and replaces none of
LiteCart's. With FTP or a hosting control panel, unzip it on your computer and
upload the folders inside it to that same folder.

Then, in the admin panel, open **Modules → Payment Modules** and click **OpenReceive:
Bitcoin Lightning**. Paste the wallet code described below and save: saving
installs the module.

From a shell, unzip it and install it with the module's own command, in the
shop's folder:

```sh
cd /var/www/html
curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.19/openreceive-litecart-0.6.19.zip
sudo -u www-data unzip -oq openreceive-litecart-0.6.19.zip
rm openreceive-litecart-0.6.19.zip
sudo -u www-data php ext/openreceive/cli.php install --url=https://shop.example/
```

Use your own shop's folder, web server user and address. `--url` is the
address customers open the shop at: the command line cannot see it by itself,
and the links it prints need it. Saving the module's settings in the admin
panel sets it too.

Installing creates the module's two tables and its order status, "Awaiting
Bitcoin payment", and adds the payment option to checkout and a job to
**Modules → Job Modules**. The option stays hidden until a wallet code is saved.

The ZIP already bundles the module's dependencies and the checkout's script,
under their own prefixed names, so Composer never runs. The GitHub source-code
ZIP is not an installable module.

To update, unzip the newer release's ZIP over the old one and run
`php ext/openreceive/cli.php install` again, or save the module's settings.

#### LiteCart in Docker

LiteCart's own `Dockerfile` leaves out GMP. Add it after the `FROM` line of
the shop's `Dockerfile`:

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends libgmp-dev \
 && docker-php-ext-install gmp && rm -rf /var/lib/apt/lists/*
```

**Before you rebuild, check that the Compose file keeps the shop's folder in a
volume or a mounted folder.** The Compose file in LiteCart's own repository
does not: it keeps only the database, so a rebuild drops the shop's settings
file, its product pictures and every module you added. Copy the folder out
of the container and mount it first. LiteCart's own image keeps it in
`/var/www/html/public_html`; use your image's folder:

```sh
docker compose cp litecart:/var/www/html/public_html ./shop
```

and, in the `litecart` service:

```yaml
    volumes:
      - ./shop:/var/www/html/public_html
```

Then run `docker compose up -d --build`. Run every command inside the
container, in the shop's folder, as its web user:

```sh
docker compose exec -T -u www-data litecart sh -c 'curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.19/openreceive-litecart-0.6.19.zip && unzip -oq openreceive-litecart-0.6.19.zip && unlink openreceive-litecart-0.6.19.zip'
docker compose exec -T -u www-data litecart php ext/openreceive/cli.php install --url=https://shop.example/
```

### Configure the wallet

You need a receive-only NWC code: a Nostr Wallet Connect code that can create
invoices and read payments but cannot spend. The module refuses a code that
can spend.

In the admin panel, open **Modules → Payment Modules → OpenReceive: Bitcoin
Lightning**, paste the code into **Wallet code (NWC)** and save. To accept
stablecoins too, paste a swap provider code into **Swap provider code**. The
page never shows either code again; it says only that it is saved. Leave a
field blank to keep the code it already has.

From a terminal, pipe each code into `configure` from your secret manager or a
protected file. Never type a code as a command argument:

```sh
sudo -u www-data php ext/openreceive/cli.php configure --nwc-uri=- < /secure/path/wallet-code
sudo -u www-data php ext/openreceive/cli.php configure --lsc-uri-primary=- < /secure/path/swap-code
sudo -u www-data php ext/openreceive/cli.php doctor
```

The settings page and `configure` both ask the wallet first and save the code
only when it answers as a receive-only wallet. Saving a swap code renames the
default "Bitcoin Lightning" to "Bitcoin & stablecoins"; **Name at checkout**,
or `--name="…"`, sets your own. Skip the swap code for Bitcoin-only checkout.

The settings page has three more choices: **Order status once paid**, which is
"Processing" when left blank; **Geo Zone Limitation**, to offer the option only
in some countries; and **Priority**, its place among the payment options.

Checkout offers the option in every currency the shop sells in that the price
feeds quote, and hides it in the others. See [currencies](https://openreceive.org/guides/currencies.md).

`doctor` checks the module, PHP and its extensions, each code as set or unset
(never its value), the order statuses, the payment option and its currencies,
the tables, the checkout's files, the wallet, the price feed, each swap
provider, when the wallet was last scanned and when the last pass over waiting
payments ran. It exits nonzero when a check fails.

#### Where the codes are kept

LiteCart stores every module's settings as plain text in its database. The
wallet and swap codes are not stored there: the module encrypts them with a
key it keeps in the file `data/openreceive.inc.php`, and puts the encrypted
text in its own table. A copy of the database alone does not give the codes
away. Back that file up with the shop; without it, save the codes again.

### Customers who leave the page

While a customer has the payment page open, it records the payment the moment
it settles. For a customer who closes the page first, the module's job does
it. LiteCart runs its jobs when somebody opens a page of the shop, at most
once an hour.

On a shop with few visitors, that can be a long wait. LiteCart's own answer is
a cron line that opens the shop's `push_jobs` address, which makes it run
every five minutes:

```cron
*/5 * * * * curl -fsS -o /dev/null https://shop.example/push_jobs
```

Put it in any crontab, or in your hosting control panel's cron jobs. It runs
all of LiteCart's jobs, not only this module's. `doctor` prints the line with
your shop's address, and so does the module's settings page when no pass has
run for two hours.

Each pass also finishes any order whose payment settled but which did not move
to its paid status, and every request of a payment page runs one pass too.

### Check it

Make a Lightning invoice through the same route the payment page uses, for a
new $5 test order, or for any order awaiting its OpenReceive payment by its id:

```sh
sudo -u www-data php ext/openreceive/cli.php test-invoice --new
sudo -u www-data php ext/openreceive/cli.php test-invoice <order id>
```

`--new` places an order with one line, "OpenReceive test payment", which is no
product of the shop and touches no stock, for a customer at
`openreceive-test@example.invalid`, whose email reaches no one. `--amount=`
changes what it costs. Cancel or delete the order under **Orders** when you
are done.

It prints the amount in sats, the Lightning invoice and the order's payment
page, then each method the checkout offers: Bitcoin Lightning, and each swap
asset with its network and whether it is available for this amount. A small
order is often below a swap provider's minimum; that is the amount, not a
fault. The payment page opens the checkout in any browser.

### How a payment works

1. The customer picks the OpenReceive option and confirms the order. LiteCart
   saves it in "Awaiting Bitcoin payment", empties the cart, sends its order
   email, and opens the payment page with the checkout on it.
2. The module charges the order's total with tax and shipping, in the order's
   currency, converted to sats at the current BTC price.
3. Once the wallet reports the payment, the module records it in its own
   tables. The order then gets the payment as its transaction number and moves
   to its paid status. LiteCart takes the stock and emails the customer if that
   status is set to do so.
4. The browser moves on to LiteCart's order page, which says the payment was
   received.

The payment page's address holds the order's secret key, the same one LiteCart
puts in its own order links, so only someone with that link can open it. A
customer who leaves can come back to it from the order's page, where a comment
reads "Pay for this order here:" with the link; LiteCart links the order's page
from the order email and from the account's order history. The page shows the
same Lightning invoice while it is still valid, and makes a new one after that.
The customer's session at the shop may end in the meantime.

The order's transaction number is the first 24 characters of the payment's
hash, which is what fits on LiteCart's printed order. A comment only your staff
can see holds the full hash and what the customer paid.

If your staff edited the order after the customer had opened the payment, so
that it now comes to another total or currency, the order is not moved to
paid. It stays in "Awaiting Bitcoin payment", and the comment says what
arrived and what the order comes to now. The money is in your wallet. Settle
the difference with the customer or refund the payment, then set the order's
status yourself.

A customer who opens a Lightning invoice, then starts a swap, and pays both has
paid twice. The order keeps the first payment, the module's payments table
keeps the second with the reason `duplicate_settlement`, and `doctor` lists the
order so that you can refund it.

An unpaid order waits until you cancel it, as with any other payment that never
came. If you move an order out of "Awaiting Bitcoin payment" and its payment
arrives afterwards, the module records the payment on the order, leaves the
status as you set it, adds a comment for your staff, and logs a warning.

Every line the module logs goes to LiteCart's `logs/openreceive.log`.

### Refunds and removal

The receive-only wallet cannot send refunds. Send a refund from your own
wallet, then set the order's status in LiteCart. A customer whose swap deposit
never converted reclaims it from the same payment page, while the order still
awaits its payment. If you turn on swaps, you commit to keeping that path
available. See [swap refunds](https://openreceive.org/guides/swap-refunds.md).

Disabling the module hides the payment option. An order already placed can
still be paid. Uninstalling it also removes its job and forgets both codes. It
keeps the two tables, which are a record of payments received, and the
"Awaiting Bitcoin payment" order status, which orders refer to.

### Tested, and not tested

Tested on 2026-12-19 with LiteCart 2.7.3, a test wallet and a test swap
provider.

On Apache with PHP 8.3 and MySQL 8.0, the release ZIP, installed and given its
code in the admin panel, which refused a malformed code and one that can spend.
In Chromium, a guest paying by Lightning and by USDT, a signed-in customer
coming back to their order from the account, and an order in euros. The same
order open in two browsers, which changed its status once; a customer whose
session ended while they were paying; and a visitor without the order's key,
who was refused. A payment that settled with no page open, recorded by
LiteCart's jobs; and a payment for an order cancelled first. A currency the
price feeds do not quote, a paid status other than "Processing", the shop's
own token check turned off, and disabling, uninstalling and reinstalling the
module, which kept the payment records.

On nginx with PHP-FPM 8.4 and MariaDB 10.11, with the shop in a subfolder,
installed and configured from the shell: `test-invoice`, its payment page, and
a guest's checkout.

The module's own tests also pass on PHP 8.2.

Not tested: themes other than LiteCart's default, checkout add-ons, a
commercial host's control panel, LiteCart releases before 2.7, and updating
from an older release of the module.
