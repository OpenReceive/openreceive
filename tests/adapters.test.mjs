import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { memoryPaymentsDb } from "./helpers/factories.mjs";
import { createOpenReceive } from "../packages/js/node/src/index.ts";
import * as expressAdapter from "../packages/js/express/src/index.ts";
import { openReceiveExpress } from "../packages/js/express/src/index.ts";
import * as httpSurface from "../packages/js/http/src/index.ts";
import * as fastifyAdapter from "../packages/js/fastify/src/index.ts";
import * as honoAdapter from "../packages/js/hono/src/index.ts";
import { openReceiveFastify } from "../packages/js/fastify/src/index.ts";
import * as nextAdapter from "../packages/js/next/src/index.ts";
import { openReceiveNextHandlers } from "../packages/js/next/src/index.ts";
import { createTestkitReceiveClient } from "../packages/js/testkit/src/index.ts";

function testHost({ countAttemptsFromIp } = {}) {
  const committed = [];
  return {
    committed,
    host: {
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: (input) => committed.push(input),
      onPaid: async () => undefined,
      payments: {
        listForReference: async () => [],
        commitAttempt: (input) => committed.push(input),
        listReconcilableAttempts: async () => [],
        recordReconciliation: async () => undefined,
        claimReconcileGate: async () => ({
          token: "test-claim",
          scheduler: { cursor: null, windows: [] },
        }),
        checkpointReconcileGate: async () => true,
        ...(countAttemptsFromIp === undefined ? {} : { countAttemptsFromIp }),
      },
    },
  };
}

async function newService() {
  return createOpenReceive({
    client: createTestkitReceiveClient({ now: () => 1000 }),
    clock: () => 1000,
  });
}

function fakeExpressRequest({ url, body, protocol = "http", ip }) {
  return {
    method: "POST",
    originalUrl: url,
    url,
    protocol,
    ip,
    headers: { host: "shop.example", "content-type": "application/json" },
    body,
  };
}

function fakeExpressResponse() {
  const state = { statusCode: 0, headers: {}, body: undefined };
  return {
    state,
    status(code) {
      state.statusCode = code;
      return this;
    },
    setHeader(key, value) {
      state.headers[key.toLowerCase()] = value;
    },
    send(payload) {
      state.body = payload;
    },
  };
}

// E21: adapters (and the umbrella subpaths over them) re-export the curated
// host-facing @openreceive/http surface — the factories, error classes, and
// the notification worker the guides name — but NOT the SQL-repository /
// reconcile-gate / host-factory internals, which stay importable from
// @openreceive/http itself. tools/validate/check-public-api.mjs pins the full
// per-entry surface; this test guards the runtime split.
test("adapters expose the curated http surface, not internals", () => {
  const surfaces = [
    ["@openreceive/express", expressAdapter],
    ["@openreceive/fastify", fastifyAdapter],
    ["@openreceive/hono", honoAdapter],
    ["@openreceive/next", nextAdapter],
  ];
  const curated = [
    "createHttpHandler",
    "createStack",
    "hostError",
    "isServiceErrorShape",
    "mapHostRouteError",
    "HostError",
    "HttpError",
    "startNotificationWorker",
  ];
  const internals = [
    "createHost",
    "createSqlPayments",
    "maybeReconcilePayments",
    "paymentsSchemaSql",
    "webRequest",
    "reconcileHostPayments",
    "startReconciler",
  ];
  // The internals stay available where they belong: @openreceive/http.
  for (const key of [...curated, ...internals]) {
    assert.ok(key in httpSurface, `@openreceive/http must export ${key}`);
  }
  for (const [name, surface] of surfaces) {
    for (const key of curated) {
      assert.ok(key in surface, `${name} must re-export ${key}`);
    }
    for (const key of internals) {
      assert.ok(!(key in surface), `${name} must not re-export the internal ${key}`);
    }
  }
});

test("express middleware serves its prefix and passes other paths to next()", async () => {
  const service = await newService();
  const { host } = testHost();
  const middleware = openReceiveExpress({ service, authorize: () => true, host });
  assert.equal(middleware.prefix, "/openreceive");

  let nextCalls = 0;
  await middleware(
    fakeExpressRequest({ url: "/shop/cart", body: {} }),
    fakeExpressResponse(),
    () => {
      nextCalls += 1;
    },
  );
  assert.equal(nextCalls, 1);

  const res = fakeExpressResponse();
  await middleware(
    fakeExpressRequest({ url: "/openreceive/checkouts", body: { reference: "order-ex" } }),
    res,
    () => {
      throw new Error("must not fall through");
    },
  );
  assert.equal(res.state.statusCode, 201);
  const body = JSON.parse(res.state.body);
  assert.equal(body.checkout.reference, "order-ex");
});

test("a root-mounted express middleware claims only the OpenReceive routes", async () => {
  const service = await newService();
  const { host } = testHost();
  const middleware = openReceiveExpress({ service, authorize: () => true, host, prefix: "/" });

  // Mounted at the root, the library shares the URL space with the host app:
  // everything that is not one of its own routes belongs to the app.
  for (const url of ["/shop/cart", "/", "/checkouts/nope"]) {
    let nextCalls = 0;
    const res = fakeExpressResponse();
    await middleware(fakeExpressRequest({ url, body: {} }), res, () => {
      nextCalls += 1;
    });
    assert.equal(nextCalls, 1, url);
    assert.equal(res.state.statusCode, 0, url);
  }

  const served = fakeExpressResponse();
  await middleware(
    fakeExpressRequest({ url: "/checkouts", body: { reference: "order-root" } }),
    served,
    () => {
      throw new Error("must not fall through");
    },
  );
  assert.equal(served.state.statusCode, 201);
});

test("express middleware works sub-mounted under app.use('/api', ...)", async () => {
  const service = await newService();
  const { host } = testHost();
  const middleware = openReceiveExpress({ service, authorize: () => true, host });

  // Inside the mount, Express strips the mount path into req.baseUrl and
  // req.url while originalUrl keeps the full path.
  const res = fakeExpressResponse();
  await middleware(
    {
      method: "POST",
      baseUrl: "/api",
      originalUrl: "/api/openreceive/checkouts",
      url: "/openreceive/checkouts",
      protocol: "http",
      headers: { host: "shop.example", "content-type": "application/json" },
      body: { reference: "order-sub" },
    },
    res,
    () => {
      throw new Error("must not fall through");
    },
  );
  assert.equal(res.state.statusCode, 201);
  assert.equal(JSON.parse(res.state.body).checkout.reference, "order-sub");

  // A foreign path inside the mount still belongs to the app.
  let nextCalls = 0;
  await middleware(
    {
      method: "GET",
      baseUrl: "/api",
      originalUrl: "/api/orders",
      url: "/orders",
      protocol: "http",
      headers: { host: "shop.example" },
    },
    fakeExpressResponse(),
    () => {
      nextCalls += 1;
    },
  );
  assert.equal(nextCalls, 1);
});

async function serveExpress(app) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
    ...(typeof body === "string" ? {} : { duplex: "half" }),
  });
}

test("express mounted at its own prefix serves the routes there instead of 404ing them", async () => {
  const service = await newService();
  const { host } = testHost();
  const app = express();
  app.use(express.json());
  // The prefix written twice: the mount path and the default prefix.
  app.use("/openreceive", openReceiveExpress({ service, authorize: () => true, host }));
  const router = express.Router();
  router.use("/pay", openReceiveExpress({ service, authorize: () => true, host, prefix: "/pay" }));
  app.use("/v1", router);
  app.get("/openreceive-status", (_req, res) => res.json({ app: true }));
  const { url, close } = await serveExpress(app);
  try {
    const created = await postJson(
      `${url}/openreceive/checkouts`,
      JSON.stringify({ reference: "order-own-mount" }),
    );
    assert.equal(created.status, 201);
    assert.equal((await created.json()).checkout.reference, "order-own-mount");
    const nested = await postJson(
      `${url}/v1/pay/checkouts`,
      JSON.stringify({ reference: "order-nested-mount" }),
    );
    assert.equal(nested.status, 201);
    // The literal double prefix keeps working for apps that already use it.
    const doubled = await postJson(
      `${url}/openreceive/openreceive/checkouts`,
      JSON.stringify({ reference: "order-double" }),
    );
    assert.equal(doubled.status, 201);
    // A sibling path that only shares the prefix's letters stays the app's.
    const sibling = await fetch(`${url}/openreceive-status`);
    assert.deepEqual(await sibling.json(), { app: true });
  } finally {
    await close();
  }
});

// NestJS adds its JSON parser only at listen, after anything main.ts mounts,
// and an Express app may mount express.json() after OpenReceive or not at
// all. The adapter reads such a body itself, under the handler's cap.
test("express reads the body itself when no parser ran before it", async () => {
  const service = await newService();
  const { host } = testHost();
  const app = express();
  app.use(openReceiveExpress({ service, authorize: () => true, host }));
  app.use(express.json());
  app.post("/orders", (req, res) => res.json({ seen: req.body }));
  const { url, close } = await serveExpress(app);
  try {
    const created = await postJson(
      `${url}/openreceive/checkouts`,
      JSON.stringify({ reference: "order-raw" }),
    );
    assert.equal(created.status, 201);
    assert.equal((await created.json()).checkout.reference, "order-raw");

    // A chunked body declares no content-length.
    const chunked = await postJson(
      `${url}/openreceive/checkouts`,
      new Blob([JSON.stringify({ reference: "order-chunked" })]).stream(),
    );
    assert.equal(chunked.status, 201);
    assert.equal((await chunked.json()).checkout.reference, "order-chunked");

    // The app's own routes still get their parsed body.
    const own = await postJson(`${url}/orders`, JSON.stringify({ item: 1 }));
    assert.deepEqual(await own.json(), { seen: { item: 1 } });
  } finally {
    await close();
  }
});

test("express.raw() before the routes hands over a Buffer, and the body is read as it was sent", async () => {
  const service = await newService();
  const { host } = testHost();
  const app = express();
  // A host with a webhook route elsewhere often mounts the raw parser for
  // every JSON body, so `req.body` is a Buffer here.
  app.use(express.raw({ type: "application/json" }));
  app.use(openReceiveExpress({ service, authorize: () => true, host }));
  const { url, close } = await serveExpress(app);
  try {
    const created = await postJson(
      `${url}/openreceive/checkouts`,
      JSON.stringify({ reference: "order-buffer" }),
    );
    assert.equal(created.status, 201);
    assert.equal((await created.json()).checkout.reference, "order-buffer");
  } finally {
    await close();
  }
});

test("an unparsed express body over the cap answers 413, and other types 415", async () => {
  const service = await newService();
  const { host } = testHost();
  const app = express();
  app.use(openReceiveExpress({ service, authorize: () => true, host }));
  const { url, close } = await serveExpress(app);
  try {
    const memo = "x".repeat(70 * 1024);
    const large = await postJson(
      `${url}/openreceive/checkouts`,
      new Blob([JSON.stringify({ reference: "order-large", memo })]).stream(),
    );
    assert.equal(large.status, 413);
    assert.match((await large.json()).message, /too large/);

    const form = await fetch(`${url}/openreceive/checkouts`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ reference: "order-form" }),
    });
    assert.equal(form.status, 415);

    // The server still answers after both refusals.
    const created = await postJson(
      `${url}/openreceive/checkouts`,
      JSON.stringify({ reference: "order-after" }),
    );
    assert.equal(created.status, 201);
  } finally {
    await close();
  }
});

test("a JSON body something else already read names the missing body parser", async () => {
  const service = await newService();
  const { host } = testHost();
  const app = express();
  // A logger that drains the body without setting req.body.
  app.use((req, _res, next) => {
    req.on("data", () => undefined);
    req.on("end", () => next());
  });
  app.use(openReceiveExpress({ service, authorize: () => true, host }));
  const { url, close } = await serveExpress(app);
  try {
    const res = await postJson(
      `${url}/openreceive/checkouts`,
      JSON.stringify({ reference: "order-drained" }),
    );
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.match(body.message, /no body parser had read/);
    assert.doesNotMatch(body.message, /reference/);
  } finally {
    await close();
  }
});

test("express native.ip drives rate limiting through the whole adapter path", async () => {
  const service = await newService();
  const { host } = testHost({ countAttemptsFromIp: () => 999 });
  const middleware = openReceiveExpress({
    service,
    authorize: () => true,
    host,
    rateLimiting: true,
  });
  const res = fakeExpressResponse();
  await middleware(
    fakeExpressRequest({
      url: "/openreceive/checkouts",
      body: { reference: "order-limited" },
      ip: "203.0.113.9",
    }),
    res,
    () => {
      throw new Error("must not fall through");
    },
  );
  assert.equal(res.state.statusCode, 429);
  assert.ok(Number(res.state.headers["retry-after"]) >= 1);
});

test("express trustProxyIpHeader reads x-forwarded-for for the limiter", async () => {
  const service = await newService();
  const counted = [];
  const { host } = testHost({
    countAttemptsFromIp: (ip) => {
      counted.push(ip);
      return 999;
    },
  });
  const middleware = openReceiveExpress({
    service,
    authorize: () => true,
    host,
    rateLimiting: true,
    trustProxyIpHeader: true,
  });
  const res = fakeExpressResponse();
  await middleware(
    {
      method: "POST",
      originalUrl: "/openreceive/checkouts",
      url: "/openreceive/checkouts",
      protocol: "http",
      ip: "10.0.0.1",
      headers: {
        host: "shop.example",
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.9, 10.0.0.1",
      },
      body: { reference: "order-xff" },
    },
    res,
    () => {
      throw new Error("must not fall through");
    },
  );
  assert.equal(res.state.statusCode, 429);
  assert.deepEqual(counted.slice(0, 1), ["198.51.100.9"]);
});

function fakeFastify({ prefix } = {}) {
  const routes = [];
  return {
    routes,
    ...(prefix === undefined ? {} : { prefix }),
    all(path, handler) {
      routes.push({ path, handler });
    },
  };
}

function fakeFastifyReply() {
  const state = { statusCode: 0, headers: {}, body: undefined, notFound: 0 };
  return {
    state,
    code(statusCode) {
      state.statusCode = statusCode;
      return this;
    },
    header(key, value) {
      state.headers[key.toLowerCase()] = value;
      return this;
    },
    send(payload) {
      state.body = payload;
      return this;
    },
    callNotFound() {
      state.notFound += 1;
    },
  };
}

test("fastify plugin serves its prefix, honors protocol, and never captures the app root", async () => {
  const service = await newService();
  const { host } = testHost();
  const fastify = fakeFastify();
  openReceiveFastify(fastify, { service, authorize: () => true, host });
  assert.equal(fastify.routes.length, 1);
  const route = fastify.routes[0].handler;

  // A non-OpenReceive path goes to the app's own not-found handling.
  const missed = fakeFastifyReply();
  await route(
    {
      method: "GET",
      headers: { host: "shop.example" },
      raw: { url: "/some/other/route" },
    },
    missed,
  );
  assert.equal(missed.state.notFound, 1);
  assert.equal(missed.state.statusCode, 0, "the plugin must not answer foreign paths");

  const served = fakeFastifyReply();
  await route(
    {
      method: "POST",
      headers: { host: "shop.example", "content-type": "application/json" },
      raw: { url: "/openreceive/checkouts" },
      protocol: "https",
      body: { reference: "order-ff" },
    },
    served,
  );
  assert.equal(served.state.statusCode, 201);
  assert.equal(JSON.parse(served.state.body).checkout.reference, "order-ff");
});

test("a malformed Host header is the client's 400, never a 500, in Express and Fastify", async () => {
  const service = await newService();
  const { host } = testHost();
  const malformed = ["bad host", "shop.example/openreceive", "user@shop.example", "[::1"];

  const middleware = openReceiveExpress({ service, authorize: () => true, host });
  const fastify = fakeFastify();
  openReceiveFastify(fastify, { service, authorize: () => true, host });
  const route = fastify.routes[0].handler;
  for (const hostHeader of malformed) {
    const res = fakeExpressResponse();
    await middleware(
      {
        ...fakeExpressRequest({ url: "/openreceive/checkouts", body: { reference: "order-h" } }),
        headers: { host: hostHeader, "content-type": "application/json" },
      },
      res,
      (error) => {
        throw error ?? new Error("must not fall through");
      },
    );
    assert.equal(res.state.statusCode, 400, `express: ${hostHeader}`);
    assert.equal(JSON.parse(res.state.body).code, "INVALID_REQUEST", `express: ${hostHeader}`);

    const reply = fakeFastifyReply();
    await route(
      {
        method: "POST",
        headers: { host: hostHeader, "content-type": "application/json" },
        raw: { url: "/openreceive/checkouts" },
        body: { reference: "order-h" },
      },
      reply,
    );
    assert.equal(reply.state.statusCode, 400, `fastify: ${hostHeader}`);
    assert.equal(JSON.parse(reply.state.body).code, "INVALID_REQUEST", `fastify: ${hostHeader}`);
  }

  // An ordinary host with a port, and an IPv6 literal, still serve.
  for (const hostHeader of ["shop.example:8443", "[::1]:3000"]) {
    const res = fakeExpressResponse();
    await middleware(
      {
        ...fakeExpressRequest({ url: "/openreceive/checkouts", body: { reference: "order-ok" } }),
        headers: { host: hostHeader, "content-type": "application/json" },
      },
      res,
      () => {
        throw new Error("must not fall through");
      },
    );
    assert.equal(res.state.statusCode, 201, hostHeader);
  }
});

test("fastify plugin serves its default prefix inside a prefixed register scope", async () => {
  const service = await newService();
  const { host } = testHost();
  const fastify = fakeFastify({ prefix: "/api" });
  openReceiveFastify(fastify, { service, authorize: () => true, host });
  const route = fastify.routes[0].handler;

  const served = fakeFastifyReply();
  await route(
    {
      method: "POST",
      headers: { host: "shop.example", "content-type": "application/json" },
      raw: { url: "/api/openreceive/checkouts" },
      body: { reference: "order-scoped" },
    },
    served,
  );
  assert.equal(served.state.statusCode, 201);
  assert.equal(JSON.parse(served.state.body).checkout.reference, "order-scoped");

  const missed = fakeFastifyReply();
  await route(
    {
      method: "GET",
      headers: { host: "shop.example" },
      raw: { url: "/api/orders" },
    },
    missed,
  );
  assert.equal(missed.state.notFound, 1);
  assert.equal(missed.state.statusCode, 0);

  // A request outside the register scope means the plugin is registered on the
  // wrong instance — a loud setup error, not a silent 404.
  await assert.rejects(
    route(
      {
        method: "GET",
        headers: { host: "shop.example" },
        raw: { url: "/elsewhere/openreceive/checkouts" },
      },
      fakeFastifyReply(),
    ),
    /registered under prefix "\/api"/,
  );
});

test("fastify register { prefix } serves the routes at the mount root", async () => {
  const service = await newService();
  const { host } = testHost();
  // register(openReceiveFastify, { prefix: "/api" }) scopes the catch-all to
  // /api AND forwards prefix into the plugin options; the routes live directly
  // under the mount.
  const fastify = fakeFastify({ prefix: "/api" });
  openReceiveFastify(fastify, { service, authorize: () => true, host, prefix: "/api" });
  const route = fastify.routes[0].handler;

  const served = fakeFastifyReply();
  await route(
    {
      method: "POST",
      headers: { host: "shop.example", "content-type": "application/json" },
      raw: { url: "/api/checkouts" },
      body: { reference: "order-mount-root" },
    },
    served,
  );
  assert.equal(served.state.statusCode, 201);
  assert.equal(JSON.parse(served.state.body).checkout.reference, "order-mount-root");

  // The scope is the mount, so an unknown path in it is OpenReceive's 404 (the
  // doctor's route probe), not the app's not-found page.
  const probe = fakeFastifyReply();
  await route(
    { method: "GET", headers: { host: "shop.example" }, raw: { url: "/api/__doctor-probe__" } },
    probe,
  );
  assert.equal(probe.state.notFound, 0);
  assert.equal(probe.state.statusCode, 404);
  assert.match(JSON.parse(probe.state.body).message, /^No OpenReceive route matched/);
});

test("fastify prefix that disagrees with the register scope fails registration", async () => {
  const service = await newService();
  const { host } = testHost();
  assert.throws(
    () =>
      openReceiveFastify(fakeFastify({ prefix: "/api" }), {
        service,
        authorize: () => true,
        host,
        prefix: "/pay",
      }),
    /Pass the prefix at register\(\)/,
  );
});

test("fastify trustProxyIpHeader names a custom header for the limiter", async () => {
  const service = await newService();
  const counted = [];
  const { host } = testHost({
    countAttemptsFromIp: (ip) => {
      counted.push(ip);
      return 999;
    },
  });
  const fastify = fakeFastify();
  openReceiveFastify(fastify, {
    service,
    authorize: () => true,
    host,
    rateLimiting: true,
    trustProxyIpHeader: "cf-connecting-ip",
  });
  const reply = fakeFastifyReply();
  await fastify.routes[0].handler(
    {
      method: "POST",
      headers: {
        host: "shop.example",
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.7",
      },
      raw: { url: "/openreceive/checkouts" },
      body: { reference: "order-cf" },
    },
    reply,
  );
  assert.equal(reply.state.statusCode, 429);
  assert.deepEqual(counted.slice(0, 1), ["203.0.113.7"]);
});

test("sendHostRouteError has fastify and next counterparts", async () => {
  const error = new httpSurface.HostError(422, {
    code: "INVALID_REQUEST",
    message: "bad cart",
    retryable: false,
  });

  const reply = fakeFastifyReply();
  assert.equal(fastifyAdapter.sendHostRouteError(reply, error), true);
  assert.equal(reply.state.statusCode, 422);
  assert.equal(JSON.parse(reply.state.body).message, "bad cart");
  assert.equal(fastifyAdapter.sendHostRouteError(fakeFastifyReply(), new Error("boom")), false);

  const response = nextAdapter.sendHostRouteError(error);
  assert.equal(response.status, 422);
  assert.equal((await response.json()).message, "bad cart");
  assert.equal(nextAdapter.sendHostRouteError(new Error("boom")), null);
});

test("next adapter exports OPTIONS, so a cors preflight reaches the handler", async () => {
  const service = await newService();
  const { host } = testHost();
  const handlers = openReceiveNextHandlers({
    service,
    authorize: () => true,
    host,
    cors: { origins: ["https://shop.example"] },
  });
  assert.equal(typeof handlers.OPTIONS, "function");
  const response = await handlers.OPTIONS(
    new Request("https://api.example/openreceive/checkouts", {
      method: "OPTIONS",
      headers: {
        origin: "https://shop.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    }),
  );
  assert.ok(response.status === 204 || response.status === 200, String(response.status));
  assert.equal(response.headers.get("access-control-allow-origin"), "https://shop.example");
  assert.match(response.headers.get("access-control-allow-methods") ?? "", /POST/);
});

test("next adapter refuses rateLimiting without an IP source", async () => {
  const service = await newService();
  const { host } = testHost({ countAttemptsFromIp: () => 0 });
  assert.throws(
    () =>
      openReceiveNextHandlers({
        service,
        authorize: () => true,
        host,
        rateLimiting: true,
      }),
    /needs a client IP source/,
  );
});

test("next adapter trustProxyIpHeader reads x-forwarded-for for the limiter", async () => {
  const service = await newService();
  const counted = [];
  const { host } = testHost({
    countAttemptsFromIp: (ip) => {
      counted.push(ip);
      return 999;
    },
  });
  const { POST } = openReceiveNextHandlers({
    service,
    authorize: () => true,
    host,
    rateLimiting: true,
    trustProxyIpHeader: true,
  });
  const response = await POST(
    new Request("http://shop.example/openreceive/checkouts", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.9, 10.0.0.1",
      },
      body: JSON.stringify({ reference: "order-next" }),
    }),
  );
  assert.equal(response.status, 429);
  assert.deepEqual(counted.slice(0, 1), ["198.51.100.9"]);
});

// --- All-in-one stack form (T1): order hooks + db handle, no prebuilt service/host ---

function stackFixture() {
  const db = memoryPaymentsDb();
  const orders = new Map([["order-stack", { amount: { sats: 21 } }]]);
  const paid = [];
  return {
    db,
    options: {
      wallet: { service: newService() },
      storage: {
        db,
        onPaid: async (settlement) => {
          paid.push(settlement.reference);
        },
      },
      amountFor: (reference) => orders.get(reference)?.amount ?? null,
      authorize: () => true,
    },
  };
}

test("express all-in-one form boots lazily and serves a checkout", async () => {
  const { db, options } = stackFixture();
  const middleware = openReceiveExpress(options);
  assert.equal(middleware.prefix, "/openreceive");
  assert.ok(middleware.ready instanceof Promise);
  const res = fakeExpressResponse();
  await middleware(
    fakeExpressRequest({ url: "/openreceive/checkouts", body: { reference: "order-stack" } }),
    res,
    () => {
      throw new Error("must not fall through");
    },
  );
  assert.equal(res.state.statusCode, 201);
  const row = db.prepare("SELECT reference FROM openreceive_payments").get();
  assert.equal(row.reference, "order-stack");
  await middleware.ready;
  await middleware.close();
});

test("the all-in-one form wires a custom repository instead of a db handle", async () => {
  const committed = [];
  const middleware = openReceiveExpress({
    wallet: { service: newService() },
    storage: {
      payments: {
        listForReference: async () => [],
        commitAttempt: (input) => committed.push(input),
        listReconcilableAttempts: async () => [],
        recordReconciliation: async () => undefined,
        // The library owns write-once settlement even for custom repositories.
        findByPaymentHash: async (paymentHash) => ({ paymentHash, status: "settled" }),
        recordSettlementWithFulfillment: async (settlement, fulfill) => {
          await fulfill({ ...settlement, reference: "order-1", transaction: {} });
          return true;
        },
      },
      onPaid: async () => undefined,
    },
    amountFor: () => ({ sats: 21 }),
    authorize: () => true,
    // This repository has no durable gate, so it opts out explicitly.
    opportunisticReconcile: false,
  });
  const res = fakeExpressResponse();
  await middleware(
    fakeExpressRequest({ url: "/openreceive/checkouts", body: { reference: "order-custom" } }),
    res,
    () => {
      throw new Error("must not fall through");
    },
  );
  assert.equal(res.state.statusCode, 201);
  assert.equal(committed.length, 1);
  assert.equal(committed[0].reference, "order-custom");
  await middleware.close();
});

test("a wallet with neither nwc nor service fails loudly at boot", async () => {
  const { options } = stackFixture();
  // The type forbids this; a JS caller gets the wallet client's own refusal
  // on `ready` (and on every request) rather than a silent boot.
  const middleware = openReceiveExpress({ ...options, wallet: {} });
  await assert.rejects(middleware.ready);
});

test("next all-in-one form serves requests and exposes ready/close", async () => {
  const { options } = stackFixture();
  const handlers = openReceiveNextHandlers(options);
  const response = await handlers.POST(
    new Request("http://shop.example/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "order-stack" }),
    }),
  );
  assert.equal(response.status, 201);
  await handlers.ready;
  await handlers.close();
});

test("all-in-one form starts no background loop; settlement is opportunistic", async () => {
  const { options } = stackFixture();
  // No timer may be left behind: ready resolves, close() only closes the owned
  // service, and the process would exit cleanly (settlement of abandoned
  // checkouts rides on later OpenReceive calls through the durable gate).
  const activeBefore = process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
  const middleware = openReceiveExpress(options);
  await middleware.ready;
  const activeAfter = process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
  assert.equal(activeAfter, activeBefore, "stack must not schedule a background reconciler timer");
  await middleware.close();
});
