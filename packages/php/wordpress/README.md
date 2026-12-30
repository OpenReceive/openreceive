# OpenReceive for WordPress + WooCommerce

Receive Bitcoin Lightning payments directly into your wallet. WooCommerce owns
orders, prices, stock and email; the bundled PHP engine owns payment attempts
in the existing WordPress database. Both classic and block checkout use the
same OpenReceive checkout on the order-pay page. HPOS is supported.

Docs and setup: [WooCommerce quickstart](https://openreceive.org/guides/quickstart-woocommerce)

OpenReceive supports optional swaps from **USDT, USDC, SOL, and ETH** through
a configured swap provider. The provider converts the payment to **BTC over
Lightning**, which settles into the merchant's connected wallet. Available
assets and networks depend on the provider; swaps are optional.

## Install

Requires WordPress 6.6+, WooCommerce 9+, PHP 8.2+ (64-bit), GMP, sodium and
MySQL 8 or MariaDB 10.5+. SQLite WordPress is not supported. Many hosts leave
GMP off; [WordPress hosting requirements](https://openreceive.org/guides/wordpress-hosting)
shows how to check and enable it.

Install OpenReceive from the [WordPress.org plugin directory](https://wordpress.org/plugins/openreceive/):
search for it under **Plugins → Add New**, or run
`wp plugin install openreceive --activate`. Then configure **WooCommerce →
Settings → Payments → OpenReceive**. Each GitHub release also attaches the
built `openreceive-wordpress-<version>.zip` for **Plugins → Add New → Upload
Plugin**. The source directory is not an installable plugin archive.

The [WooCommerce quickstart](https://github.com/OpenReceive/openreceive/blob/master/docs/guides/quickstart-woocommerce.md)
covers credentials, guest recovery, scheduled reconciliation and refunds.
The [Docker demo](https://github.com/OpenReceive/openreceive/blob/master/examples/wordpress/README.md) runs a real WordPress
shop and WooCommerce checkout using the shared demo product catalog.

![OpenReceive checkout in the local WooCommerce demo](https://raw.githubusercontent.com/OpenReceive/openreceive/master/docs/assets/wordpress/checkout.png)

## Build from source

Build locally (PHP, Composer, Node and WP-CLI are required):

```sh
npm ci
npm run build:packages
composer install --working-dir=packages/php/wordpress
npm run release:wordpress:build
```

If WP-CLI is a local phar, set `OPENRECEIVE_WP_CLI=/absolute/path/wp-cli.phar`.

The archive includes namespace-isolated PHP dependencies and the complete
standalone checkout assets; it loads no browser CDN dependencies.

## Operate your store

Run `wp openreceive doctor` for configuration and schema checks,
`wp openreceive test-invoice <order-id>` to mint a real invoice for an unpaid
OpenReceive order, and `wp openreceive reconcile` for a gated reconciliation
pass. The optional
`wp openreceive notifications` command runs as a separate process. Action
Scheduler provides the default background safety net. A real cron runner is
needed if the store receives no visits; the web process starts no timer.

`onPaid` commits settlement metadata inside the same database transaction as
the payment attempt. `afterPaid` calls WooCommerce `payment_complete` after
commit. A durable order marker allows checkout requests and scheduled passes
to repair interrupted completion; a database lock serializes completion per
order. WooCommerce handles stock, emails and its payment note. Cancelled or
refunded orders require merchant review and are never reopened automatically.

An order is completed only by a payment whose invoice was made for what the
order costs at that moment. The price each paid invoice was made for is
written on the order (`_openreceive_paid_price`). If the total changed after
the invoice was made (a merchant edited the order, another plugin added a
fee), the payment is recorded, the order stays unpaid, and an order note says
what arrived and what the order costs. Easy Digital Downloads rebuilds an
order a customer resumes ("Complete Purchase") from their cart; when that
order already has an invoice and the cart comes to another total, the plugin
leaves the order as it is and the cart becomes a new order.

Merchant refunds are manual because the wallet is receive-only. Payer swap
refunds remain available through the authorized order-pay link. Deactivation
retains attempts. Uninstall removes them only when explicitly configured.

## Agent skills

For development, run `npx skills add OpenReceive/openreceive` in your project.
The merchant plugin archive does not bundle agent skills. See
[agent setup](https://openreceive.org/agents) for project installation and
Claude Code setup.
