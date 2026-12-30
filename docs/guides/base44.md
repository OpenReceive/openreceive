# Bitcoin checkout on Base44

Base44 can build your shop as a TanStack Start app, and OpenReceive runs in
that app's own server code. It creates each Lightning invoice, the payment
goes straight to your wallet, and orders and payments are stored in your own
Supabase project. There is no OpenReceive account, no API key and no
background worker.

Optional swaps let customers pay with **USDT, USDC, SOL, and ETH**. A swap
provider you configure converts the payment to **BTC over Lightning**, and it
settles into the same wallet. Available assets and networks depend on the
provider.

What we tested, and what we didn't:

- **Tested.** On 2026-12-27 a shop that Base44's own AI built on the Free plan
  took a real Lightning payment on its public `base44.app` address. The order
  turned to paid by itself, in the same second. The prompt below, in its
  Bitcoin-only form, then built a second shop, from nothing to a real invoice,
  with no corrections. On 2026-12-30 that second shop was updated to
  OpenReceive 0.6.20 and given a swap provider code: its checkout offered USDT,
  USDC, SOL and ETH, and quoted a $10 order at 10.39 USDT on Solana.
- **Not tested.** A swap paid to the end on Base44, a shop built with swaps
  from nothing by the prompt below, custom domains, and Base44's default kind
  of web app, a Vite single-page app with backend functions. This guide is for
  TanStack Start apps. If Base44 does something this guide does not describe,
  [open an issue](https://github.com/OpenReceive/openreceive/issues/new) and
  say what it did.

## Before you start

- A free [Supabase](https://supabase.com) project. OpenReceive needs an SQL
  database, and Base44's built-in one is not SQL.
- A receive-only NWC code from your Lightning wallet
  ([get one](https://openreceive.org/get_a_nwc_code_to_receive_payments)).
  It can create invoices and read payments, but it cannot spend.
- Optional: a swap provider code, for USDT, USDC, SOL and ETH
  ([set one up](https://openreceive.org/set_up_swap_provider)).
- Message credits. Base44's Free plan gives
  [5 a day, up to 25 a month](https://docs.base44.com/Account-and-billing/Credits).
  Our second shop and its checkout, built from nothing in two messages, used
  4.7 of one day's 5.

## Add checkout to your Base44 app

1. **New shop?** First tell Base44 what to build, and ask for a TanStack Start
   app. If it offers to connect **Base44 Payments**, its own card processor,
   click **Reject**: Bitcoin checkout does not need it.
2. In your app, open **Dashboard** → **Secrets** → **Add Secret**. Add:

   | Secret | Value |
   | --- | --- |
   | `NWC_URI` | your wallet code |
   | `LSC_URI_PRIMARY` | optional: your [swap provider code](https://openreceive.org/set_up_swap_provider), for swaps |
   | `SUPABASE_URL` | your project's address, `https://<project-ref>.supabase.co` |
   | `SUPABASE_SERVICE_ROLE_KEY` | the secret key from Supabase's **Project Settings** → **API Keys** |

   Secrets reach your app's server code and never the browser. Do not paste a
   code or a key into the chat.
3. Send Base44 this prompt:

<!-- platform-prompt:begin -->
```text
Add Bitcoin Lightning checkout to this TanStack Start app with OpenReceive. Fetch https://openreceive.org/agent-directions/lovable/full.md, read all of it, and follow it exactly, with these differences. This is Base44, not Lovable: the server code runs on Cloudflare Workers too. Keep orders and payments in my own Supabase project, not in Base44 entities. NWC_URI, LSC_URI_PRIMARY, SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are already saved as this app's secrets, so do not ask me for them. Swaps are on, so build the route back to a refund as the directions say, with a column on the order for the swap's payment hash. You cannot run migrations here: write them as files, then tell me to paste each one into Supabase's SQL Editor, in order. Build the OpenReceive stack inside each request and close it before the request ends. Use the latest @openreceive packages.
```
<!-- platform-prompt:end -->

   Base44 stops and asks before it installs `@openreceive/http` and
   `@openreceive/react`. Click **Approve**.
4. Base44 writes two or three SQL files. In Supabase, open **SQL Editor**,
   paste each file in order, and run it. One creates your orders, one is
   OpenReceive's own, and `openreceive_on_paid` marks an order paid.
5. Click **Publish**. The free `base44.app` address is enough.

Bitcoin only, with no swap provider? Then in the prompt, take out
`LSC_URI_PRIMARY,` and replace the sentence that starts `Swaps are on` with
`I want Bitcoin only, with no swaps.`

## Check it

Open the published address, not the preview: some browsers block the buyer's
cookie inside Base44's preview frame, and the order page then says it cannot
find the order.

Place an order and choose Lightning. You should see an invoice within a few
seconds. Pay a small order from your wallet: the page shows the payment as
received, and the order turns to paid.

With a swap provider code saved, the checkout also offers the swap coins. Each
swap has a minimum amount set by the provider, so on a small order some coins
are greyed out and show their minimum.

If something fails:

- **Every checkout answers 503.** Usually a migration was not run. Run the
  files again, in order; that is safe.
- **"publish timeout", or the first invoice works and later ones do not.** The
  app kept one wallet connection for every request. A Cloudflare Worker cannot
  use a connection that another request opened. Tell Base44: "Build the
  OpenReceive stack inside each request, and close it in a finally block."
- **The checkout's buttons look plain.** With OpenReceive 0.6.16 and older,
  Base44's own button styles win over ours. The buttons still work.
- **The checkout has no styles at all.** Tell Base44 to serve
  `@openreceive/react`'s stylesheet as a static file and link it from the
  checkout page.

## How it runs on Base44

- **Supabase over HTTPS.** A Worker cannot open a Postgres connection to
  Supabase, so OpenReceive uses Supabase's HTTPS API. Details:
  [Supabase over HTTPS](supabase.md#supabase-over-https).
- **The buyer is a cookie.** Only the browser that made an order can pay for
  it, or come back to a swap refund.
- **No worker or cron job.** Each payment request also checks the wallet for
  settled invoices. A payer who closes the tab is settled on the next request
  from anyone, which on a quiet site can be hours later. If fulfillment should
  not wait, see
  [When the payer leaves the page](deploying.md#when-the-payer-leaves-the-page).

## Next

- [TanStack Start recipe](../recipes/tanstack-start.md): the code, explained
- [Supabase](supabase.md) and the [migration](supabase-migration.md)
- [Security](security.md)
