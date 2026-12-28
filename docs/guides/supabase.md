# Bitcoin checkout with Supabase

Supabase gives your app a Postgres database, and OpenReceive keeps its
payment attempts in it, next to your orders. Your own server code creates
each Lightning invoice, and the payment goes straight to your wallet. Your
server reaches Supabase through its transaction pooler, and Supabase Auth can
decide who may pay for an order. There is no OpenReceive account, no API key
and no background worker.

Optional swaps let customers pay with **USDT, USDC, SOL, and ETH**. A swap
provider you configure converts the payment to **BTC over Lightning**, and it
settles into the same wallet. Available assets and networks depend on the
provider.

Use OpenReceive 0.4.19 or newer, 0.4.24 or newer for
[Supabase over HTTPS](#supabase-over-https), and 0.4.27 or newer for
[Supabase Edge Functions](#supabase-edge-functions). This guide adds the
Supabase parts to a framework quickstart, so start from yours:
[Next.js](quickstart-next.md), [Express](quickstart-node.md),
[Fastify](quickstart-fastify.md), [FastAPI](quickstart-fastapi.md) or
[Django](quickstart-django.md).

What we test, and what we don't:

- **Tested.** Coding agents given the Express directions add checkout to an
  Express shop whose data is in a real Supabase project, three runs in a row.
  The shop reaches Supabase through its transaction pooler with Supabase's
  certificate. Each run creates OpenReceive's tables, keeps them closed to the
  Data API, gets a real Lightning invoice for the buyer, refuses a stranger,
  and marks a paid order paid. The storage code for `pg`, Knex, Prisma,
  TypeORM and Python has run through the same pooler, and the HTTPS route
  through the project's API gateway with a secret key. Coding agents given
  the [Bolt](bolt.md) directions serve the payment routes from a Supabase Edge
  Function, with Supabase Auth checking the buyer's token, three runs in a
  row, on a local Supabase stack.
- **Not tested by an agent.** Next.js, Fastify, FastAPI and Django apps on
  Supabase, and Supabase Auth inside a cookie-based `authorize`. Edge
  Functions run in our tests in Supabase's own runtime, but not on
  Supabase's hosted platform; see [what we test](#what-we-test-on-edge-functions).
  If something on Supabase does not work as this guide says,
  [open an issue](https://github.com/OpenReceive/openreceive/issues/new).

## Where your server can run

| Server | With Supabase |
| --- | --- |
| Node: Next.js (on Vercel or elsewhere), Express, Fastify | Yes |
| Python: FastAPI, Django | Yes |
| Cloudflare Workers, including Lovable's and Base44's TanStack Start apps | Yes, [over HTTPS](#supabase-over-https); see [Lovable](lovable.md) or [Base44](base44.md) |
| Supabase Edge Functions (Deno) | From 0.4.27, [over HTTPS](#supabase-edge-functions) |

Supabase signs its database certificate with its own certificate authority.
A Node or Python server can be told to trust it. A Cloudflare Worker cannot:
Workers check a database's certificate against public authorities only, so
the connection fails. A Worker reaches Supabase through its HTTPS API
instead, which [Supabase over HTTPS](#supabase-over-https) covers, and so
does an [Edge Function](#supabase-edge-functions). Steps 1 to 3 below are
for servers with a Postgres connection; step 4 applies to both.

## 1. Get the connection strings

Open your project and click **Connect** at the top of the page.

- **Transaction pooler**, port `6543`: use this for your app. Its user is
  `postgres.<project-ref>`, and it works over IPv4.
- **Session pooler**, port `5432` on the same pooler host: use this for
  migrations, which may need a connection to themselves.

The **Direct connection** (`db.<project-ref>.supabase.co`) works over IPv6
only, unless you buy Supabase's IPv4 add-on. Most hosts reach the poolers
more easily.

OpenReceive locks each order inside a transaction
(`pg_advisory_xact_lock`), which the transaction pooler supports. Its
storage is tested through a transaction pooler with `pg`, Knex, Prisma (with
`@prisma/adapter-pg`) and TypeORM.

On Vercel, the Supabase integration sets `POSTGRES_URL` to the transaction
pooler and `POSTGRES_URL_NON_POOLING` to session mode. Both carry
`sslmode=require`, which fails in Node until you take step 2.

## 2. Trust Supabase's certificate

In the Supabase dashboard, open **Database Settings**. Under **SSL
Configuration**, click **Download Certificate** to get `prod-ca-2021.crt`.
While you are there, turn on **Enforce SSL on incoming connections**.

### Node

`pg` reads `sslmode=require` as "verify the server's certificate", and Node
does not know Supabase's authority. A URL with `sslmode=require` fails with
`self-signed certificate in certificate chain`. The URL's `sslmode` also wins
over the `ssl` option you pass. So remove it from the URL, and give `pg` the
certificate:

```ts
// lib/db.ts
import { Pool } from "pg";

let pool: Pool | undefined;

// Supabase's transaction pooler, verified against Supabase's certificate
// authority. DATABASE_URL is the pooler URL (Vercel's integration names it
// POSTGRES_URL); SUPABASE_CA_CERT is the text of prod-ca-2021.crt.
export function db(): Pool {
  if (pool) return pool;
  const databaseUrl = process.env.DATABASE_URL;
  const ca = process.env.SUPABASE_CA_CERT;
  if (!databaseUrl || !ca) throw new Error("Set DATABASE_URL and SUPABASE_CA_CERT.");
  const url = new URL(databaseUrl);
  url.searchParams.delete("sslmode");
  pool = new Pool({ connectionString: url.toString(), ssl: { ca }, max: 5 });
  return pool;
}
```

Paste the whole certificate file, `-----BEGIN CERTIFICATE-----` line
included, into the `SUPABASE_CA_CERT` environment variable. The certificate
is public; it is not a secret. Pass this pool as `db`, as your quickstart
shows. Do not set `rejectUnauthorized: false`: it encrypts the connection,
but anyone between your server and Supabase could stand in for the
database.

### Python

psycopg reads the certificate from a file. Commit `prod-ca-2021.crt` to
your app, then add this to the pooler URL:

```text
?sslmode=verify-full&sslrootcert=prod-ca-2021.crt
```

A relative path is read from the directory the server starts in. The
transaction pooler cannot keep prepared statements, so turn psycopg's off on
the engine you give OpenReceive:

```python
from sqlalchemy import create_engine

engine = create_engine(
    os.environ["DATABASE_URL"],  # postgresql+psycopg://…:6543/postgres?sslmode=verify-full&sslrootcert=…
    connect_args={"prepare_threshold": None},
)
```

Django already turns prepared statements off for PostgreSQL. If your own
code uses `.iterator()`, add `"DISABLE_SERVER_SIDE_CURSORS": True` to the
database settings.

## 3. Create the tables, then keep them private

Create OpenReceive's two tables the way your app runs migrations: the
scaffold for your ORM, `openreceive scaffold payments --sql` (Python) pasted
into a Supabase migration, or Django's `migrate`. See
[Payment storage](storage.md).

Then lock both tables away from Supabase's Data API. On many projects, a new
table in the `public` schema can be read and changed by anyone with your
project's anon key, which every visitor's browser has. That would expose
`swap_data`, which must stay on your server. Run this once, in the SQL
Editor or a migration:

```sql
alter table openreceive_payments enable row level security;
alter table openreceive_meta enable row level security;
revoke all on table openreceive_payments, openreceive_meta from anon, authenticated;
```

With no policies, row level security refuses every Data API request. Your
server still works: it connects as `postgres`, which bypasses row level
security and owns the tables. If you renamed the tables, use your names.

## 4. Use Supabase Auth in `authorize`

The drop-in checkout calls your payment routes from the page, with the
page's cookies. Supabase keeps a server-side session in cookies when the app
uses `@supabase/ssr`, so `authorize` can read the user from them:

```ts
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";

async function currentUserId(): Promise<string | undefined> {
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    { cookies: { getAll: () => cookieStore.getAll(), setAll: () => {} } },
  );
  // getClaims verifies the session's token; never trust getSession on a server.
  const { data } = await supabase.auth.getClaims();
  return data?.claims.sub;
}

// In openReceiveNextHandlers({ ... }):
authorize: async ({ resource }) => {
  const userId = await currentUserId();
  const order = resource.reference ? await findOrder(resource.reference) : null;
  return Boolean(userId && order && order.user_id === userId);
},
```

`setAll` does nothing here because the payment routes never refresh a
session; your app's own `proxy.ts` or `middleware.ts` does. With Express,
build the client from the request's `cookie` header with `parseCookieHeader`
from `@supabase/ssr`. In Python, read the session from your framework's own
request. More on what `authorize` sees:
[Authorization and the host](authorization.md).

If your app signs users in with plain `@supabase/supabase-js`, the session
lives in the browser's localStorage, and the page's cookies carry no user.
From 0.4.25, give `<Checkout>` a `fetch` that sends the access token on every
checkout request, polling and swaps included:

```tsx
const withSupabaseToken: typeof fetch = async (input, init) => {
  const { data } = await supabase.auth.getSession();
  const headers = new Headers(init?.headers);
  if (data.session) headers.set("Authorization", `Bearer ${data.session.access_token}`);
  return fetch(input, { ...init, headers });
};

<Checkout reference={order.id} fetch={withSupabaseToken} />;
```

Then check the token in `authorize`. `getUser(token)` asks Supabase Auth
whether the token is valid:

```ts
authorize: async ({ request, resource }) => {
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
  if (!token) return false;
  const { data } = await supabase.auth.getUser(token);
  const order = resource.reference ? await findOrder(resource.reference) : null;
  return Boolean(data.user && order && order.user_id === data.user.id);
},
```

Only the React `<Checkout>` takes a `fetch`. `<openreceive-checkout>` and
the Vue, Svelte and Angular checkouts send every request with the page's own
fetch, which carries cookies and no token. With those, keep the session in
cookies with `@supabase/ssr`, as above.

## Supabase over HTTPS

Use this when your server cannot open a Postgres connection to Supabase: on
Cloudflare Workers, which includes Lovable's apps. OpenReceive then talks to
Supabase's HTTPS API (PostgREST) with your project's secret key. This is in
`@openreceive/http`, for JavaScript servers only; a Python server uses the
pooler.

### 1. Write the migration

```sh
npx openreceive scaffold payments --supabase
```

This writes `supabase/migrations/<timestamp>_openreceive.sql` and an
`OPENRECEIVE_PAYMENTS.md` guide. Where you cannot run it, as on Lovable,
copy the same SQL from [Supabase migration](supabase-migration.md). The
migration creates the same two tables,
with row level security on and every grant revoked from `anon` and
`authenticated`. It also creates the functions OpenReceive calls to write
them, and only your server key may call those. Apply it with
`supabase db push`, or paste it into the SQL Editor. Applying it again is
safe.

### 2. Write `openreceive_on_paid`

Fulfillment is a SQL function in your database, not a JS `onPaid`. The
migration creates `public.openreceive_on_paid` as a placeholder that refuses
every settlement. Replace it in a migration of your own:

```sql
create or replace function public.openreceive_on_paid(
  p_reference text, p_payment_hash text, p_paid_at bigint
) returns void language plpgsql as $$
begin
  update public.orders
     set status = 'paid'
   where id = p_reference::uuid   -- or just p_reference, if your ids are text
     and status = 'awaiting_payment';  -- your order's own unpaid status
end
$$;

-- It runs as the server key, which needs access to your own table too.
grant select, insert, update on table public.orders to service_role;
```

Keep the `grant`. Since 2026 Supabase gives a new table to none of its API
roles, `service_role` included, until a migration grants it
([Supabase's notice](https://supabase.com/changelog/45329-breaking-change-tables-not-exposed-to-data-and-graphql-api-automatically)).

It runs inside the transaction that records the payment, for the first
settled attempt for a reference only. If it raises, nothing is recorded: the
attempt stays pending and the next pass tries again. A second payment for the
same order is recorded as `duplicate_settlement` and does not call it again.
Keep it to database writes, as with `onPaid`.

`create or replace` keeps the function private. If you drop and create it
instead, run the `revoke` and `grant` lines from the scaffold's migration
again: whoever can call it can mark an order paid.

### 3. Wire the server

```ts
import { createStack } from "@openreceive/http";

const stack = createStack({
  wallet: { nwc: env.NWC_URI },
  storage: {
    supabase: { url: env.SUPABASE_URL, key: env.SUPABASE_SERVICE_ROLE_KEY },
  },
  amountFor,
  authorize,
});
```

- `url` is the project URL, `https://<project-ref>.supabase.co`.
- `key` is the project's secret key (`sb_secret_…`) or its legacy
  `service_role` key, from **Project Settings > API Keys**. It can read and
  write every table, so keep it on the server: never in a `VITE_` or
  `NEXT_PUBLIC_` variable, browser code or logs. The publishable key and the
  anon key are refused.
- On Cloudflare Workers, build the stack inside the request handler and
  close it when the response is done, as the
  [TanStack Start recipe](../recipes/tanstack-start.md) shows. A Worker cannot
  use a connection that an earlier request opened: a stack kept in a module
  variable answers the first request, and then every invoice times out.

### What the server checks

Before it serves, the server asks the database for its OpenReceive status.
It refuses to serve when the functions are missing or from another version,
when `openreceive_on_paid` is missing or still the placeholder, when row
level security is off, or when `anon` or `authenticated` can reach any
OpenReceive table or function. The payment routes then answer 503, and the
log line names the fix. A check that passes is trusted for a minute.

### How it works

PostgREST runs each HTTPS request as its own transaction, so OpenReceive
cannot hold a lock across several requests. It reads the order's attempts,
makes the same decisions as with a Postgres connection, and sends the write
to a SQL function. The function takes the order's lock, checks that the rows
have not changed since the read, and writes. If they have changed, it
refuses, and OpenReceive reads again. The lock is the same one the Postgres
connection takes, so a Node server on the pooler and a Worker over HTTPS can
share one database.

Each call is a round trip to Supabase. Creating a checkout takes 4 to 8 of
them, one after another, and a request that also settles a payment takes
about 14. Run your Worker near your Supabase region.

There is no repair report over HTTPS (`listRepairCandidates`,
`requeueAttempt`). Use the SQL Editor for the rare attempt in `attention`.

## Supabase Edge Functions

An Edge Function runs on Deno at
`https://<project-ref>.supabase.co/functions/v1/<name>`, while your shop's
pages are on another site. From 0.4.27, a function can serve the payment
routes. It keeps payments over Supabase's HTTPS API, as above, and lets your
shop's origin call it with the `cors` option. A browser sends no cookies to
another site, so the page sends the buyer's Supabase access token instead,
and `authorize` checks it. This is how Bolt apps take payments: see
[Bolt](bolt.md).

The [Supabase Edge Functions recipe](../recipes/supabase-edge-functions.md)
has the code: the migration and `openreceive_on_paid` from steps
[1](#1-write-the-migration) and [2](#2-write-openreceive_on_paid) above, a
trigger that keeps the order's price out of the browser's hands, the
function `openreceive`, its secrets, and the React `<Checkout>` with an
absolute `prefix` and a `fetch` that sends the token.

`cors` lists exact origins: scheme, host and port, with no path or trailing
slash. A listed origin passes the cross-site check, and the function answers
its preflights. Every other origin is refused as before. OpenReceive never
allows credentials across sites, so a cookie-based `authorize` refuses every
cross-site request; check a token. The body must still be JSON. More:
[Cross-site requests](authorization.md#cross-site-requests).

### What we test on Edge Functions

CI runs OpenReceive in Supabase's edge-runtime, the Deno runtime Edge
Functions run on, with the hosted limits on CPU time, memory and wall clock.
It runs two functions: one on Supabase's HTTPS API, one on Postgres through
`SUPABASE_DB_URL`. Each gets the buyer's invoice, refuses a stranger, and
marks a paid order paid without reaching the CPU limit. The HTTPS function
also serves a page on another origin through `cors` with a bearer token,
and refuses an unlisted origin. The Bolt agent trials run the recipe's shape
end to end on a local Supabase stack, with Supabase Auth and a stand-in for
its API gateway. We have not deployed to Supabase's hosted platform or run
its API gateway.

## How it runs on Supabase

- **No worker or cron job required.** Each request to the payment routes also
  checks the wallet for settled invoices, through a lock in your database. A
  payer who closes the tab is settled on the next request from anyone.
  On a quiet site that can be hours later. If fulfillment should not wait,
  see [When the payer leaves the page](deploying.md#when-the-payer-leaves-the-page).
- **One database.** Orders and payment attempts share it, so `onPaid` (or
  `openreceive_on_paid`, over HTTPS) marks the order paid in the same
  transaction that records the payment.
- **A key only over HTTPS.** Through the pooler, OpenReceive talks SQL and
  never uses the Data API or a secret key. Over HTTPS it uses the secret key,
  on the server only.

More detail: [Payment storage](storage.md), [Deploying](deploying.md),
[Security](security.md).
