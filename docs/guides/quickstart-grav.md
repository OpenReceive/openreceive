# Grav quickstart

[Grav](https://getgrav.org) is an open-source content management system that
keeps its pages in Markdown files, with no database. The OpenReceive plugin
lets a page take payments: a pay button, a paid download, or a paywall that
opens the rest of the page. Visitors pay with Bitcoin over Lightning, straight
into your own wallet. With a swap provider they can also pay with USDT, USDC,
SOL and ETH, which the provider converts to BTC over Lightning into the same
wallet; which coins and networks it takes is up to the provider.

You write a tag in a page, and the plugin puts a button in its place. No other
plugin is needed: no shop, no shortcode plugin and no account with a payment
company. The plugin keeps its orders in an SQLite file of its own, in Grav's
`user/data` folder.

Requirements: Grav 2.0 or later, on 64-bit PHP 8.3 or later with GMP, sodium
and SQLite (`pdo_sqlite`).

## Install the plugin

Each GitHub release attaches the plugin as a ZIP with one folder,
`openreceive`. Unzip it into Grav's `user/plugins` folder, in the site's
folder:

```sh
cd /var/www/html
curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.20/openreceive-grav-0.6.20.zip
unzip -oq openreceive-grav-0.6.20.zip -d user/plugins
rm openreceive-grav-0.6.20.zip
chown -R www-data:www-data user/plugins/openreceive
sudo -u www-data bin/grav clearcache
```

Use your own site's folder and web server user. On hosting without a shell,
unzip it on your computer and upload the `openreceive` folder into
`user/plugins`, then clear the cache in the admin.

The ZIP already bundles the plugin's dependencies and the checkout's script,
under their own prefixed names, so Composer never runs and nothing in Grav's
own `vendor/` changes. The GitHub source-code ZIP is not an installable
plugin.

To update, unzip the newer release's ZIP over the old one and clear the cache.

### Grav in Docker

Grav's own Dockerfile leaves out GMP. Add it to the site's `Dockerfile`, after
its `FROM` line:

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends libgmp-dev \
 && docker-php-ext-install gmp && rm -rf /var/lib/apt/lists/*
```

and run `docker compose up -d --build`. Run every command inside the
container, in the site's folder, as its web user:

```sh
docker compose exec -T -u www-data grav sh -c 'curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.20/openreceive-grav-0.6.20.zip && unzip -oq openreceive-grav-0.6.20.zip -d user/plugins && rm openreceive-grav-0.6.20.zip && bin/grav clearcache'
```

Keep the site's `user` folder in a volume, as for any Grav site: it holds the
settings, the paid files and the orders.

## Configure the wallet

You need a receive-only NWC code: a Nostr Wallet Connect code that can create
invoices and read payments but cannot spend. The plugin refuses a code that
can spend.

In the admin, open **Plugins → OpenReceive**. Paste the code into **Wallet
code** and save. To accept stablecoins too, paste a swap provider code into
**Swap provider code**. The admin never shows either code again.

From a terminal, pipe each code into `configure` from your secret manager or a
protected file. Never type a code as a command argument:

```sh
sudo -u www-data bin/plugin openreceive configure --nwc-uri=- < /secure/path/wallet-code
sudo -u www-data bin/plugin openreceive configure --lsc-uri-primary=- < /secure/path/swap-code
sudo -u www-data bin/plugin openreceive doctor
```

The settings page and `configure` both ask the wallet first, and save the code
only when it answers as a receive-only wallet. Skip the swap code for a
Bitcoin-only checkout.

Both codes are kept in `user/config/plugins/openreceive.yaml`, where Grav keeps
every plugin's settings. Grav's `.htaccess` and its nginx file both refuse to
serve that folder. If you keep your `user` folder in Git, leave this file out
of it, with `user/config/openreceive` (the paid files) and
`user/data/openreceive` (the orders).

`doctor` checks the plugin, PHP and its extensions, each code as set or unset
(never its value), the orders file, every tag on the site, the checkout's
files, the wallet, the price feed, each swap provider, and when waiting
payments were last looked for. It exits nonzero when a check fails.

## Sell something

Write a tag in any page, in the admin's editor or in the page's file.

**A pay button**, for a tip, a donation or a service. `thanks` is what the
visitor reads once it is paid:

```markdown
[openreceive price="5.00" thanks="Thank you! I will write to you today."]Buy me a coffee[/openreceive]
```

**A paid download.** Put the file in `user/config/openreceive/files`, and name
it in the tag:

```markdown
[openreceive price="7.50" file="guide.pdf"]The brewing guide[/openreceive]
```

**A paywall.** What stands between the two tags opens once it is paid for:

```markdown
The first part is free.

[openreceive-paywall price="2.00"]

The rest of the story, with **any** Markdown.

[/openreceive-paywall]
```

Every tag takes these attributes:

| Attribute | What it does |
| --- | --- |
| `price` | What it costs, such as `5.00`. Required |
| `currency` | The price's currency, such as `EUR`, or `SATS` for a price in satoshis. Without it, the one in the plugin's settings |
| `name` | What the visitor sees on the checkout, and you in the list of payments. Without it, the words between the tags, the file's name or the page's title |
| `button` | The words on the button |
| `thanks` | For a pay button: what the visitor reads after paying |
| `file` | For a download: the file's name, with no folder |
| `id` | Downloads and paywalls that share an `id`, on one page or several, open with one payment |

Two downloads or paywalls on one page that are the same thing (no `id` or
`name` of their own, or the same file) open with one payment and must have
the same price. If a later one has another price, it is not sold, and
`bin/plugin openreceive doctor` names it: give it the same price, or an `id`
of its own.

A pay button can be paid again and again. A download or a paywall stays open
for whoever paid, also when you change its price later. A paywall you rename
counts as a new one; give it an `id` first if you expect to.

A paywall cannot hold another OpenReceive tag. A tag inside a code block or
between backticks is shown as written, and so is one after a backslash.

When a tag has a mistake in it, the page shows "This is not available right
now." in its place, and `doctor` says what is wrong. A paywall with a mistake
stays closed, and one you forgot to close locks the rest of the page.

### Where to keep the files you sell

Keep them in `user/config/openreceive/files`, the default, or in a folder
outside the site that PHP may read; the **Folder of paid files** setting
changes it. Do not use `user/data` or a page's own folder: Grav lets a web
server serve PDFs, audio and images from there to anybody who knows the
address.

## Who can open what they paid for

Visitors need no account. The plugin gives the browser that pays a cookie, and
what it paid for opens in that browser until 400 days pass without it opening
there. Next to a download or an opened paywall stands a button, "Copy the link for your
other devices". That link opens the same thing in up to 10 browsers.

When a visitor is signed in with Grav's Login plugin, the payment belongs to
their account too, and opens wherever they sign in. A page behind Login's
`access:` rules sells and opens nothing to a visitor who may not read it.

## Visitors who leave the page

While the checkout is open, it records the payment the moment it settles. A
visitor who leaves first and comes back with the same browser finds what they
paid for: their next visit looks for the payment again.

Grav's scheduler does the same for visitors who never return, every five
minutes, so their payment reaches your list and your email. The scheduler
needs one cron line, which Grav shows under **Tools → Scheduler** and `doctor`
prints:

```cron
* * * * * cd /var/www/html;/usr/bin/php bin/grav scheduler 1>> /dev/null 2>&1
```

Add it to the web server user's own crontab (`sudo crontab -u www-data -e`). If
your site already runs Grav's scheduler, there is nothing to add. With Docker,
add this to the host's crontab, with your Compose project's folder:

```cron
* * * * * cd /path/to/site && docker compose exec -T -u www-data grav bin/grav scheduler
```

To look for waiting payments right now, run `bin/plugin openreceive reconcile`.

## See your payments

The plugin's page in the admin lists the last ten. `bin/plugin openreceive
orders` lists more. To get an email for each payment, set up Grav's Email
plugin and fill in **Email me about each payment**.

Other plugins can listen for the event `onOpenReceivePaid`. It runs once for
each paid order, after the payment is recorded, with the order in
`$event['order']`: its reference, kind, name, page, price, currency and
payment hash.

## Check it

Make a real Lightning invoice, through the same route a visitor's click uses:

```sh
sudo -u www-data bin/plugin openreceive test-invoice
sudo -u www-data bin/plugin openreceive test-invoice --amount=20.00
```

It prints the amount in sats and the invoice, then each method the checkout
offers: Bitcoin Lightning, and each swap asset with its network and whether it
is available for this amount. A small amount is often below a swap provider's
minimum; that is the amount, not a fault.

To see the checkout itself, put a pay button on a page and press it.

## How a payment works

1. The visitor presses the button. The plugin reads the price from the page's
   own file, never from the browser, and makes an order.
2. The checkout opens in the button's place. It asks for a Lightning invoice
   for the order's price, converted to sats at the current BTC price. Only the
   browser or account that made the order may ask for its invoice or follow
   its payment.
3. Once the wallet reports the payment, the plugin marks the order paid in the
   same database transaction that settles it.
4. The page shows the thanks, the download or the rest of the text, without
   loading again.

What you sell is never in the page before it is paid for: not in its HTML, not
in the Markdown version Grav serves at the same address with `.md`, and not in
feeds, search results or Grav's cache. They hold only the button.

Anybody who can edit your pages can set a price and write what is behind a
paywall, and can read what others wrote there, as with any text on the site.

## Refunds and removal

The receive-only wallet cannot send refunds. Send a refund from your own
wallet. A visitor whose swap deposit never converted reclaims it from the same
page: the button opens the same order again in their browser. If you turn on
swaps, you commit to keeping the page and the plugin in place for that. After
you change a price, the button makes a new order; to let a visitor back to a
deposit they made before, set the old price again until they have claimed it.
See [swap refunds](swap-refunds.md).

Disable the plugin and Grav prints its tags as plain text, **with everything
behind a paywall**. Before you disable or remove it, take the paywalled text
out of your pages. Removing the plugin keeps its settings, the paid files and
the orders file, which is a record of payments received.

## Tested, and not tested

Tested on 2026-12-19 with Grav 2.2.47, its admin 2.2.37 and the Quark 2 theme,
on PHP 8.3, with a test wallet and a test swap provider, from the release ZIP.
In Chromium, on Apache with Grav's `.htaccess` and on nginx with PHP-FPM and
Grav's own nginx file: a pay button, a download and a paywall paid by
Lightning, and a button paid by USDT on Solana; loading the page again and
pressing the button, which gave the same invoice; another visitor, with an
order of their own and without, refused; and the copied link opening a paywall
in another browser. The settings page saved good codes and refused a malformed
one and one that can spend.

On a second site, in a subfolder, with English and German pages: one payment
opened both languages; a paywall on a blog's list page; a payment whose
visitor had left, recorded by Grav's scheduler; a visitor who came back; a
signed-in account on two devices; the email to the owner; and another plugin
hearing of the payment.

Not tested: Grav 1.7, themes other than Quark 2, a content delivery network in
front of the site, and updating from an older release of the plugin.

## Next

- [Swap refunds](swap-refunds.md)
- [Currencies](currencies.md)
- [How OpenReceive stores payments](storage.md)
