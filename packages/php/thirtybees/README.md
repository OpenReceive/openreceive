# OpenReceive for thirty bees

Take Bitcoin Lightning payments in a [thirty bees](https://thirtybees.com)
store, straight into your own wallet. The customer picks the payment option at
checkout and pays on thirty bees' own order confirmation page; the order moves
to "Payment accepted" as with any other payment module.

OpenReceive supports optional swaps from **USDT, USDC, SOL, and ETH** through
a configured swap provider. The provider converts the payment to **BTC over
Lightning**, which settles into the merchant's connected wallet. Available
assets and networks depend on the provider; swaps are optional.

thirty bees owns customers, orders, prices and carriers. The module bundles the
OpenReceive PHP engine, which keeps payment attempts in two tables of thirty
bees' own database. A settled payment is recorded the way thirty bees' own
payment modules record one: an order payment whose transaction id is the
payment hash, then the order's move to "Payment accepted", with its invoice
and email. Store credit a customer spends on the order is taken off what the
checkout charges.

An invoice stays payable in the wallet after the merchant changed its order.
A payment whose invoice was made for another amount or currency than the
order owes is recorded on the order for what was paid, and the order moves to
"Payment error" instead of "Payment accepted", as thirty bees does with any
payment that is not the order's total. The shop's log (Advanced Parameters >
Logs) names both amounts.

Docs and setup: [thirty bees quickstart](https://openreceive.org/guides/quickstart-thirtybees)

## Install

Requires thirty bees 1.7.0 or later on 64-bit PHP 8.2 or 8.3 with GMP and
sodium, and thirty bees' MySQL or MariaDB database. Use the thirty bees build
for your PHP version. Older thirty bees releases ship for PHP 7.4, below the
engine's floor.

Each GitHub release attaches `openreceive-thirtybees-<version>.zip`, one
`openreceive/` folder. Upload it in the back office under **Modules and
Services → Add a new module**, click **Install** on OpenReceive, then
**Configure**, and save the receive-only NWC code. Or unzip it into `modules/`
and, as the web server's user, from the shop's folder:

```sh
php modules/openreceive/cli.php install
php modules/openreceive/cli.php configure --nwc-uri=- < /path/to/code-file
php modules/openreceive/cli.php doctor
```

The source directory is not an installable module: the release ZIP bundles
the dependencies, prefixed inside `vendor.phar`, and the checkout's script.

## Commands

thirty bees has no console of its own, so the module brings one,
`php modules/openreceive/cli.php <command>`:

- `install` installs the module, or finishes an update after its files were
  replaced with a newer release.
- `configure --nwc-uri=-` (or `--lsc-uri-primary=-`) saves a code read from
  stdin, encrypted, after the wallet answers as receive-only, and turns the
  payment option on.
- `doctor` checks the install and prints each code as set or unset.
- `test-invoice <order id>`, or `--new`, makes a Lightning invoice through the
  checkout's own route.
- `reconcile` runs one settlement pass. thirty bees' scheduler runs one too,
  when somebody opens a page of the shop; on a shop with few visitors, run it
  from cron every five minutes.

## Build

From the repository root, with Node 22+, PHP 8.3+ with GMP and sodium, and
Composer:

```sh
npm ci
npm run build:packages
composer install --working-dir=packages/php/thirtybees
npm run release:thirtybees:build
```

This writes `dist/openreceive-thirtybees-<version>.zip`.

## License

MIT
