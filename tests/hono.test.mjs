import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { memoryPaymentsDb } from "./helpers/factories.mjs";
import { openReceiveHono, sendHostRouteError } from "../packages/js/hono/src/index.ts";
import { HostError } from "../packages/js/http/src/index.ts";
import { createOpenReceive } from "../packages/js/node/src/index.ts";
import { createTestkitReceiveClient } from "../packages/js/testkit/src/index.ts";

// @openreceive/hono against a real Hono app, driven through app.request():
// the same contract the Express and Fastify adapters are held to in
// adapters.test.mjs (its prefix only, the app's own paths untouched, `native`
// for the host's policy, the limiter's IP source), plus what is Hono's own: a
// body an earlier middleware read, and the per-request form Workers need.

function testHost({ countAttemptsFromIp } = {}) {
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
      ...(countAttemptsFromIp === undefined ? {} : { countAttemptsFromIp }),
    },
  };
}

async function newService(clock = () => 1000) {
  const client = createTestkitReceiveClient({ now: clock });
  const service = await createOpenReceive({ client, clock });
  return { client, service };
}

function post(app, path, body, headers = {}) {
  return app.request(`https://shop.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("the hono middleware serves its prefix and leaves every other path to the app", async () => {
  const { service } = await newService();
  const middleware = openReceiveHono({ service, authorize: () => true, host: testHost() });
  assert.equal(middleware.prefix, "/openreceive");

  const app = new Hono();
  app.use("*", middleware);
  app.get("/shop", (c) => c.text("shop"));
  app.post("/orders", (c) => c.text("order placed"));

  const shop = await app.request("https://shop.example/shop");
  assert.equal(await shop.text(), "shop");
  const order = await post(app, "/orders", { item: 1 });
  assert.equal(await order.text(), "order placed", "a body the app owns stays the app's");

  const created = await post(app, "/openreceive/checkouts", { reference: "order-h1" });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).checkout.reference, "order-h1");

  // Under the prefix an unknown path is OpenReceive's JSON 404 (what
  // `openreceive doctor --url` probes for); outside it, the app's own 404.
  const unknown = await post(app, "/openreceive/nothing", {});
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).code, "NOT_FOUND");
  const foreign = await app.request("https://shop.example/elsewhere");
  assert.equal(foreign.status, 404);
  assert.equal(await foreign.text(), "404 Not Found");
});

test("a custom prefix is the full path, so a basePath app passes it whole", async () => {
  const { service } = await newService();
  const app = new Hono().basePath("/api");
  app.use(
    "*",
    openReceiveHono({ service, authorize: () => true, host: testHost(), prefix: "/api/pay/" }),
  );
  app.get("/health", (c) => c.text("ok"));

  const created = await post(app, "/api/pay/checkouts", { reference: "order-h2" });
  assert.equal(created.status, 201);
  assert.equal(await (await app.request("https://shop.example/api/health")).text(), "ok");
  // The default prefix is not served once another one is configured.
  assert.equal((await post(app, "/api/openreceive/checkouts", { reference: "x" })).status, 404);
});

test("native is the Hono Context, so authorize sees what earlier middleware set", async () => {
  const { service } = await newService();
  const seen = [];
  const app = new Hono();
  app.use("*", async (c, next) => {
    const user = c.req.header("x-test-user");
    if (user !== undefined) c.set("userId", user);
    await next();
  });
  app.use(
    "/openreceive/*",
    openReceiveHono({
      service,
      host: testHost(),
      authorize: ({ native, resource }) => {
        seen.push(native.req.path);
        return native.get("userId") === "buyer-1" && resource.reference === "order-h3";
      },
    }),
  );

  const owner = await post(
    app,
    "/openreceive/checkouts",
    { reference: "order-h3" },
    {
      "x-test-user": "buyer-1",
    },
  );
  assert.equal(owner.status, 201);
  const stranger = await post(
    app,
    "/openreceive/checkouts",
    { reference: "order-h3" },
    {
      "x-test-user": "someone-else",
    },
  );
  assert.equal(stranger.status, 403);
  const anonymous = await post(app, "/openreceive/checkouts", { reference: "order-h3" });
  assert.equal(anonymous.status, 403);
  assert.ok(
    seen.every((path) => path === "/openreceive/checkouts"),
    JSON.stringify(seen),
  );
});

test("a body an earlier middleware read through Hono still reaches the routes", async () => {
  const { service } = await newService();
  const app = new Hono();
  let logged;
  app.use("*", async (c, next) => {
    if (c.req.method === "POST") logged = await c.req.json();
    await next();
  });
  app.use("*", openReceiveHono({ service, authorize: () => true, host: testHost() }));

  const created = await post(app, "/openreceive/checkouts", { reference: "order-h4" });
  assert.equal(created.status, 201, await created.clone().text());
  assert.equal((await created.json()).checkout.reference, "order-h4");
  assert.deepEqual(logged, { reference: "order-h4" });
});

test("a body read off c.req.raw is OpenReceive's 500 naming the cause, never a blank request", async () => {
  const { service } = await newService();
  const app = new Hono();
  app.use("*", async (c, next) => {
    await c.req.raw.text();
    await next();
  });
  app.use("*", openReceiveHono({ service, authorize: () => true, host: testHost() }));

  const response = await post(app, "/openreceive/checkouts", { reference: "order-h5" });
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.equal(body.code, "INTERNAL");
  assert.match(body.message, /c\.req\.raw/);
});

test("all-in-one form: one invoice per order, strangers refused, and a paid invoice settles once", async () => {
  let now = 1_000;
  const clock = () => now;
  const { client, service } = await newService(clock);
  const orders = new Map([
    ["order-h6", { owner: "buyer-6", sats: 2100, state: "awaiting_payment" }],
  ]);
  const paid = [];
  const middleware = openReceiveHono({
    wallet: { service },
    storage: {
      db: memoryPaymentsDb(),
      onPaid: async ({ reference }) => {
        paid.push(reference);
        orders.get(reference).state = "paid";
      },
    },
    amountFor: (reference) => {
      const order = orders.get(reference);
      return order?.state === "awaiting_payment" ? { sats: order.sats } : null;
    },
    authorize: ({ native, resource }) =>
      orders.get(resource.reference)?.owner === native.req.header("x-test-user"),
    clock,
  });
  await middleware.ready;
  const app = new Hono();
  app.use("/openreceive/*", middleware);
  const buyer = { "x-test-user": "buyer-6" };

  const first = await post(app, "/openreceive/checkouts", { reference: "order-h6" }, buyer);
  assert.equal(first.status, 201);
  const checkout = (await first.json()).checkout;
  assert.equal(checkout.amount_msats, 2_100_000);

  // A retry, and three at once, all land on the one live attempt.
  const again = await post(app, "/openreceive/checkouts", { reference: "order-h6" }, buyer);
  assert.equal((await again.json()).checkout.payment_hash, checkout.payment_hash);
  const burst = await Promise.all(
    [1, 2, 3].map(() => post(app, "/openreceive/checkouts", { reference: "order-h6" }, buyer)),
  );
  for (const response of burst) {
    assert.equal(response.status, 201);
    assert.equal((await response.json()).checkout.payment_hash, checkout.payment_hash);
  }

  const stranger = await post(
    app,
    "/openreceive/checkouts",
    { reference: "order-h6" },
    {
      "x-test-user": "someone-else",
    },
  );
  assert.equal(stranger.status, 403);

  client.settleInvoice({ payment_hash: checkout.payment_hash });
  const check = { reference: "order-h6", payment_hash: checkout.payment_hash };
  let status;
  for (let attempt = 0; attempt < 5 && status !== "settled"; attempt += 1) {
    now += 10; // past the reconcile gate's minimum interval
    const response = await post(app, "/openreceive/payments/check", check, buyer);
    assert.equal(response.status, 200);
    status = (await response.json()).status;
  }
  assert.equal(status, "settled");

  // Replaying the check, later and again, never fulfills the order twice.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    now += 10;
    const response = await post(app, "/openreceive/payments/check", check, buyer);
    assert.equal((await response.json()).status, "settled");
  }
  assert.deepEqual(paid, ["order-h6"]);
  await middleware.close();
});

test("per-request form builds a stack only for OpenReceive requests", async () => {
  const { service } = await newService();
  const calls = [];
  const app = new Hono();
  app.use(
    "*",
    openReceiveHono((c) => {
      calls.push(c.req.path);
      return { service, authorize: () => true, host: testHost() };
    }),
  );
  app.get("/shop", (c) => c.text("shop"));

  assert.equal(await (await app.request("https://shop.example/shop")).text(), "shop");
  assert.deepEqual(calls, [], "a page outside the prefix must not build a stack");

  const created = await post(app, "/openreceive/checkouts", { reference: "order-h7" });
  assert.equal(created.status, 201);
  const second = await post(app, "/openreceive/checkouts", { reference: "order-h7b" });
  assert.equal(second.status, 201);
  assert.deepEqual(calls, ["/openreceive/checkouts", "/openreceive/checkouts"]);
});

test("per-request form takes its prefix from the second argument, never from the function", async () => {
  const { service } = await newService();
  const app = new Hono();
  const errors = [];
  app.onError((error, c) => {
    errors.push(error);
    return c.text("app error", 500);
  });
  const middleware = openReceiveHono(() => ({ service, authorize: () => true, host: testHost() }), {
    prefix: "/pay",
  });
  assert.equal(middleware.prefix, "/pay");
  app.use("*", middleware);
  assert.equal((await post(app, "/pay/checkouts", { reference: "order-h8" })).status, 201);

  const wrong = new Hono();
  wrong.onError((error, c) => {
    errors.push(error);
    return c.text("app error", 500);
  });
  wrong.use(
    "*",
    openReceiveHono(() => ({ service, authorize: () => true, host: testHost(), prefix: "/x" })),
  );
  const refused = await post(wrong, "/openreceive/checkouts", { reference: "order-h8" });
  assert.equal(refused.status, 500);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /second argument/);
});

test("hono rateLimiting needs an IP source, and trustProxyIpHeader names the header", async () => {
  const { service } = await newService();
  assert.throws(
    () =>
      openReceiveHono({
        service,
        authorize: () => true,
        host: testHost({ countAttemptsFromIp: () => 0 }),
        rateLimiting: true,
      }),
    /Hono adapter needs a client IP source/,
  );

  const counted = [];
  const app = new Hono();
  app.use(
    "*",
    openReceiveHono({
      service,
      authorize: () => true,
      host: testHost({
        countAttemptsFromIp: (ip) => {
          counted.push(ip);
          return 999;
        },
      }),
      rateLimiting: true,
      trustProxyIpHeader: "cf-connecting-ip",
    }),
  );
  const limited = await post(
    app,
    "/openreceive/checkouts",
    { reference: "order-h9" },
    {
      "cf-connecting-ip": "203.0.113.7",
    },
  );
  assert.equal(limited.status, 429);
  assert.deepEqual(counted.slice(0, 1), ["203.0.113.7"]);
});

test("hono sendHostRouteError maps a host error and leaves any other to the caller", async () => {
  const error = new HostError(422, {
    code: "INVALID_REQUEST",
    message: "bad cart",
    retryable: false,
  });
  const response = sendHostRouteError(error);
  assert.equal(response.status, 422);
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.equal((await response.json()).message, "bad cart");
  assert.equal(sendHostRouteError(new Error("boom")), null);
});
