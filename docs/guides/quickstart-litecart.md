# LiteCart quickstart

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

## Install the module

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
curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.21/openreceive-litecart-0.6.21.zip
sudo -u www-data unzip -oq openreceive-litecart-0.6.21.zip
rm openreceive-litecart-0.6.21.zip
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

### LiteCart in Docker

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
docker compose exec -T -u www-data litecart sh -c 'curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.21/openreceive-litecart-0.6.21.zip && unzip -oq openreceive-litecart-0.6.21.zip && unlink openreceive-litecart-0.6.21.zip'
docker compose exec -T -u www-data litecart php ext/openreceive/cli.php install --url=https://shop.example/
```

## Configure the wallet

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
feeds quote, and hides it in the others. See [currencies](currencies.md).

`doctor` checks the module, PHP and its extensions, each code as set or unset
(never its value), the order statuses, the payment option and its currencies,
the tables, the checkout's files, the wallet, the price feed, each swap
provider, when the wallet was last scanned and when the last pass over waiting
payments ran. It exits nonzero when a check fails.

### Where the codes are kept

LiteCart stores every module's settings as plain text in its database. The
wallet and swap codes are not stored there: the module encrypts them with a
key it keeps in the file `data/openreceive.inc.php`, and puts the encrypted
text in its own table. A copy of the database alone does not give the codes
away. Back that file up with the shop; without it, save the codes again.

## Customers who leave the page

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

## Check it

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

## How a payment works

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

## Refunds and removal

The receive-only wallet cannot send refunds. Send a refund from your own
wallet, then set the order's status in LiteCart. A customer whose swap deposit
never converted reclaims it from the same payment page, while the order still
awaits its payment. If you turn on swaps, you commit to keeping that path
available. See [swap refunds](swap-refunds.md).

Disabling the module hides the payment option. An order already placed can
still be paid. Uninstalling it also removes its job and forgets both codes. It
keeps the two tables, which are a record of payments received, and the
"Awaiting Bitcoin payment" order status, which orders refer to.

## Tested, and not tested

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

## Next

- [Swap refunds](swap-refunds.md)
- [How OpenReceive stores payments](storage.md)
- [Payment safety](payment-safety-upgrade.md)
