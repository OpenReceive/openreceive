# thirty bees quickstart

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

## Install the module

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
curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.13/openreceive-thirtybees-0.6.13.zip
unzip -oq openreceive-thirtybees-0.6.13.zip -d modules
rm openreceive-thirtybees-0.6.13.zip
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

### thirty bees in Docker

thirty bees has no official image, so your shop's image is your own. If it
lacks GMP, add it to the shop's `Dockerfile`, after its `FROM` line:

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends libgmp-dev \
 && docker-php-ext-install gmp && rm -rf /var/lib/apt/lists/*
```

and run `docker compose up -d --build`. Run every command inside the
container, in the shop's folder, as its web user:

```sh
docker compose exec -T -u www-data thirtybees sh -c 'curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.13/openreceive-thirtybees-0.6.13.zip && unzip -oq openreceive-thirtybees-0.6.13.zip -d modules && rm openreceive-thirtybees-0.6.13.zip'
docker compose exec -T -u www-data thirtybees php modules/openreceive/cli.php install
```

## Configure the wallet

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

## Customers who leave the page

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

## Check it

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

## How a payment works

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

## Refunds and removal

The receive-only wallet cannot send refunds. Send a refund from your own
wallet, then record it in thirty bees. A customer whose swap deposit never
converted reclaims it from the same order's page, while the order still
awaits its payment. If you turn on swaps, you commit to keeping that path
available. See [swap refunds](swap-refunds.md).

Disabling the module hides the payment option and its checkout and rests its
scheduled pass. Uninstalling it also forgets both codes. It keeps the two
tables, which are a record of payments received, and the "Awaiting Bitcoin
payment" order state, which orders refer to.

## Tested, and not tested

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

## Next

- [Swap refunds](swap-refunds.md)
- [How OpenReceive stores payments](storage.md)
- [Payment safety](payment-safety-upgrade.md)
