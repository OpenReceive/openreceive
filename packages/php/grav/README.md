# OpenReceive for Grav

Pay buttons, paid downloads and paywalls for [Grav](https://getgrav.org) 2.
Visitors pay with Bitcoin over Lightning, straight into your own wallet. With a
swap provider they can also pay with USDT, USDC, SOL and ETH, which the
provider converts to BTC over Lightning into the same wallet; which coins and
networks it takes is up to the provider.

No shop, no shortcode plugin and no account with a payment company: write a tag
in a page, and the plugin puts a button in its place.

```markdown
[openreceive price="5.00"]Buy me a coffee[/openreceive]

[openreceive price="7.50" file="guide.pdf"]The brewing guide[/openreceive]

[openreceive-paywall price="2.00"]
Text that opens once it is paid for.
[/openreceive-paywall]
```

## Requirements

Grav 2.0 or later, on 64-bit PHP 8.3 or later with the `gmp`, `sodium` and
`pdo_sqlite` extensions.

## Installation

Unzip the release's `openreceive` folder into `user/plugins` and clear Grav's
cache. The plugin's dependencies are bundled under names of their own, so
Composer never runs on your site.

## Configuration

Open **Plugins → OpenReceive** in the admin and paste a receive-only Nostr
Wallet Connect (NWC) code into **Wallet code**. The plugin asks the wallet
before it saves, and refuses a code that can spend. Or use a terminal:

```sh
bin/plugin openreceive configure --nwc-uri=- < /secure/path/wallet-code
bin/plugin openreceive doctor
```

| Setting | Default | What it is |
| --- | --- | --- |
| `nwc_uri` | | The receive-only wallet code |
| `lsc_uri_primary` | | A swap provider code, for USDT, USDC, SOL and ETH. Optional |
| `currency` | `USD` | The currency of a price whose tag names none. `SATS` for satoshis |
| `files` | `user://config/openreceive/files` | The folder of the files you sell |
| `notify` | | Your address, for an email about each payment. Needs the Email plugin |

## What it does on your site

- It reads the tags in your pages' Markdown and replaces each with a button.
  What you sell never reaches the page, its Markdown version, feeds, search or
  the cache before it is paid for.
- It answers requests under `/openreceive/` and adds its script and styles only
  to pages that hold a tag. The script is part of the plugin, not loaded from
  another site.
- It connects to the Nostr relay in your wallet code, to the price feeds that
  convert a price to satoshis, and to the swap provider if you set one up.
- It sets one cookie, `openreceive_browser`, in browsers that press a button,
  so they can open what they paid for.
- It keeps its orders in `user/data/openreceive/openreceive.sqlite`.

**Before you disable or remove the plugin**, take the paywalled text out of
your pages: without the plugin, Grav prints it to everybody.

## Commands

| Command | What it does |
| --- | --- |
| `bin/plugin openreceive doctor` | Checks PHP, the codes, every tag, the wallet and the swap provider |
| `bin/plugin openreceive configure` | Saves a code from standard input |
| `bin/plugin openreceive test-invoice` | Makes a real invoice, as a visitor's click does |
| `bin/plugin openreceive orders` | Lists the payments |
| `bin/plugin openreceive reconcile` | Looks for payments whose visitor has left |

Grav's scheduler runs `reconcile` every five minutes once its cron line is in
place (**Tools → Scheduler**).

## For other plugins

`onOpenReceivePaid` fires once for each paid order, after the payment is
recorded, with the order in `$event['order']`.

## Documentation

The [Grav quickstart](https://openreceive.org/guides/quickstart-grav) has every
attribute, how access works for visitors with and without an account, Docker,
refunds and what was tested.

MIT licensed. The plugin is developed in
[OpenReceive/openreceive](https://github.com/OpenReceive/openreceive/tree/master/packages/php/grav).
