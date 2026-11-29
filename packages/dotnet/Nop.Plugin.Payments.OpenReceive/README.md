# Bitcoin Lightning (OpenReceive) for nopCommerce

Take Bitcoin Lightning payments in a [nopCommerce](https://www.nopcommerce.com)
store, straight into your own wallet. The customer places the order with
**Bitcoin Lightning (OpenReceive)**, lands on a pay page on your store with a
Lightning invoice, and the order is marked **Paid** as soon as the invoice
settles in your wallet. You connect the wallet with a receive-only Nostr
Wallet Connect (NWC) code, which can make invoices but cannot spend.

OpenReceive supports optional swaps from **USDT, USDC, SOL, and ETH** through
a configured swap provider. The provider converts the payment to **BTC over
Lightning**, which settles into the merchant's connected wallet. Available
assets and networks depend on the provider; swaps are optional.

nopCommerce owns customers, orders, prices and shipping. The plugin bundles
the OpenReceive .NET engine, which keeps payment attempts in two tables of
the store's own database and marks the order paid through nopCommerce's own
order processing, so its emails, events and other plugins run as for any
payment method.

## Requirements

- nopCommerce **5.00** (.NET 10) or **4.90** (.NET 9), on SQL Server,
  MySQL/MariaDB or PostgreSQL (whichever the store already uses; no other
  database is needed).
- A receive-only NWC code from your wallet:
  https://openreceive.org/get_a_nwc_code_to_receive_payments
- Optional: a Lightning Swap Connect code from a swap provider, for swaps.

Each nopCommerce line has its own ZIP on the
[GitHub release](https://github.com/OpenReceive/openreceive/releases/latest):
`openreceive-nopcommerce-<version>.zip` for 5.00 and
`openreceive-nopcommerce-4.90-<version>.zip` for 4.90. nopCommerce refuses the
other line's ZIP at upload.

## Install

1. Upload the ZIP in **Configuration → Local plugins → Upload plugin or
   theme** (or unzip it, and put its `Payments.OpenReceive` folder in the
   store's `Plugins/` folder), then restart the application.
2. In **Configuration → Local plugins**, install **Bitcoin Lightning
   (OpenReceive)** and restart the application. Installing creates the
   engine's two tables in the store's database.
3. In **Configuration → Payment methods**, mark it active and click
   **Configure**.
4. Paste the receive-only NWC code and click **Save**. The plugin checks the
   wallet first: it must answer, be receive-only (a code that can spend is
   refused) and accept the code's secret. Only then is the code saved,
   encrypted with the store's encryption key. It is never shown again; paste
   a new one to replace it. The page then shows a status report (each code
   as set or unset, never its value) and can make a 10-sat test invoice.
5. For swaps, paste the provider's Lightning Swap Connect code the same way.

Until a code is saved, the payment method stays hidden at checkout.

## How it works

- **Checkout.** Placing the order leaves it **Pending** and redirects the
  customer to `/openreceive-pay/{order GUID}`, a page on the store with the
  `<openreceive-checkout>` element. The order's **Complete payment** button
  (nopCommerce's re-post payment) opens the same page, so a customer can come
  back to it, for a swap refund too. Once the order is paid, the page says so.
- **Who may pay.** The order's own customer (signed in, or the guest who
  placed it), or a browser that opened the pay page link: the order GUID in
  that link is the key, as in nopCommerce's own guest order links.
- **Amount.** The order total, as the customer saw it: in the currency they
  checked out in (nopCommerce's total times the order's own rate) when the
  price feed quotes it, otherwise in the store's primary currency. Only an
  order still awaiting payment, and not cancelled, gets an invoice.
- **Settlement.** The checkout's status check, and a scheduled task
  (**System → Schedule tasks → OpenReceive: settle Lightning payments**,
  every five minutes) for customers who leave before paying, ask the wallet
  which invoices settled. A settled payment is written once in the engine's
  table; then the order gets a note with the payment hash and is marked
  paid through nopCommerce, with the payment hash as its capture transaction.
  Those two writes are separate on purpose: nopCommerce saves through its own
  database connection, which the engine's settlement transaction cannot
  include. The engine's row commits first and is the record; marking the
  order paid is idempotent and is retried by the scheduled task and the pay
  page until the order shows paid. An order someone cancelled before its
  payment settled is left as it is, with a note naming the payment.
- **Routes.** The engine's JSON routes are under `/openreceive` (the route
  set every OpenReceive integration ships). They accept only JSON, refuse
  cross-site browser requests, and also require the store's antiforgery
  token, which the pay page hands the checkout. `GET /openreceive/rates` is
  public.
- **Uninstalling** forgets the saved codes and removes the scheduled task.
  The payment tables stay: they are the record of what was paid, a swap may
  still need its refund, and a reinstall continues from them.

One wallet serves every store of the installation. Marking an order paid is
serialized within one application instance; a web farm of several instances
may, rarely, mark the same order paid twice (nopCommerce's own guard is not
atomic across instances).

## Build

From `packages/dotnet`, with Docker (no .NET SDK on the machine is needed):

```sh
bash docker/fetch-nopcommerce.sh            # nopCommerce release-5.00.1 source into external/ (gitignored)
bash docker/fetch-standalone-checkout.sh    # the checkout files into Content/ (gitignored)
bash docker/build-nopcommerce-plugin.sh     # docker/.state/nopcommerce/Payments.OpenReceive
```

The plugin builds against nopCommerce's own projects, as nopCommerce's
bundled plugins do, from a shallow clone of one pinned release tag rather
than a git submodule. `NOPCOMMERCE_ROOT` points at another checkout.
`NOPCOMMERCE_VERSION=4.90` before any of these scripts builds and tests the
nopCommerce 4.90 plugin instead: the 4.90 source (`release-4.90.8`, into
`external/nopCommerce-4.90`), and the plugin and the engine it ships built for
net9.0 (`-p:NopCommerceVersion=4.90`, see `NopCommerce490.targets`).
`fetch-standalone-checkout.sh` copies this repository's build output
(`npm run build:packages`) when it exists, or downloads the release's
`standalone-checkout-<version>.tar.gz`.

## Test

```sh
bash docker/test-nopcommerce.sh             # build + unit suite in the SDK container
bash docker/e2e-nopcommerce.sh              # a real store in Docker, paid with the testkit wallet
```

The unit suite covers the order rules, the pay page grants, the codes (with
nopCommerce's own encryption and a fake receive-only wallet) and the host over
the real engine on SQLite. The end-to-end run starts SQL Server and the
official `nopcommerceteam/nopcommerce:5.00.1` image, installs the store and
the plugin, saves the OpenReceive testkit wallet's code on the Configure page,
places two guest orders and pays both: one on its pay page, one after its
pay page was closed, through the scheduled task. `NOPCOMMERCE_VERSION=4.90`
runs both on nopCommerce 4.90 (`nopcommerceteam/nopcommerce:4.90.8` for the
end-to-end run); `E2E_NAME` and `NOP_PORT` let two runs share a machine.

## Release ZIP

nopCommerce's **Upload plugin or theme** takes a ZIP whose root holds the
plugin folder: `Payments.OpenReceive/plugin.json`, `logo.png`, the assemblies
(`Nop.Plugin.Payments.OpenReceive.dll`, `OpenReceive.dll`,
`OpenReceive.AspNetCore.dll`, `NNostr.Client.dll` and its dependencies),
`Views/` and `Content/`. No nopCommerce assembly goes in it. From the
repository root, `npm run release:nopcommerce:build` builds both release ZIPs
into `dist/` (Docker and `npm run build:packages` first); it checks that
`plugin.json`'s `Version` and the bundled checkout match the release version.
`PLUGIN_ZIP=dist/openreceive-nopcommerce-<version>.zip bash docker/e2e-nopcommerce.sh`
runs the end-to-end test on the ZIP, installed through the admin's upload.

## License

MIT, like the rest of OpenReceive. Source:
https://github.com/OpenReceive/openreceive (`packages/dotnet`).
