# OpenReceive Symfony starter

A one-product shop on Symfony that takes Bitcoin payments over Lightning,
paid straight into your own wallet. Orders and payment attempts live in the
shop's own database: SQLite by default, or any database Doctrine DBAL
reaches. There is no OpenReceive account, no JavaScript build and no worker
process: payments settle during normal requests.

Optional swaps let customers pay with **USDT, USDC, SOL, and ETH** instead.
A swap provider you configure converts the payment to **BTC over Lightning**,
which settles into the same wallet. Available assets and networks depend on
the provider; swaps are optional.

## Run it

Requires Docker. Copy this folder into a project of your own:

```sh
npx degit OpenReceive/openreceive/examples/symfony-starter my-shop
cd my-shop
cp env.example .env.local   # then fill in NWC_URI and APP_SECRET
docker compose up --build
```

`NWC_URI` is a receive-only code from your Lightning wallet
([get one](https://openreceive.org/get_a_nwc_code_to_receive_payments)). To
accept swaps, also set `LSC_URI_PRIMARY`
([set up a swap provider](https://openreceive.org/set_up_swap_provider)).
Without `NWC_URI` the first page load says where to get one.

Open http://localhost:8000 and buy the sticker to see a Lightning invoice.
To check the setup, run doctor in the container:

```sh
docker compose exec web bin/console openreceive:doctor
```

Without Docker, use PHP 8.2 or newer with the `gmp` and `sodium` extensions:
`composer install`, `bin/console doctrine:migrations:migrate`, unpack the
release's `standalone-checkout-<version>.tar.gz` into
`public/openreceive-checkout/`, then `php -S 127.0.0.1:8000 -t public`. The
files sit in one top folder inside the tarball, so unpack with
`tar -xz --strip-components=1 -C public/openreceive-checkout`.

## How it fits together

| File | What it does |
| --- | --- |
| `src/Controller/ShopController.php` | The pages, and order creation. The order's id is the payment reference |
| `src/OpenReceive/Host.php` | The three hooks: `authorize`, `amountFor` and `onPaid` |
| `migrations/` | The shop's `orders` table and OpenReceive's two tables, with the library's own DDL |
| `config/packages/openreceive.yaml`, `config/routes/openreceive.yaml` | The bundle's settings and its routes under `/openreceive` |
| `templates/` | The shop's pages. `order.html.twig` renders the checkout |

`authorize` lets only the browser whose visitor cookie placed the order pay
for it, and `onPaid` marks the order paid inside the settlement
transaction, with one guarded `UPDATE`. The payment routes need no CSRF
token: the engine refuses cross-site requests and accepts only JSON.

The checkout is the `<openreceive-checkout>` element, from the standalone
build attached to every GitHub release. The Dockerfile unpacks the release
that matches the installed bundle into `public/openreceive-checkout/`.

The full walkthrough is the [Symfony quickstart](https://openreceive.org/guides/quickstart-symfony).
