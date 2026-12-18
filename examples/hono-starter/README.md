# OpenReceive Hono starter

A one-product shop on Hono that takes Bitcoin payments over Lightning, paid
straight into your own wallet, with the
[`@openreceive/hono`](https://openreceive.org/integrations/hono) middleware.
Orders and payment attempts live in your Postgres database. There is no
OpenReceive account and no worker process: payments settle during normal
requests.

Optional swaps let customers pay with **USDT, USDC, SOL, and ETH** instead.
A swap provider you configure converts the payment to **BTC over Lightning**,
which settles into the same wallet. Available assets and networks depend on
the provider; swaps are optional.

## Run it

Requires Node 22 or newer and a Postgres database.

```sh
npx degit OpenReceive/openreceive/examples/hono-starter my-shop
cd my-shop
cp env.example .env   # then fill in NWC_URI, DATABASE_URL and SESSION_SECRET
npm install
npm run dev           # loads .env and serves on port 3000
```

`NWC_URI` is a receive-only code from your Lightning wallet
([get one](https://openreceive.org/get_a_nwc_code_to_receive_payments)). To
accept swaps, also set `LSC_URI_PRIMARY`
([set up a swap provider](https://openreceive.org/set_up_swap_provider)).
`SESSION_SECRET` signs the visitor cookie (`openssl rand -hex 32`). The server
creates its tables when it starts. Buy the sticker to see a Lightning invoice.

In production, set the variables in the server's environment and start with
`npm start`, which does not read `.env`.

## How it fits together

| File | What it does |
| --- | --- |
| `src/app.js` | The Hono app: `openReceiveHono` with the three hooks (`authorize`, `amountFor`, `onPaid`), the shop's pages, and the checkout's files |
| `src/db.js` | The Postgres pool, and `orders` plus OpenReceive's two tables, created at every start |
| `src/server.js` | Checks the environment and serves the app with `@hono/node-server` |

`POST /orders` places the order before checkout: its id is the payment
reference. `/orders/:id` is the order's own page, with the checkout while it
is unpaid and the receipt once it is paid. With swaps on, it saves the swap's
payment hash on the order row, so a payer can come back for a refund from any
browser.

The full walkthrough is the [Hono quickstart](https://openreceive.org/guides/quickstart-hono).
On Cloudflare Workers, see its Workers section.
