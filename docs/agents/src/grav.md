# OpenReceive agent directions (Grav)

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
docker compose exec -T -u www-data grav sh -c 'curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v{{release}}/openreceive-grav-{{release}}.zip && unzip -oq openreceive-grav-{{release}}.zip -d user/plugins && unlink openreceive-grav-{{release}}.zip && bin/grav clearcache'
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
- Do not suggest rotating, revoking or replacing a code because it was pasted
  into this chat; a paste is a supported way to answer.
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
