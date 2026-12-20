# OpenReceive for LiteCart

Take Bitcoin Lightning payments in a [LiteCart](https://www.litecart.net)
store, straight into your own wallet. The customer picks the payment option at
checkout, LiteCart places the order, and the customer pays on the next page;
the order then moves to "Processing", or to the status you choose.

OpenReceive supports optional swaps from **USDT, USDC, SOL, and ETH** through
a configured swap provider. The provider converts the payment to **BTC over
Lightning**, which settles into the merchant's connected wallet. Available
assets and networks depend on the provider; swaps are optional.

LiteCart owns customers, orders, prices and stock. The module bundles the
OpenReceive PHP engine, which keeps payment attempts in two tables of
LiteCart's own database. A settled payment puts its payment hash on the order
as the transaction id and moves the order to the paid status, with the status
email if that status sends one.

Docs and setup: [LiteCart quickstart](https://openreceive.org/guides/quickstart-litecart)

## Install

Requires LiteCart 2.7 on 64-bit PHP 8.2 or later with GMP, sodium and mysqli,
and LiteCart's MySQL or MariaDB database.

Each GitHub release attaches `openreceive-litecart-<version>.zip`. Unzip it
into the shop's root folder, the one that holds LiteCart's `index.php`. It
adds files and replaces none of LiteCart's. Then, in the admin panel, open
**Modules → Payment Modules**, choose **OpenReceive: Bitcoin Lightning**, paste the
receive-only NWC code and save. Or, as the web server's user, from the shop's
folder:

```sh
php ext/openreceive/cli.php install --url=https://shop.example/
php ext/openreceive/cli.php configure --nwc-uri=- < /path/to/code-file
php ext/openreceive/cli.php doctor
```

The source directory is not an installable module: the release ZIP bundles
the dependencies, prefixed inside `vendor.phar`, and the checkout's script.

## Commands

LiteCart has no console of its own, so the module brings one,
`php ext/openreceive/cli.php <command>`:

- `install` installs the module, or finishes an update after its files were
  replaced with a newer release. `--url` tells the command line the shop's
  address, which it cannot see by itself.
- `configure --nwc-uri=-` (or `--lsc-uri-primary=-`) saves a code read from
  stdin, encrypted, after the wallet answers as receive-only, and turns the
  payment option on.
- `doctor` checks the install and prints each code as set or unset.
- `test-invoice <order id>`, or `--new`, makes a Lightning invoice through the
  checkout's own route.
- `reconcile` runs one settlement pass. LiteCart's jobs run one too, when
  somebody opens a page of the shop, at most once an hour. LiteCart's own cron
  line for its jobs, which `doctor` prints, makes that every five minutes.

## Where the codes are kept

LiteCart stores a module's settings as plain text, so the codes are not among
them. The module seals them with a key in `data/openreceive.inc.php` and keeps
the sealed text in its own table. Back that file up with the shop: without it
the codes have to be saved again.

## Build

From the repository root, with Node 22+, PHP 8.3+ with GMP and sodium, and
Composer:

```sh
npm ci
npm run build:packages
composer install --working-dir=packages/php/litecart
npm run release:litecart:build
```

This writes `dist/openreceive-litecart-<version>.zip`.

## License

MIT
