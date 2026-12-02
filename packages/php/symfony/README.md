# openreceive/symfony-bundle

Add Bitcoin Lightning checkout to your Symfony app and receive payments
directly into a wallet you control. OpenReceive handles payment attempts and
settlement reconciliation in your existing database, while your app keeps
its orders, users, prices, and fulfillment.

This bundle connects the `openreceive/openreceive` PHP engine to Symfony's
routing, service container, Doctrine DBAL connection, Doctrine Migrations and
console. Its install command creates the configuration and three application
hooks.

Docs and setup: [openreceive.org/integrations/symfony](https://openreceive.org/integrations/symfony)

OpenReceive supports optional swaps from **USDT, USDC, SOL, and ETH** through
a configured swap provider. The provider converts the payment to **BTC over
Lightning**, which settles into the merchant's connected wallet. Available
assets and networks depend on the provider; swaps are optional.

## Install

Requires PHP 8.2 or later with `ext-gmp`, `sodium`, `mbstring`, and a PDO
driver, plus Symfony 6.4, 7 or 8 with DoctrineBundle.

```sh
composer require openreceive/symfony-bundle -W
bin/console openreceive:install
bin/console doctrine:migrations:migrate
```

Register `OpenReceive\Symfony\OpenReceiveBundle::class => ['all' => true]` in
`config/bundles.php` if Flex did not. `openreceive:install` writes four files:

- `config/packages/openreceive.yaml`: the settings
  (`bin/console config:dump-reference openreceive` lists every option).
- `config/routes/openreceive.yaml`: the routes, under `/openreceive`.
- `src/OpenReceive/Host.php`: `authorize`, `amountFor` and `onPaid`, with
  the two generated placeholders wired in.
- `migrations/Version*.php`: both engine tables, with the engine's own DDL.

Put a receive-only NWC code in `NWC_URI` in `.env.local`
([get one](https://openreceive.org/get_a_nwc_code_to_receive_payments)), and
fill in the three hooks against your own order entity.
`bin/console openreceive:doctor` reports each step as set or unset and never
prints a secret.

## Commands

| Command | What it does |
| --- | --- |
| `openreceive:install` | Scaffold the config, routes, Host and migration |
| `openreceive:doctor` | Credentials (set/unset only), host hooks, route mount, both tables, wallet preflight; exits 1 on a failed check |
| `openreceive:reconcile` | One reconciliation pass over pending payment attempts |
| `openreceive:notifications` | Optional worker: NWC-02 notifications plus a periodic pass |
| `openreceive:skills` | Install the bundled agent skills into this project |

The full walkthrough is the
[Symfony quickstart](https://openreceive.org/guides/quickstart-symfony), and
[`examples/symfony-starter`](https://github.com/OpenReceive/openreceive/tree/master/examples/symfony-starter)
is a one-product shop built on it.

## License

MIT
