# @openreceive/hono

Accept Bitcoin Lightning payments in your Hono app, directly into a wallet you
control. Mount the middleware with your database handle and three hooks for
authorization, order amounts, and fulfillment. OpenReceive manages payment
attempts and reconciliation in your existing database while your app keeps its
orders and customers. It runs on Node, Bun, Deno and Cloudflare Workers.

Docs and setup: [openreceive.org/integrations/hono](https://openreceive.org/integrations/hono)

OpenReceive supports optional swaps from **USDT, USDC, SOL, and ETH** through
a configured swap provider. The provider converts the payment to **BTC over
Lightning**, which settles into the merchant's connected wallet. Available
assets and networks depend on the provider; swaps are optional.

## Install

This package is ESM-only. It needs Hono 4.6 or newer and, on Node, Node 22 or
newer.

```sh
npm install @openreceive/hono
```

Start with the [integration quickstart](https://github.com/openreceive/openreceive/blob/master/docs/guides/quickstart-hono.md)
and the [payment storage guide](https://github.com/openreceive/openreceive/blob/master/docs/guides/storage.md).

## Connect your application

The all-in-one form is the happy path: mount the middleware with the order
hooks and a database handle, and it builds the service and host itself.

The example below assumes your app has a database handle (`db`) and an order
lookup (`orders`). Apply the payment-table migration from the quickstart first.

```ts
import { type Context, Hono } from "hono";
import { openReceiveHono } from "@openreceive/hono";

const app = new Hono();

app.use(
  "/openreceive/*",
  openReceiveHono({
    wallet: { nwc: process.env.NWC_URI! }, // receive-only; your app refuses to start otherwise
    storage: {
      db, // pg Pool/Client, node:sqlite, better-sqlite3, or a custom adapter
      onPaid: async ({ reference, query }) => {
        // Host SQL reaches your driver VERBATIM: `?` on sqlite as shown,
        // `$1` on postgres. Nothing rewrites placeholders.
        await query("UPDATE orders SET state = 'paid' WHERE id = ?", [reference]);
      },
    },
    amountFor: (reference) => orders.find(reference)?.amount ?? null, // null → 404
    // `native` is the Hono Context: read what your auth middleware set.
    authorize: ({ native, resource }) =>
      orders.ownedBy(resource.reference, (native as Context).get("userId")),
  }),
);
```

The routes live under `/openreceive` (the `prefix` option changes it). The
middleware answers only paths under its prefix and calls `next()` for the
rest. Inside `app.route("/api", sub)` or a `basePath("/api")` app, pass the
full path: `prefix: "/api/openreceive"`.

`onPaid` runs inside the settlement transaction, only for the order's first
settled attempt. Do the order update (or insert an outbox row) through the
supplied `query`: a plain ORM call commits on its own connection, so it would
survive a rolled-back settlement — settlement side effects belong on `query`.
Delivery is at-least-once and retried until `onPaid` succeeds, so make it
idempotent, and keep it to database writes: an email or webhook sent from here
survives a rolled-back settlement and goes out again on the retry. Flag the
order and drain it from your own worker after commit.

The library-owned repository commits a payment-attempt row in the host's
existing database before payer instructions are returned, and settlement
piggybacks on the mounted routes by default through the durable
`openreceive_meta` gate (`opportunisticReconcile` disables or tunes it);
`startNotificationWorker` is the optional worker process. OpenReceive never
requires a separate database or Redis.

A Web Request carries no client IP, so `rateLimiting` needs a source: pass
`trustProxyIpHeader: "cf-connecting-ip"` on Cloudflare (or `true` for
`x-forwarded-for` behind your own proxy), or `rateLimiting.ip` with Hono's
`getConnInfo`.

## Cloudflare Workers

A Worker cannot keep a wallet connection or a database pool between requests.
Pass a function of the Context: it runs once per OpenReceive request, and the
stack it builds is closed before the response returns. Open and close the pool
in middleware of your own:

```ts
app.use("/openreceive/*", async (c, next) => {
  const pool = new pg.Pool({ connectionString: c.env.DATABASE_URL, max: 1 });
  c.set("pool", pool);
  try {
    await next();
  } finally {
    await pool.end();
  }
});

app.use(
  "/openreceive/*",
  openReceiveHono((c) => ({
    wallet: { nwc: c.env.NWC_URI },
    storage: { db: c.get("pool"), onPaid },
    amountFor,
    authorize,
    trustProxyIpHeader: "cf-connecting-ip",
  })),
);
```

The prefix goes in the second argument here:
`openReceiveHono((c) => ({ ... }), { prefix: "/api/openreceive" })`.

## Advanced: composed form

Construct the pieces yourself (shared service, custom repository, tests) and
pass them in. `createHost` is the persistence step: it owns the
`openreceive_payments` rows — per-reference commit locking, write-once settlement,
and the reconciliation state machine.

Composing needs `@openreceive/http` and `@openreceive/node` as direct
dependencies of your app — they are transitive dependencies of this adapter, so
under pnpm or any strict-resolution install, importing them without adding them
fails:

```sh
npm install @openreceive/http @openreceive/node
```

```ts
import { openReceiveHono } from "@openreceive/hono";
import { createHost } from "@openreceive/http";
import { createOpenReceive } from "@openreceive/node";

const service = await createOpenReceive(); // reads NWC_URI

const host = createHost({
  db,
  amountFor: (reference) => orders.find(reference)?.amount ?? null, // null → 404
  onPaid: async ({ reference, query }) => {
    await query("UPDATE orders SET state = 'paid' WHERE id = ?", [reference]);
  },
});

app.use("/openreceive/*", openReceiveHono({ service, authorize, host }));
```

This package re-exports only the curated `@openreceive/http` surface: the
handler/stack factories, the error surface, the notification worker, and the
options/context/hook types. Host-integration internals — `createHost`, the SQL
payment repository, the reconcile gate, the rate-limit helpers — live only in
`@openreceive/http`; import them from there when composing your own host
(`npm run check:public-api` pins both surfaces).

## Guides

- [Frontend checkout](https://github.com/openreceive/openreceive/blob/master/docs/guides/frontend-checkout.md)
- [Optional swaps](https://github.com/openreceive/openreceive/blob/master/docs/guides/automated-swaps.md)
- [Host testing](https://github.com/openreceive/openreceive/blob/master/docs/guides/host-testing.md)
- [Serverless hosts](https://github.com/openreceive/openreceive/blob/master/docs/guides/serverless.md)

## Agent skills

Run `npx openreceive skills install` from your application after installing an
OpenReceive server adapter. The offline copy ships in `@openreceive/node`, a
server-adapter dependency. For a frontend-only project, use
`npx skills add OpenReceive/openreceive`.
See [agent setup](https://openreceive.org/agents). The bundled installers write
to `.agents/skills/`; use `--dir .claude/skills` for Claude Code. They replace
only `integrate-openreceive` and `debug-openreceive-payment`, preserving
unrelated skills.
