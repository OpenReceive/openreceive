# Bitcoin checkout on Emergent

Emergent builds apps with a FastAPI server and a React frontend, and
OpenReceive's Python package runs in that server as is. It creates each
Lightning invoice, the payment goes straight to your wallet, and orders and
payments are stored in your own Postgres database. There is no OpenReceive
account and no API key.

What we tested, and what we didn't:

- **Tested.** On 2026-12-27 a shop that Emergent's own agent built on the Free
  plan took a real Lightning payment on its preview address, and the order
  turned to paid by itself.
- **Not tested.** A published app, and swaps on Emergent. If Emergent does
  something this guide does not describe,
  [open an issue](https://github.com/OpenReceive/openreceive/issues/new) and
  say what it did.

## Before you start

- A Postgres database, such as a free [Supabase](https://supabase.com)
  project. Emergent uses MongoDB unless you ask for something else, and
  OpenReceive needs SQL.
- A receive-only NWC code from your Lightning wallet
  ([get one](https://openreceive.org/get_a_nwc_code_to_receive_payments)).
  It can create invoices and read payments, but it cannot spend.
- **For a shop with real customers, a paid Emergent plan.** The free preview
  [sleeps after about 30 minutes without use](https://help.emergent.sh/put-your-app-live),
  and only you can wake it. Until then it shows a still copy of your shop where
  no order can be placed. Publishing needs a paid plan and costs
  [at least 50 credits a month](https://help.emergent.sh/deployment-plan-levels).

## Add checkout to your Emergent app

1. Send Emergent this prompt. For a new shop, first say what to build, and ask
   for Postgres from the start:

<!-- platform-prompt:begin -->
```text
Add Bitcoin Lightning checkout to this app with OpenReceive. Download https://openreceive.org/agent-directions/fastapi/full.md with your terminal, read all of it, not a summary, and follow it exactly. Keep orders and payments in my Postgres database through DATABASE_URL, not in MongoDB. Only paths under /api reach the backend here, so mount the payment routes at /api/openreceive. I want Bitcoin only, with no swaps. Ask me for NWC_URI and DATABASE_URL with your secure input, never in this chat, and never print them. Use the latest openreceive package.
```
<!-- platform-prompt:end -->

2. Emergent asks for `NWC_URI` and `DATABASE_URL` in a private field. For
   Supabase, `DATABASE_URL` is the **Transaction pooler** address from the
   **Connect** button at the top of your project, with your database password in
   it. Do not paste either one into the chat.
3. Emergent creates OpenReceive's two tables, adds the payment routes, and puts
   the checkout on your order page.

## Check it

Open the preview in its own tab, place an order and choose Lightning. You
should see an invoice within a few seconds. Pay a small order from your wallet:
the page shows the payment as received, and the order turns to paid.

If something fails:

- **"Resume Preview", or no order can be placed.** The preview is asleep.
  Click **Resume Preview** while signed in to Emergent, then reload the shop.
- **The first invoice after a wake-up fails.** Try again. In our test the next
  ones worked.
- **`openreceive doctor` gets a 403 from the public address.** Emergent's
  protection blocks the check, not your buyers. Run it against the server's
  local address instead.

## When you publish

A published app has its own copy of your secrets. After the first publish, open
**Manage** → **Secrets** and check that `NWC_URI` and `DATABASE_URL` are there
([Emergent: Keep it safe](https://emergent.sh/docs/keep-it-safe)). Changing one
in the preview does not change the live app.

The preview and the live app then use the same Postgres database, because both
have the same `DATABASE_URL`. To keep test orders out of the live shop, give the
live app a second database and run the migrations there.

## How it runs on Emergent

- **The payment routes are at `/api/openreceive`.** Emergent sends only `/api`
  to the server.
- **No separate worker.** Each payment request also checks the wallet for
  settled invoices. A payer who closes the tab is settled on the next request
  from anyone, which on a quiet site can be hours later. If fulfillment should
  not wait, see
  [When the payer leaves the page](deploying.md#when-the-payer-leaves-the-page).

## Next

- [FastAPI quickstart](quickstart-fastapi.md): the code Emergent writes, explained
- [Supabase](supabase.md): the pooler and its certificate
- [Security](security.md)
