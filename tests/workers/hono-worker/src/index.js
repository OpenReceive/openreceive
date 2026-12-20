// A Hono app on Cloudflare Workers with @openreceive/hono's per-request form.
// tests/workers/hono.test.mjs runs it under `wrangler dev` against PgBouncer
// and a wallet on a local relay.
//
// Workers ties every socket to the request that opened it, so nothing is kept
// between requests: middleware opens the pool and closes it after the route,
// and the function passed to openReceiveHono builds the OpenReceive stack for
// one request, which the adapter closes before the response returns.
import { openReceiveHono } from "@openreceive/hono";
import { paymentsSchemaSql } from "@openreceive/http";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import pg from "pg";

async function findOrder(pool, id) {
  const { rows } = await pool.query("SELECT * FROM hono_orders WHERE id = $1", [id]);
  return rows[0];
}

const app = new Hono();

app.use("*", async (c, next) => {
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
  openReceiveHono((c) => {
    const pool = c.get("pool");
    return {
      wallet: { nwc: c.env.NWC_URI },
      storage: {
        db: pool,
        onPaid: async ({ reference, paidAt, query }) => {
          await query(
            "UPDATE hono_orders SET state = 'paid', paid_at = $1 WHERE id = $2 AND state = 'awaiting_payment'",
            [paidAt, reference],
          );
        },
      },
      amountFor: async (reference) => {
        const order = await findOrder(pool, reference);
        return order?.state === "awaiting_payment"
          ? { currency: "SAT", value: order.amount, description: "Hono order" }
          : null;
      },
      // `native` is the Hono Context: the visitor cookie comes through Hono's helper.
      authorize: async ({ native, resource }) => {
        const order = resource.reference ? await findOrder(pool, resource.reference) : undefined;
        const visitor = getCookie(native, "visitor");
        return Boolean(order && visitor && order.visitor === visitor);
      },
      // Cloudflare sets cf-connecting-ip on every request; a client cannot.
      rateLimiting: true,
      trustProxyIpHeader: "cf-connecting-ip",
    };
  }),
);

app.post("/setup", async (c) => {
  const pool = c.get("pool");
  // One statement list is one transaction. The lock makes the test files, which
  // run side by side on one database, create the shared tables in turn: two
  // CREATE TABLE IF NOT EXISTS at once can still collide in PostgreSQL.
  await pool.query(`SELECT pg_advisory_xact_lock(20261219);
    ${paymentsSchemaSql("postgres")};
    CREATE TABLE IF NOT EXISTS hono_orders (
      id TEXT PRIMARY KEY, visitor TEXT NOT NULL, amount TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'awaiting_payment', paid_at BIGINT)`);
  return c.body(null, 204);
});

app.post("/orders", async (c) => {
  const id = crypto.randomUUID();
  const visitor = crypto.randomUUID();
  await c
    .get("pool")
    .query("INSERT INTO hono_orders (id, visitor, amount) VALUES ($1, $2, '2100')", [id, visitor]);
  return c.json({ id, visitor });
});

app.get("/orders/:id", async (c) => {
  const row = await findOrder(c.get("pool"), c.req.param("id"));
  return row ? c.json({ state: row.state }) : c.body(null, 404);
});

app.get("/", (c) => c.text("ok\n"));

export default app;
