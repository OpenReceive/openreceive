This is the full file; follow it from Step 0.

# OpenReceive agent directions (Grav)

```sh
# READ THIS FIRST: this file is 28 KB and a summary drops required steps. Save it whole, then read it:
curl -fsSL https://openreceive.org/agent-directions/grav/full.md -o openreceive-directions.md
# A web fetch gives a summary and a shell cuts long output: read openreceive-directions.md in parts; delete it at the end.
# Skip the download only if you already have all of it: pasted, read from disk or fetched raw.
```

**Step 0 in brief** (Step 0 below has the details):

- Before installing or editing anything, ask the user for a receive-only NWC code. One question per message.
- Next ask for the LSC code. If the user wants stablecoins, USDT, USDC, ETH, SOL or crypto, do not ask yes/no first.
- Offer the private file first (Step 0), then a paste in this chat. The user runs no command and opens no admin page.
- Store each code yourself as Step 2 says. Never put a code in a shell command.
- Setup is done only when the NWC code is saved, and the LSC code is saved or the user said "Bitcoin only".

These directions describe OpenReceive 0.6.20.

Install and configure the OpenReceive plugin in the Grav site you are working
in. Preserve its theme, pages, accounts and settings. The plugin is a ZIP that
bundles the PHP engine and the checkout's script: do not install Composer or
npm packages into Grav, and do not clone the OpenReceive repository.

The one required credential is a receive-only NWC code (Nostr Wallet Connect):
a string from the owner's wallet that can create invoices and read their
status, and cannot spend. A swap provider (an "LSC" code) optionally lets
visitors pay with USDT, USDC, ETH or SOL instead; the provider converts the
payment to BTC over Lightning in the owner's connected wallet. Available
assets and networks depend on the provider.

Run every `bin/plugin` and `bin/grav` command below in the site's folder (the
one that holds `bin/grav`), as the web server's user, never as root: a root
run leaves files in `cache` and `user/data` that the web server cannot write.
When the site runs in Docker, that is
`docker compose exec -T -u www-data grav bin/plugin openreceive …` (`-T` passes
stdin through; use the site service's own name; add `-w` with the site's
folder if the container does not start there). On a server, it is
`sudo -u www-data bin/plugin openreceive …` with the site's own user.

## Step 0 — ask for the two codes, one question at a time

Before anything else, check one thing: whether OpenReceive is already
installed (`ls user/plugins/openreceive`). If it is, run
`bin/plugin openreceive doctor`: it prints `NWC_URI: set` or `unset` (likewise
`LSC_URI_PRIMARY`), never the values. A code that is already set is not asked
for again; if both are set, skip to Step 3.

Otherwise your next action is a question to the user. Do not download the
plugin, edit Docker files or search anywhere else before asking it. Do not
read `user/config`, deploy config, container environments or other projects
looking for a code: a new install has neither code yet.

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
   or no first. Otherwise ask whether visitors should also be able to pay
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

## Step 1 — install the plugin

The plugin needs Grav 2.0 or later on 64-bit PHP 8.3 or later with GMP, sodium
and SQLite. Check first: `bin/grav --version`, and `php -m`, which must list
`gmp`, `sodium` and `pdo_sqlite`. In Docker, run both inside the container. Grav's own Dockerfile leaves out GMP. Add it there:

1. In the site's `Dockerfile`, after its `FROM` line, add:

   ```dockerfile
   RUN apt-get update && apt-get install -y --no-install-recommends libgmp-dev \
    && docker-php-ext-install gmp && rm -rf /var/lib/apt/lists/*
   ```

   When the Compose file names a ready-made `image:` instead, put a
   `Dockerfile` next to it with `FROM` that image and the lines above, and
   replace the `image:` line with `build: .`.
2. Check that the Compose file keeps the site in a volume or a mounted folder.
   If it keeps neither the site's folder nor its `user` folder, stop and say
   so: rebuilding would erase the pages.
3. Run `docker compose up -d --build`, which can take a few minutes: give the
   command that long, or run it in the background. Check `php -m` again.

On a server without GMP, say which PHP extension is missing and stop:
installing PHP extensions on the user's server is theirs to decide. On Grav
1.7, say the plugin needs Grav 2.0 and stop.

The plugin is the ZIP attached to this GitHub release, one `openreceive`
folder. Unzip it into the site's `user/plugins` folder; it changes no Grav
file. Never install the GitHub source-code ZIP or a ZIP from an older release.
In Docker, download and unpack it inside the container, as the web user:

```sh
docker compose exec -T -u www-data grav sh -c 'curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v0.6.20/openreceive-grav-0.6.20.zip && unzip -oq openreceive-grav-0.6.20.zip -d user/plugins && unlink openreceive-grav-0.6.20.zip && bin/grav clearcache'
```

On a server, run the same commands in the site's folder, as the site's user.
The plugin is on as soon as it is there. It changes no page until one holds an
OpenReceive tag.

## Step 2 — store the codes

Store each code yourself, one at a time, and never as a shell argument. Finish
all three steps for the NWC code before you start on the LSC code:

1. Write the code with your file-editing tool, not a shell command (no
   `echo`, `printf` or heredoc), to a new file outside the site's folder:
   `/tmp/openreceive-code` for the NWC code, `/tmp/openreceive-swap-code` for
   the LSC code.
2. Run `bin/plugin openreceive configure --nwc-uri=- < /tmp/openreceive-code`.
   In Docker: `docker compose exec -T -u www-data grav bin/plugin openreceive configure --nwc-uri=- < /tmp/openreceive-code`.
   For the LSC code: `--lsc-uri-primary=- < /tmp/openreceive-swap-code`.
3. Delete that file (`unlink /tmp/openreceive-code`), whether the command
   passed or not.

The command asks the wallet first and saves the code only when the wallet
answers as receive-only; a failure saves nothing. If it reports spend methods
such as `pay_invoice`, ask the user for a receive-only code again. Never write
a code into `user/config` or any other file in the site's folder yourself.

Then run `bin/plugin openreceive doctor`. It names any failed check and exits
nonzero; fix it before going on.

If the `user` folder is a Git repository, add these three lines to its
`.gitignore`, with paths from that repository's root, so neither the codes nor
what is sold is ever committed: `config/plugins/openreceive.yaml`,
`config/openreceive/` and `data/openreceive/`.

## Step 3 — one page that takes a payment, then stop

A page sells something when it holds a tag. There are three, and the attributes
are in the quickstart below:

```markdown
[openreceive price="5.00"]Buy me a coffee[/openreceive]

[openreceive price="7.50" file="guide.pdf"]The brewing guide[/openreceive]

[openreceive-paywall price="2.00"]
Text that opens once it is paid for.
[/openreceive-paywall]
```

If the user said what to sell, where and for how much, put that tag on that
page. Keep the rest of the page as it is, and never invent a price.

Either way, make one test page, so the user can see the checkout. Write this to
`user/pages/pay-test/default.md`, as the site's user. Its folder has no number,
so no menu lists it. In Docker, when `user` is not a folder on the host, write
the file outside the site and copy it in with
`docker compose exec -T -u www-data grav sh -c 'mkdir -p user/pages/pay-test && cat > user/pages/pay-test/default.md' < /tmp/pay-test.md`:

```markdown
---
title: Payment test
metadata:
  robots: noindex
---

[openreceive price="20.00"]Payment test[/openreceive]
```

`20.00`, in the currency of the plugin's settings (USD unless changed), is
above the swap providers' minimums, so the user can try every method. Then
check it, and mint a test invoice through the route the button uses:

```sh
bin/grav clearcache
bin/plugin openreceive doctor
bin/plugin openreceive test-invoice --amount=20.00
```

Doctor must list `/pay-test: button "Payment test" for 20.00 USD` under its
tags. `test-invoice` prints the amount in sats, the BOLT11 invoice and the
methods the checkout offers, each swap asset marked available or followed by
the reason it is not. That reason is for you, not the user. "Below the provider
minimum" or "above the provider maximum" is about the amount, not a fault. Only
when the reason says the provider is unreachable does doctor's "Swap provider"
line have more detail. `doctor` and `test-invoice` are the whole check.

You cannot pay the invoice: the code is receive-only. Do not pay, settle or
mark an order paid, and do not look for a way to (a wallet control port, a test
endpoint, another wallet). If the user wants a real settlement test, they press
the button on the test page and pay with their own wallet; the page then thanks
them.

Setup ends here. Once doctor is clean, your last message starts "Setup is
finished" and has at most seven short lines: the test page's whole address
(under Docker, with the port the Compose file publishes), and that they can
delete `user/pages/pay-test` when done; the methods the checkout
offers (Bitcoin, plus USDT, USDC, ETH and SOL when the swap code is saved); one
tag to copy into a page of their own, for a pay button; that
https://openreceive.org/guides/quickstart-grav shows paid downloads and
paywalls; and the crontab entry below. Do not list each coin's availability,
mention a minimum, or say a coin will not work. Do not list what you changed or
what doctor checked. Send nothing after it.

Grav's scheduler looks for payments whose visitor left before they settled. It
needs one crontab entry, which doctor's "Waiting payments" line prints for this
site. Give the user that entry, and do not add it yourself, or any containers,
services or workers. If their Grav scheduler already runs, say nothing is
needed. Under Docker it goes in the host's crontab, with the folder that holds
this site's Compose file:
`* * * * * cd /path/to/site && docker compose exec -T -u www-data grav bin/grav scheduler`.
On a new install doctor says payments were never looked for. That is expected,
not something to fix.

## Non-negotiables

- Never print, log or commit a code, never put one in a shell argument, and
  never write one into source files, `user/config`, a page or browser code.
  Doctor's set/unset is all you report.
- A code pasted into this chat is a supported way to answer.
- Work only in this site. Never read or run anything from another project or
  directory on this machine (its `node_modules`, tools or source), for any
  reason. A browser, Playwright, hand-made calls to the checkout's routes,
  database queries and reading the plugin's source are not part of setup: when
  doctor or `test-invoice` fails, report its output.
- Run `bin/plugin` and `bin/grav` as the web server's user, never as root.
- Receive-only NWC is required. Never get past the preflight with a code that
  can spend.
- A file that is sold goes in `user/config/openreceive/files` and nowhere else.
  Grav's web server files let anybody fetch PDFs, audio and images from
  `user/data` and from a page's own folder.
- Never disable or remove the plugin while a page holds a paywall: Grav would
  then print the locked text to everybody.
- Do not add an external database, a shop or custom fulfillment code, and do
  not edit Grav's own files or the theme. The Dockerfile lines that add GMP,
  and the Compose line that builds it if one was needed, are the only
  deployment change.
- IF SWAPS ARE ON, KEEP THE ROUTE BACK. A deposit that arrives short or late
  becomes refundable, and the visitor claims it later with the same button on
  the same page. Keep the plugin and the page while swap payments may still
  need a refund. https://openreceive.org/guides/swap-refunds.md
- A receive-only wallet cannot send refunds. Refund a settled payment manually
  from the wallet.

## Further reading

- [Grav Quickstart](https://openreceive.org/guides/quickstart-grav.md)
- [Automated Swaps](https://openreceive.org/guides/automated-swaps.md)
- [Swap Refunds](https://openreceive.org/guides/swap-refunds.md)
- [Lightning Swap Connect URI](https://openreceive.org/guides/lightning-swap-connect.md)
- [Security](https://openreceive.org/guides/security.md)
- [Currencies](https://openreceive.org/guides/currencies.md)
- [Price Feeds](https://openreceive.org/guides/price-feeds.md)

---

## The quickstart, in full

Inlined verbatim so this file needs no network access. Steps 0–3 above are the setup and this is their reference: where the two differ, the steps win, and its admin screens are only for a Grav site with no shell.
The page it comes from is https://openreceive.org/guides/quickstart-grav.

## Grav quickstart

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

### Install the plugin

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

#### Grav in Docker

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

### Configure the wallet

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

### Sell something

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

#### Where to keep the files you sell

Keep them in `user/config/openreceive/files`, the default, or in a folder
outside the site that PHP may read; the **Folder of paid files** setting
changes it. Do not use `user/data` or a page's own folder: Grav lets a web
server serve PDFs, audio and images from there to anybody who knows the
address.

### Who can open what they paid for

Visitors need no account. The plugin gives the browser that pays a cookie, and
what it paid for opens in that browser until 400 days pass without it opening
there. Next to a download or an opened paywall stands a button, "Copy the link for your
other devices". That link opens the same thing in up to 10 browsers.

When a visitor is signed in with Grav's Login plugin, the payment belongs to
their account too, and opens wherever they sign in. A page behind Login's
`access:` rules sells and opens nothing to a visitor who may not read it.

### Visitors who leave the page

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

### See your payments

The plugin's page in the admin lists the last ten. `bin/plugin openreceive
orders` lists more. To get an email for each payment, set up Grav's Email
plugin and fill in **Email me about each payment**.

Other plugins can listen for the event `onOpenReceivePaid`. It runs once for
each paid order, after the payment is recorded, with the order in
`$event['order']`: its reference, kind, name, page, price, currency and
payment hash.

### Check it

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

### How a payment works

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

### Refunds and removal

The receive-only wallet cannot send refunds. Send a refund from your own
wallet. A visitor whose swap deposit never converted reclaims it from the same
page: the button opens the same order again in their browser. If you turn on
swaps, you commit to keeping the page and the plugin in place for that. After
you change a price, the button makes a new order; to let a visitor back to a
deposit they made before, set the old price again until they have claimed it.
See [swap refunds](https://openreceive.org/guides/swap-refunds.md).

Disable the plugin and Grav prints its tags as plain text, **with everything
behind a paywall**. Before you disable or remove it, take the paywalled text
out of your pages. Removing the plugin keeps its settings, the paid files and
the orders file, which is a record of payments received.

### Tested, and not tested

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
