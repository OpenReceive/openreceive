import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { openReceiveHono } from "../packages/js/hono/src/index.ts";
import { createOpenReceive } from "../packages/js/node/src/index.ts";
import { createTestkitReceiveClient } from "../packages/js/testkit/src/index.ts";

// The Hono quickstart's Node server, run for real: @hono/node-server on a
// socket, the client IP from getConnInfo for the limiter, and the plain-HTML
// checkout's standalone files served from the package with serveStatic.

function hostCounting(counted) {
  return {
    resolveCheckout: () => ({ amount: { sats: 1 } }),
    onCheckoutCreated: () => undefined,
    onPaid: async () => undefined,
    payments: {
      listForReference: async () => [],
      commitAttempt: () => undefined,
      listReconcilableAttempts: async () => [],
      recordReconciliation: async () => undefined,
      claimReconcileGate: async () => ({
        token: "test-claim",
        scheduler: { cursor: null, windows: [] },
      }),
      checkpointReconcileGate: async () => true,
      countAttemptsFromIp: (ip) => {
        counted.push(ip);
        return 0;
      },
    },
  };
}

async function listen(app) {
  const server = await new Promise((resolve) => {
    const started = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () =>
      resolve(started),
    );
  });
  return { base: `http://127.0.0.1:${server.address().port}`, server };
}

test("hono on a Node server: getConnInfo gives the limiter the socket's IP", async (t) => {
  const client = createTestkitReceiveClient({ now: () => 1000 });
  const service = await createOpenReceive({ client, clock: () => 1000 });
  const counted = [];
  const extracted = [];
  const app = new Hono();
  app.use(
    "/openreceive/*",
    openReceiveHono({
      service,
      authorize: () => true,
      host: hostCounting(counted),
      rateLimiting: {
        ip: ({ native }) => {
          const address = getConnInfo(native).remote.address;
          extracted.push(address);
          return address;
        },
      },
    }),
  );
  const { base, server } = await listen(app);
  t.after(() => server.close());

  const response = await fetch(`${base}/openreceive/checkouts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reference: "order-node-1" }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal((await response.json()).checkout.reference, "order-node-1");
  // The Context reaches the extractor, and getConnInfo reads the socket. A
  // loopback address is never limited (it is a proxy, not a payer), so the
  // limiter counts nothing here; tests/hono.test.mjs covers a counted IP.
  assert.ok(extracted.length > 0, "the extractor must run");
  assert.ok(
    extracted.every((address) => address === "127.0.0.1"),
    JSON.stringify(extracted),
  );
  assert.deepEqual(counted, []);
});

test("hono on a Node server: serveStatic serves the standalone checkout and nothing beside it", async (t) => {
  const checkoutAssets = path.dirname(
    fileURLToPath(import.meta.resolve("@openreceive/elements/standalone/openreceive-checkout.js")),
  );
  const app = new Hono();
  app.use(
    "/checkout-assets/*",
    serveStatic({
      root: checkoutAssets,
      rewriteRequestPath: (requestPath) => requestPath.replace(/^\/checkout-assets/, ""),
    }),
  );
  const { base, server } = await listen(app);
  t.after(() => server.close());

  const script = await fetch(`${base}/checkout-assets/openreceive-checkout.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /javascript/);
  const styles = await fetch(`${base}/checkout-assets/openreceive-checkout.css`);
  assert.equal(styles.status, 200);
  assert.match(styles.headers.get("content-type"), /text\/css/);
  const outside = await fetch(`${base}/checkout-assets/../package.json`);
  assert.equal(outside.status, 404);
});
