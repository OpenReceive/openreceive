# OpenReceive agent directions (thirty bees)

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
docker compose exec -T -u www-data thirtybees sh -c 'curl -fsSLO https://github.com/OpenReceive/openreceive/releases/download/v{{release}}/openreceive-thirtybees-{{release}}.zip && unzip -oq openreceive-thirtybees-{{release}}.zip -d modules && rm openreceive-thirtybees-{{release}}.zip'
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
