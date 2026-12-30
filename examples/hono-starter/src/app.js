import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { openReceiveHono } from "@openreceive/hono";
import { Hono } from "hono";
import { getSignedCookie, setSignedCookie } from "hono/cookie";
import { html } from "hono/html";

// The shop's one product. Prices are decimal strings: OpenReceive converts the
// order's own amount into the Lightning invoice and never reads a price from
// the browser.
const product = { name: "Demo sticker", price: "5.00", currency: "USD" };
const VISITOR_COOKIE = "visitor";

// The plain-HTML checkout, served straight from @openreceive/elements.
const checkoutAssets = path.dirname(
  fileURLToPath(import.meta.resolve("@openreceive/elements/standalone/openreceive-checkout.js")),
);

export function createApp({ pool, nwc, sessionSecret }) {
  const findOrder = async (id) => {
    const { rows } = await pool.query(
      "SELECT id, visitor, product_name, amount, currency, state, swap_payment_hash FROM orders WHERE id = $1",
      [id],
    );
    return rows[0];
  };
  // The order, only if this browser placed it.
  const findOwnOrder = async (c, id) => {
    const order = await findOrder(id);
    const visitor = await getSignedCookie(c, sessionSecret, VISITOR_COOKIE);
    return order && visitor && order.visitor === visitor ? order : undefined;
  };

  const app = new Hono();

  app.use(
    "/openreceive/*",
    openReceiveHono({
      wallet: { nwc },
      storage: {
        db: pool,
        // Runs once, inside the settlement transaction. `$1` placeholders.
        onPaid: async ({ reference, paidAt, query }) => {
          await query(
            "UPDATE orders SET state = 'paid', paid_at = $1 WHERE id = $2 AND state = 'awaiting_payment'",
            [paidAt, reference],
          );
        },
      },
      // The price comes from the order row, never from the request.
      amountFor: async (reference) => {
        const order = await findOrder(reference);
        return order?.state === "awaiting_payment"
          ? { currency: order.currency, value: order.amount, description: order.product_name }
          : null;
      },
      // Only the browser that placed the order may pay for it. `native` is the
      // Hono Context.
      authorize: async ({ native, resource }) =>
        Boolean(resource.reference && (await findOwnOrder(native, resource.reference))),
      // 60 new invoices an hour per client IP, counted in the database. The IP
      // is the socket's; behind a reverse proxy, pass
      // `trustProxyIpHeader: true` instead of `ip`.
      rateLimiting: { ip: ({ native }) => getConnInfo(native).remote.address },
    }),
  );

  app.use(
    "/checkout-assets/*",
    serveStatic({
      root: checkoutAssets,
      rewriteRequestPath: (requestPath) => requestPath.replace(/^\/checkout-assets/, ""),
    }),
  );

  app.get("/", (c) =>
    c.html(
      page(
        product.name,
        html`
      <h1>${product.name}</h1>
      <p>$${product.price} ${product.currency}</p>
      <form method="post" action="/orders"><button type="submit">Buy</button></form>
    `,
      ),
    ),
  );

  // Buy: the order exists before checkout, and its id is the payment reference.
  app.post("/orders", async (c) => {
    let visitor = await getSignedCookie(c, sessionSecret, VISITOR_COOKIE);
    if (!visitor) {
      visitor = randomUUID();
      // Long-lived, so the payer can come back for a pending payment or a swap
      // refund days later.
      await setSignedCookie(c, VISITOR_COOKIE, visitor, sessionSecret, {
        httpOnly: true,
        sameSite: "Lax",
        path: "/",
        maxAge: 60 * 60 * 24 * 365,
      });
    }
    const id = randomUUID();
    await pool.query(
      "INSERT INTO orders (id, visitor, product_name, amount, currency) VALUES ($1, $2, $3, $4, $5)",
      [id, visitor, product.name, product.price, product.currency],
    );
    return c.redirect(`/orders/${id}`, 303);
  });

  // The order's own URL: the payer can reload or bookmark it to come back to a
  // pending payment, a swap refund, or the receipt.
  app.get("/orders/:id", async (c) => {
    const order = await findOwnOrder(c, c.req.param("id"));
    if (!order) return c.html(page("Not found", html`<h1>Order not found</h1>`), 404);
    const paid = order.state === "paid";
    const savedSwapHash = order.swap_payment_hash ?? "";
    return c.html(
      page(
        order.product_name,
        html`
      <h1>${order.product_name}</h1>
      <p id="status"><span id="price">$${order.amount} ${order.currency} · </span>${paid ? "Paid, thank you." : "Awaiting payment"}</p>
      <openreceive-checkout id="checkout" reference="${order.id}" prefix="/openreceive" resumable
        resume-payment-hash="${savedSwapHash}"></openreceive-checkout>
      ${
        paid
          ? ""
          : html`<script type="module">
        const checkout = document.getElementById("checkout");
        let saved = checkout.getAttribute("resume-payment-hash");
        // A new swap's hash goes to the order row, so a refund is reachable from any browser.
        checkout.addEventListener("openreceive-state", ({ detail: { state } }) => {
          // A swap screen shows one amount, the one to send: the order's price
          // leaves the page while the payer's attempt is a swap.
          const price = document.getElementById("price");
          if (price) price.hidden = state.rail === "swap" && !state.settled;
          if (state.rail !== "swap" || !state.payment_hash || state.payment_hash === saved) return;
          saved = state.payment_hash;
          fetch(location.pathname + "/swap-hash", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ payment_hash: saved }),
          });
        });
        // onPaid has marked the order paid by the time the checkout shows it.
        checkout.addEventListener("openreceive-settled", () => {
          document.getElementById("status").textContent = "Paid, thank you.";
        });
      </script>`
      }
    `,
      ),
    );
  });

  app.post("/orders/:id/swap-hash", async (c) => {
    const order = await findOwnOrder(c, c.req.param("id"));
    if (!order) return c.body(null, 404);
    const { payment_hash: paymentHash } = await c.req.json().catch(() => ({}));
    if (typeof paymentHash !== "string" || !/^[0-9a-f]{64}$/.test(paymentHash)) {
      return c.body(null, 400);
    }
    await pool.query("UPDATE orders SET swap_payment_hash = $1 WHERE id = $2", [
      paymentHash,
      order.id,
    ]);
    return c.body(null, 204);
  });

  return app;
}

function page(title, body) {
  return html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title>
    <link rel="stylesheet" href="/checkout-assets/openreceive-checkout.css">
    <script type="module" src="/checkout-assets/openreceive-checkout.js"></script>
  </head>
  <body>
    ${body}
  </body>
</html>`;
}
