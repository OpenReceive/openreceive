import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// AGENTS.md, "A swap screen shows one amount": while a swap is waiting to be
// paid, no example shows the order's own price beside the checkout. Every
// starter's order page takes its price off the page for that time. A starter
// added without it fails here; add its order page to the list.
const ORDER_PAGES = [
  "examples/aspnetcore-starter/Pages/Order.cshtml",
  "examples/express-postgres-starter/server.js",
  "examples/flask-starter/templates/order.html",
  "examples/hono-starter/src/app.js",
  "examples/nestjs-starter/views/order.hbs",
  "examples/next-postgres-starter/app/checkout/[reference]/order-checkout.tsx",
  "examples/nuxt-starter/app/pages/orders/[id].vue",
  "examples/symfony-starter/templates/order.html.twig",
  "examples/vercel-functions-starter/api/checkout.js",
];

test("every starter's order page hides the order's price while a swap waits", () => {
  for (const file of ORDER_PAGES) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(
      source,
      /rail === ["']swap["'] && !state\.settled/,
      `${file} shows the order's price beside a waiting swap`,
    );
  }
});
