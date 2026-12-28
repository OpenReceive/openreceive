# Go examples

Two small shops that take Bitcoin over Lightning, and one of them also USDT,
USDC, SOL and ETH through an optional swap provider that converts to BTC over
Lightning. They use SQLite and need no setup. Without a wallet code they use a
pretend wallet that pays by itself, so you can watch an order become paid.

The [Go quickstart](https://openreceive.org/guides/quickstart-go) explains each
part. Both programs need Go 1.26, or Docker.

They are a module of their own, so that the SQLite driver does not become a
requirement of the library. In a checkout of this repository, one command makes
the workspace file that joins them:

```sh
tools/ci/go.sh version   # from the top of the repository
```

## storefront: a page with the checkout on it

A one-product shop. Its order page shows OpenReceive's checkout component,
which talks to the routes of `openreceivehttp`.

The component is not in this repository as a built file. Download
`standalone-checkout-<version>.tar.gz` from the
[latest release](https://github.com/OpenReceive/openreceive/releases/latest)
and unpack it so that `openreceive-checkout/openreceive-checkout.js` exists in
the folder you start from, or name the folder in `CHECKOUT_DIR`.

```sh
cd packages/go/examples
go run ./storefront        # then open http://localhost:8080
```

## orders: your own routes, no component

The same engine used directly: one route makes an order and answers with its
invoice, another says whether it is paid. It suits an API, a bot or a terminal.

```sh
cd packages/go/examples
go run ./orders
curl -c jar -b jar -X POST localhost:8080/orders
curl -b jar localhost:8080/orders/1
```

## With a real wallet

| Variable | What it is |
| --- | --- |
| `NWC_URI` | A receive-only wallet code ([get one](https://openreceive.org/get_a_nwc_code_to_receive_payments)) |
| `LSC_URI_PRIMARY`, `LSC_URI_BACKUP` | Optional swap providers, for `storefront` ([set one up](https://openreceive.org/set_up_swap_provider)) |
| `ADDR` | Where to listen, `localhost:8080` by default |

The codes are secrets of the server. The programs read them from the environment
and from no file.

## In Docker

```sh
docker run --rm -it -p 127.0.0.1:8080:8080 -e ADDR=0.0.0.0:8080 \
  -v "$PWD":/src -w /src/packages/go/examples golang:1.27-bookworm \
  go run ./orders
```

Run it from the top of the repository, after `tools/ci/go.sh version`. To use a
real wallet, add `--env-file` with a file that holds the codes.
