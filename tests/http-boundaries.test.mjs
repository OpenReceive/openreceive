import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { OpenReceiveError } from "../packages/js/core/src/index.ts";
import { createOpenReceive } from "../packages/js/node/src/index.ts";
import {
  createHttpHandler,
  createHost,
  HttpError,
  hostError,
  mapHostRouteError,
} from "../packages/js/http/src/index.ts";
import { paymentInsert } from "../packages/js/http/src/payment-repository.ts";
import { FixedFloatApiError } from "../packages/js/node/src/swap/fixedfloat-transport.ts";
import { FIXEDFLOAT_SWAP_PROVIDER_LIMITS } from "../packages/js/node/src/swap/weight-budget.ts";
import { memoryPaymentsDb } from "./helpers/factories.mjs";
import {
  createTestkitReceiveClient,
  createTestkitSwapProvider,
} from "../packages/js/testkit/src/index.ts";

function testHost({
  resolveCheckout,
  onCheckoutCreated,
  onPaid = async () => undefined,
  seededAttempts = [],
}) {
  // Minimal in-memory repository: committed attempts stay pending, so the
  // handler's default opportunistic reconcile (and payments/check) sees them.
  const attempts = [...seededAttempts];
  const record = async (input) => {
    const result = await onCheckoutCreated(input);
    attempts.push(input);
    return result;
  };
  return {
    resolveCheckout,
    onCheckoutCreated: record,
    onPaid,
    payments: {
      listForReference: async (reference) =>
        attempts
          .filter((input) => input.reference === reference)
          .map((input) => ({
            reference: input.reference,
            paymentHash: input.paymentHash.toLowerCase(),
            status: "pending",
            statusReason: null,
            paidAt: null,
            expiresAt: input.checkout.expiresAt,
            createdAt: input.checkout.createdAt,
            checkout: input.checkout,
            ...(input.swapData === undefined ? {} : { swapData: input.swapData }),
          })),
      commitAttempt: record,
      listReconcilableAttempts: async () =>
        attempts.map((input) => ({
          paymentHash: input.paymentHash.toLowerCase(),
          createdAt: input.checkout.createdAt,
          expiresAt: input.checkout.expiresAt,
        })),
      recordReconciliation: async () => undefined,
      // The library owns write-once settlement even for custom repositories:
      // this claim is what decides whether repository-mode onPaid runs.
      findByPaymentHash: async (paymentHash) => ({ paymentHash, status: "settled" }),
      recordSettlementWithFulfillment: async (settlement, fulfill) => {
        await fulfill({ ...settlement, reference: "order-1", transaction: {} });
        return true;
      },
      claimReconcileGate: async () => ({
        token: "test-claim",
        scheduler: { cursor: null, windows: [] },
      }),
      checkpointReconcileGate: async () => true,
    },
  };
}

// @openreceive/http may own the payment-attempt rows, but only through a
// host-supplied database handle: no separate database URL, Redis, or migration
// runner, and no bundled driver — the pg / SQLite adapters are duck-typed.
test("@openreceive/http never opens its own database connection or reads storage env", () => {
  const sourceDir = "packages/js/http/src";
  for (const filename of readdirSync(sourceDir).filter((name) => name.endsWith(".ts"))) {
    const source = readFileSync(`${sourceDir}/${filename}`, "utf8");
    assert.doesNotMatch(
      source,
      /from\s+["'](?:pg|better-sqlite3|node:sqlite|sqlite3|ioredis|redis|knex)["']/,
      `${filename} must not import a database driver at module scope`,
    );
    assert.doesNotMatch(
      source,
      /require\(\s*["'](?:pg|better-sqlite3|node:sqlite|sqlite3|ioredis|redis|knex)["']\s*\)/,
      `${filename} must not require a database driver`,
    );
    assert.doesNotMatch(
      source,
      /import\(\s*["'](?:pg|better-sqlite3|node:sqlite)["']\s*\)/,
      `${filename} must not dynamically import a database driver`,
    );
    assert.doesNotMatch(
      source,
      /DATABASE_URL|REDIS_URL|POSTGRES_URL/,
      `${filename} must not read a storage connection URL`,
    );
    assert.doesNotMatch(
      source,
      /process\.env/,
      `${filename} must not read environment configuration`,
    );
  }
});

test("@openreceive/http declares no database, Redis, or migration-runner dependency", () => {
  const manifest = JSON.parse(readFileSync("packages/js/http/package.json", "utf8"));
  const banned = /^(pg|pg-.*|better-sqlite3|sqlite3|redis|ioredis|knex|typeorm|prisma|.*-migrate)$/;
  for (const section of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const name of Object.keys(manifest[section] ?? {})) {
      assert.doesNotMatch(name, banned, `${section} must not include ${name}`);
    }
  }
});

// A dependency bump once rewrote these peer ranges to the examples' own
// versions (next ^16.4.6, express ^5.3.0), and `npm install` then refused
// every shop on Next 15 or 16.4.0 and every Express 4 shop (ERESOLVE). A
// peer range says which frameworks the adapter supports, not which version
// this repository happens to build with.
test("framework adapters accept every framework major they document", () => {
  const peers = (name) =>
    JSON.parse(readFileSync(`packages/js/${name}/package.json`, "utf8")).peerDependencies;
  assert.deepEqual(peers("next"), { next: "^15.0.0 || ^16.0.0" });
  assert.deepEqual(peers("express"), { express: "^4.18.0 || ^5.0.0" });
  assert.deepEqual(peers("fastify"), { fastify: "^4.0.0 || ^5.0.0" });
});

// B10: handler.ts hand-mirrors each route's `additionalProperties: false` field
// list from the OpenAPI request schemas. Nothing but review catches a drift
// between the two, so pin them against each other here: a field added to the
// contract but not to the handler would be rejected as "unexpected"; a field
// added to the handler but not to the contract would be silently accepted.
const SPEC_ROUTE_KINDS = {
  prepareCheckout: "checkout.prepare",
  createCheckout: "checkout.create",
  checkPayment: "payment.check",
  quoteSwap: "swap.quote",
  createSwap: "swap.create",
  getSwap: "swap.read",
  refundSwap: "swap.refund",
};

/** The module-private ROUTE_BODY_FIELDS table, read from http-request.ts source. */
function handlerRouteBodyFields() {
  const source = readFileSync("packages/js/http/src/http-request.ts", "utf8");
  const table =
    /const ROUTE_BODY_FIELDS: Record<string, readonly string\[\]> = \{([\s\S]*?)\n\};/.exec(source);
  assert.ok(table !== null, "http-request.ts must declare ROUTE_BODY_FIELDS");
  const fields = {};
  for (const [, kind, list] of table[1].matchAll(/"([\w.]+)":\s*\[([^\]]*)\]/g)) {
    fields[kind] = [...list.matchAll(/"([^"]+)"/g)].map(([, name]) => name);
  }
  return fields;
}

test("the handler's per-route field whitelist matches the OpenAPI request schemas", () => {
  const spec = parseYaml(readFileSync("spec/openapi/openreceive-http.v1.yaml", "utf8"));
  const fields = handlerRouteBodyFields();
  const seen = [];
  for (const operation of Object.values(spec.paths)) {
    const post = operation.post;
    if (post === undefined) continue;
    const routeKind = SPEC_ROUTE_KINDS[post.operationId];
    assert.ok(
      routeKind !== undefined,
      `${post.operationId}: add it to SPEC_ROUTE_KINDS and to http-request.ts's ROUTE_BODY_FIELDS`,
    );
    seen.push(routeKind);
    let schema = post.requestBody.content["application/json"].schema;
    if (schema.$ref !== undefined) {
      schema = spec.components.schemas[schema.$ref.replace("#/components/schemas/", "")];
    }
    assert.equal(
      schema.additionalProperties,
      false,
      `${post.operationId}: the request schema must close its field list`,
    );
    assert.deepEqual(
      [...(fields[routeKind] ?? [])].sort(),
      Object.keys(schema.properties).sort(),
      `${post.operationId}: http-request.ts ROUTE_BODY_FIELDS["${routeKind}"] drifted from the contract`,
    );
  }
  assert.deepEqual(
    Object.keys(fields).sort(),
    seen.sort(),
    "ROUTE_BODY_FIELDS must name exactly the spec's POST routes",
  );
});

let specValidators;
/** Fails unless `body` is what the OpenAPI file says this operation answers with this status. */
async function assertMatchesSpec(operationId, status, body) {
  if (specValidators === undefined) {
    const Ajv2020 = (await import("ajv/dist/2020.js")).default;
    const spec = parseYaml(readFileSync("spec/openapi/openreceive-http.v1.yaml", "utf8"));
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    ajv.addSchema({ $id: "openreceive-http", components: spec.components });
    const operations = Object.values(spec.paths).flatMap((path) => Object.values(path));
    specValidators = (id, code) => {
      const operation = operations.find((entry) => entry.operationId === id);
      let response = operation?.responses?.[code];
      if (response?.$ref !== undefined) {
        response = spec.components.responses[response.$ref.replace("#/components/responses/", "")];
      }
      const schema = response?.content?.["application/json"]?.schema;
      assert.ok(schema?.$ref, `the spec has no JSON schema for ${id} ${code}`);
      return ajv.getSchema(`openreceive-http${schema.$ref}`);
    };
  }
  const validate = specValidators(operationId, String(status));
  assert.ok(
    validate(body),
    `${operationId} ${status} is not what the spec says: ${JSON.stringify(validate.errors)} in ${JSON.stringify(body)}`,
  );
}

test("prepare, create and check answer exactly what the OpenAPI file describes", async () => {
  const wallet = createTestkitReceiveClient({ now: () => 1000 });
  const service = await createOpenReceive({ client: wallet, clock: () => 1000 });
  const host = createHost({
    db: memoryPaymentsDb(),
    clock: () => 1000,
    amountFor: () => ({ sats: 1234 }),
    onPaid: () => {},
  });
  const handler = createHttpHandler({ service, host, authorize: () => true, clock: () => 1000 });
  const post = async (path, body) => {
    const response = await handler(
      new Request(`http://test/openreceive/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json() };
  };

  const prepared = await post("checkouts/prepare", { reference: "order-spec" });
  await assertMatchesSpec("prepareCheckout", prepared.status, prepared.body);
  const created = await post("checkouts", { reference: "order-spec" });
  await assertMatchesSpec("createCheckout", created.status, created.body);
  const paymentHash = created.body.checkout.payment_hash;

  // Unpaid, answered from the pass that won the gate: the pass also knows how
  // far back it looked, which the published body has no field for.
  const pending = await post("payments/check", {
    reference: "order-spec",
    payment_hash: paymentHash,
  });
  assert.equal(pending.body.status, "pending");
  assert.equal(pending.body.coverage_started_at, undefined);
  await assertMatchesSpec("checkPayment", pending.status, pending.body);

  wallet.settleInvoice({ payment_hash: paymentHash }, { settled_at: 1010 });
  const settled = await post("payments/check", {
    reference: "order-spec",
    payment_hash: paymentHash,
  });
  await assertMatchesSpec("checkPayment", settled.status, settled.body);

  const missing = await post("payments/check", { reference: "order-spec" });
  await assertMatchesSpec("checkPayment", missing.status, missing.body);
});

test("HTTP commits payment hash before returning payer instructions", async () => {
  const wallet = createTestkitReceiveClient({ now: () => 1000 });
  const paid = [];
  const service = await createOpenReceive({
    client: wallet,
    clock: () => 1000,
  });
  const committed = [];
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({
        amount: { sats: 1234 },
        ...(committed[0] === undefined
          ? {}
          : {
              paymentHash: committed[0].paymentHash,
              checkout: committed[0].checkout,
            }),
      }),
      onCheckoutCreated: (payment) => committed.push(payment),
      onPaid: (payment) => paid.push(payment),
    }),
  });
  const created = await handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "order-http" }),
    }),
  );
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.equal(committed[0].paymentHash, body.checkout.payment_hash);
  assert.equal(body.order_access_token, undefined);

  wallet.settleInvoice({ payment_hash: body.checkout.payment_hash }, { settled_at: 1010 });
  const checked = await handler(
    new Request("http://test/openreceive/payments/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: "order-http",
        payment_hash: body.checkout.payment_hash,
      }),
    }),
  );
  assert.equal(checked.status, 200);
  const checkedBody = await checked.json();
  assert.equal(checkedBody.status, "settled");
  assert.deepEqual(checkedBody.payment_methods, []);
  assert.equal(paid.length, 1);
  assert.equal(paid[0].paymentHash, body.checkout.payment_hash);
  // The payer-polled response must never leak wallet secrets from the
  // settlement details (preimage, raw invoice, wallet metadata) — while still
  // carrying the public amount fields the whitelist exists to expose. The
  // details must be PRESENT for these leak checks to mean anything: a refactor
  // that drops `details` would otherwise turn this block green-and-empty.
  assert.ok(
    checkedBody.details !== undefined,
    "the settled payments/check body must carry details for the leak checks to run",
  );
  const transaction = checkedBody.details.transaction ?? {};
  assert.equal(transaction.preimage, undefined);
  assert.equal(transaction.invoice, undefined);
  assert.equal(transaction.metadata, undefined);
  assert.equal(transaction.amount_msats, 1_234_000);
});

test("HTTP prepare locks amount without minting or committing an attempt", async () => {
  const wallet = createTestkitReceiveClient({ now: () => 1000 });
  const service = await createOpenReceive({
    client: wallet,
    clock: () => 1000,
  });
  const committed = [];
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1234 } }),
      onCheckoutCreated: (payment) => committed.push(payment),
    }),
  });
  const prepared = await handler(
    new Request("http://test/openreceive/checkouts/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "order-prepare" }),
    }),
  );
  assert.equal(prepared.status, 200);
  const body = await prepared.json();
  assert.equal(body.reference, "order-prepare");
  assert.equal(body.amount_msats, 1_234_000);
  assert.ok(Array.isArray(body.payment_methods));
  assert.equal(body.bolt11, undefined);
  assert.equal(body.payment_hash, undefined);
  assert.equal(committed.length, 0);
});

test("HTTP withholds invoice when host persistence fails", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {
        throw new Error("database unavailable");
      },
    }),
  });
  const response = await handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "order-fail" }),
    }),
  );
  // A raw host hook refusal withholds instructions with the required conflict.
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.checkout, undefined);
  assert.equal(body.code, "CONFLICT");
  assert.equal(body.retryable, undefined);
});

test("HTTP retry reuses the live checkout recorded on the host order", async () => {
  const wallet = createTestkitReceiveClient({ now: () => 1000 });
  const service = await createOpenReceive({
    client: wallet,
    clock: () => 1000,
  });
  let committed;
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({
        amount: { sats: 10 },
        ...(committed === undefined
          ? {}
          : {
              paymentHash: committed.paymentHash,
              checkout: committed.checkout,
            }),
      }),
      onCheckoutCreated: (payment) => {
        committed = payment;
      },
    }),
  });
  const request = () =>
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "retry-order" }),
    });
  const first = await handler(request());
  const second = await handler(request());
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(
    (await first.json()).checkout.payment_hash,
    (await second.json()).checkout.payment_hash,
  );
  assert.equal(
    (
      await wallet.listTransactions({
        type: "incoming",
        unpaid: true,
        limit: 20,
      })
    ).transactions.length,
    1,
  );
});

test("host checkout snapshot makes retry independent of wallet reads", async () => {
  const wallet = createTestkitReceiveClient();
  const service = await createOpenReceive({ client: wallet });
  const rows = [];
  const host = createHost({
    clock: () => 1000,
    amountFor: () => ({ sats: 10 }),
    payments: {
      listForReference: async () => rows,
      commitAttempt: (input) => {
        rows.push({
          ...paymentInsert(input),
          status: "pending",
          statusReason: null,
          paidAt: null,
        });
      },
      listReconcilableAttempts: async () => [],
      recordReconciliation: async () => undefined,
      findByPaymentHash: async (paymentHash) => ({ paymentHash, status: "settled" }),
      recordSettlementWithFulfillment: async (settlement, fulfill) => {
        await fulfill({ ...settlement, reference: "order-1", transaction: {} });
        return true;
      },
    },
    onPaid: async () => undefined,
  });
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host,
    // This custom repository has no durable gate; the option documents the
    // explicit opt-out a gate-less repository must make.
    opportunisticReconcile: false,
  });
  const request = () =>
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "snapshot-order" }),
    });
  const first = await handler(request());
  wallet.listTransactions = async () => {
    throw new Error("wallet unavailable");
  };
  const second = await handler(request());
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.deepEqual(await second.json(), await first.json());
});

test("concurrent host-row loser receives no payer instructions", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  let committed;
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 2 } }),
      onCheckoutCreated: ({ paymentHash }) => {
        // Real repositories refuse the loser with a meaningful conflict; the
        // handler must pass that through untouched.
        if (committed !== undefined && committed !== paymentHash)
          throw hostError(
            "An unpaid checkout for this payment method is already in progress for this reference.",
            409,
            "CONFLICT",
          );
        committed = paymentHash;
      },
    }),
  });
  const responses = await Promise.all(
    [1, 2].map(() =>
      handler(
        new Request("http://test/openreceive/checkouts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reference: "concurrent-order" }),
        }),
      ),
    ),
  );
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  const loser = await responses.find((response) => response.status === 409).json();
  assert.equal(loser.checkout, undefined);
  assert.match(loser.message, /already in progress for this reference/);
});

test("HTTP mint and payment check both echo the swap catalog, on one provider walk", async () => {
  const wallet = createTestkitReceiveClient({ now: () => 1000 });
  const provider = createTestkitSwapProvider({ now: () => 1000 });
  const service = await createOpenReceive({
    client: wallet,
    swap: { provider },
    clock: () => 1000,
  });
  let committed;
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({
        amount: { sats: 20_000 },
        ...(committed === undefined
          ? {}
          : {
              paymentHash: committed.paymentHash,
              checkout: committed.checkout,
            }),
      }),
      onCheckoutCreated: (payment) => {
        committed = payment;
      },
    }),
  });
  const created = await handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "order-methods" }),
    }),
  );
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  // R1: the mint echoes the catalog too, so a client with no prepared snapshot
  // to merge against — a native app, a server-to-server caller, an SDK in
  // another language — still has its pay-in options after minting Lightning.
  assert.ok(Array.isArray(createdBody.payment_methods));
  assert.ok(createdBody.payment_methods.length > 0);
  assert.ok(
    createdBody.payment_methods.some(
      (method) => method.pay_in_asset === "USDT_TRON" && method.provider === "fixedfloat",
    ),
  );
  assert.equal(provider.catalogCalls, 1, "the mint warms the catalog with one walk");

  const checked = await handler(
    new Request("http://test/openreceive/payments/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: "order-methods",
        payment_hash: createdBody.checkout.payment_hash,
      }),
    }),
  );
  assert.equal(checked.status, 200);
  const checkedBody = await checked.json();
  assert.equal(checkedBody.status, "pending");
  assert.ok(Array.isArray(checkedBody.payment_methods));
  assert.ok(checkedBody.payment_methods.length > 0);
  assert.ok(
    checkedBody.payment_methods.some(
      (method) => method.pay_in_asset === "USDT_TRON" && method.provider === "fixedfloat",
    ),
  );
  // Still ONE walk across mint + check: the echo rides the same warm cache, so
  // putting the catalog on the create response costs no extra provider call.
  assert.equal(provider.catalogCalls, 1);

  // Polls inside the warm window serve the cached catalog: a ~3s status poll
  // must not re-walk the provider catalog every time.
  const polled = await handler(
    new Request("http://test/openreceive/payments/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: "order-methods",
        payment_hash: createdBody.checkout.payment_hash,
      }),
    }),
  );
  assert.equal(polled.status, 200);
  const polledBody = await polled.json();
  assert.ok(polledBody.payment_methods.length > 0, "cached payment_methods stay present");
  assert.equal(provider.catalogCalls, 1, "a repeat poll must not re-walk the catalog");
});

test("HTTP swap retry reuses host-committed hash/data without exposing provider state", async () => {
  const wallet = createTestkitReceiveClient({ now: () => 1000 });
  const provider = createTestkitSwapProvider({ now: () => 1000 });
  const service = await createOpenReceive({
    client: wallet,
    swap: { provider },
    clock: () => 1000,
  });
  let hostPaymentHash;
  let hostSwapData;
  let hostCheckout;
  let commits = 0;
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({
        amount: { sats: 20_000 },
        ...(hostPaymentHash === undefined
          ? {}
          : {
              paymentHash: hostPaymentHash,
              checkout: hostCheckout,
            }),
        ...(hostSwapData === undefined ? {} : { swapData: hostSwapData }),
      }),
      onCheckoutCreated: ({ paymentHash, checkout, swapData }) => {
        commits += 1;
        hostPaymentHash = paymentHash;
        hostCheckout = JSON.parse(JSON.stringify(checkout));
        hostSwapData = JSON.parse(JSON.stringify(swapData));
      },
    }),
  });
  const request = () =>
    new Request("http://test/openreceive/swaps", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: "swap-http",
        pay_in_asset: "USDT_TRON",
      }),
    });
  const first = await handler(request());
  const second = await handler(request());
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const firstBody = await first.json();
  const secondBody = await second.json();
  assert.equal(firstBody.swap.payment_hash, hostPaymentHash);
  assert.equal(firstBody.swap.swap_data, undefined);
  assert.doesNotMatch(JSON.stringify(firstBody), /testkit-token/);
  assert.equal(secondBody.swap.payment_hash, hostPaymentHash);
  assert.equal(commits, 1);
  assert.equal(
    (
      await wallet.listTransactions({
        type: "incoming",
        unpaid: true,
        limit: 20,
      })
    ).transactions.length,
    1,
  );

  provider.forceRefundRequired({ providerOrderId: "testkit-swap-1" });
  const statusResponse = await handler(
    new Request("http://test/openreceive/swaps/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: "swap-http",
        payment_hash: hostPaymentHash,
      }),
    }),
  );
  assert.equal(statusResponse.status, 200);
  assert.equal((await statusResponse.json()).provider_state, "refund_required");

  const refundResponse = await handler(
    new Request("http://test/openreceive/swaps/refunds", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: "swap-http",
        payment_hash: hostPaymentHash,
        refund_address: "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb",
      }),
    }),
  );
  assert.equal(refundResponse.status, 200);
  const refundBody = await refundResponse.json();
  assert.equal(refundBody.provider_state, "refund_pending");
  assert.equal(refundBody.swap_data, undefined);
});

// Full-body golden comparison (schema_version 2). Placeholder strings in a
// vector's expected body/headers assert "present and matching this pattern"
// for values that legitimately differ per run; everything else — key set AND
// values — must match exactly in both engines. Mirrored in
// packages/ruby/openreceive-server/test/server_test.rb; change both together.
// Shared predicates, interpreted with each language's exact string/integer types.
const GOLDEN_PLACEHOLDERS = Object.fromEntries(
  Object.entries(
    JSON.parse(readFileSync("spec/test-vectors/http-golden/PLACEHOLDERS.json", "utf8")),
  ).map(([name, rule]) => [
    name,
    (value) =>
      rule.type === "integer"
        ? Number.isInteger(value) && value >= rule.minimum
        : typeof value === "string" &&
          (rule.prefix !== undefined
            ? value.startsWith(rule.prefix)
            : new RegExp(`^(?:${rule.pattern})$`).exec(value)?.[0] === value),
  ]),
);

function assertGoldenValue(actual, expected, context) {
  if (typeof expected === "string" && expected in GOLDEN_PLACEHOLDERS) {
    assert.ok(
      GOLDEN_PLACEHOLDERS[expected](actual),
      `${context}: ${JSON.stringify(actual)} does not satisfy ${expected}`,
    );
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${context}: expected an array`);
    assert.equal(actual.length, expected.length, `${context}: array length`);
    expected.forEach((item, index) => {
      assertGoldenValue(actual[index], item, `${context}[${index}]`);
    });
    return;
  }
  if (expected !== null && typeof expected === "object") {
    assert.ok(
      actual !== null && typeof actual === "object" && !Array.isArray(actual),
      `${context}: expected an object`,
    );
    assert.deepEqual(
      Object.keys(actual).sort(),
      Object.keys(expected).sort(),
      `${context}: key set`,
    );
    for (const [key, item] of Object.entries(expected)) {
      assertGoldenValue(actual[key], item, `${context}.${key}`);
    }
    return;
  }
  assert.deepEqual(actual, expected, `${context}: value`);
}

// Deterministic settled attempt behind the settled_check golden vector: the
// wallet reports one settled transaction that deliberately carries the
// preimage and raw invoice, and the vector's exact key-set assertion proves
// neither engine leaks them into the payer-polled body.
const SETTLED_GOLDEN_HASH = "7f".repeat(32);
const SETTLED_GOLDEN_TRANSACTION = {
  type: "incoming",
  invoice: "lnbcgoldensettled",
  payment_hash: SETTLED_GOLDEN_HASH,
  amount_msats: 1000n,
  transaction_state: "settled",
  created_at: 900,
  expires_at: 1500,
  settled_at: 950,
  preimage: "1".repeat(64),
};
const SETTLED_GOLDEN_CHECKOUT = {
  reference: "order-golden-settled",
  paymentHash: SETTLED_GOLDEN_HASH,
  bolt11: "lnbcgoldensettled",
  amountMsats: 1000,
  createdAt: 900,
  expiresAt: 1500,
  fiatQuote: null,
};

test("Node handler satisfies host-persistence HTTP golden vectors", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  const host = testHost({
    resolveCheckout: () => ({ amount: { sats: 1 } }),
    onCheckoutCreated: () => {},
  });
  const settledService = await createOpenReceive({
    client: {
      preflight: async () => ({
        walletPubkey: "f".repeat(64),
        relays: [],
        methods: ["make_invoice", "list_transactions"],
        encryption: "nip04",
        spendCapabilityAdvertised: false,
        receiveCheckoutReady: true,
        warnings: [],
      }),
      makeInvoice: async () => {
        throw new Error("the settled_check golden handler mints nothing");
      },
      listTransactions: async () => ({
        transactions: [SETTLED_GOLDEN_TRANSACTION],
      }),
    },
    clock: () => 1000,
  });
  const handlers = {
    default: createHttpHandler({ service, authorize: () => true, host }),
    // A hook that always refuses models a payer over the budget.
    rate_limited: createHttpHandler({
      service,
      authorize: () => true,
      host,
      rateLimitHook: () => false,
    }),
    // A hook that refuses with its own message, as the rate-limiting guide shows.
    rate_limit_hook_message: createHttpHandler({
      service,
      authorize: () => true,
      host,
      rateLimitHook: ({ action }) => {
        if (action !== "checkout.create") return true;
        throw new HttpError(
          429,
          "RATE_LIMITED",
          "You have several unpaid coin payments open. Pay one of them, or pay with Lightning.",
          { retryable: true },
        );
      },
    }),
    settled_check: createHttpHandler({
      service: settledService,
      authorize: () => true,
      host: testHost({
        resolveCheckout: () => ({
          amount: { sats: 1 },
          paymentHash: SETTLED_GOLDEN_HASH,
          checkout: SETTLED_GOLDEN_CHECKOUT,
        }),
        onCheckoutCreated: () => {},
        // The pending attempt the request-level gated pass scans; the vector's
        // settled body is served from that pass result.
        seededAttempts: [
          {
            reference: "order-golden-settled",
            paymentHash: SETTLED_GOLDEN_HASH,
            checkout: SETTLED_GOLDEN_CHECKOUT,
          },
        ],
      }),
    }),
  };
  // The host returning a display string beside the price. `description` rides
  // the prepare and create responses and NOTHING else: it is never read from a
  // request body, because the payer does not write the copy next to the amount.
  handlers.described = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({
        amount: { sats: 1 },
        description: "2 kg Ataulfo mangoes",
      }),
      onCheckoutCreated: () => {},
    }),
  });
  // A repository refusing a second live attempt on the same rail. Both engines
  // answer with ONE agreed string; the vector is what keeps them from drifting
  // apart per-engine again.
  handlers.live_attempt_conflict = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {
        throw hostError(
          "An unpaid checkout for this payment method is already in progress for this reference.",
          409,
          "CONFLICT",
        );
      },
    }),
  });
  const databases = [];
  const persistedHost = async (onPaid = () => {}, swapData) => {
    const db = memoryPaymentsDb();
    databases.push(db);
    const host = createHost({ db, clock: () => 1000, amountFor: () => ({ sats: 1 }), onPaid });
    await host.payments.commitAttempt({
      reference: SETTLED_GOLDEN_CHECKOUT.reference,
      paymentHash: SETTLED_GOLDEN_HASH,
      checkout: SETTLED_GOLDEN_CHECKOUT,
      ...(swapData === undefined ? {} : { swapData }),
    });
    return { db, host };
  };
  const ownership = await persistedHost();
  handlers.repository_ownership = createHttpHandler({
    service: settledService,
    host: ownership.host,
    authorize: () => true,
    clock: () => 1000,
  });
  const busy = await persistedHost();
  await busy.host.onPaid({ paymentHash: SETTLED_GOLDEN_HASH, paidAt: 950 });
  await busy.host.payments.claimReconcileGate({ now: 1000, intervalSeconds: 2 });
  handlers.repository_gate_busy = createHttpHandler({
    service: settledService,
    host: busy.host,
    authorize: () => true,
    clock: () => 1000,
  });
  // 28: the order was paid by 7f..7f; the screen polling 6e..6e (an older
  // invoice it superseded, still pending) is told so through `paid`.
  const OLDER_HASH = "6e".repeat(32);
  const elsewhereDb = memoryPaymentsDb();
  databases.push(elsewhereDb);
  const elsewhere = createHost({
    db: elsewhereDb,
    clock: () => 1000,
    amountFor: () => ({ sats: 1 }),
    onPaid: () => {},
  });
  await elsewhere.payments.commitAttempt({
    reference: SETTLED_GOLDEN_CHECKOUT.reference,
    paymentHash: OLDER_HASH,
    checkout: {
      ...SETTLED_GOLDEN_CHECKOUT,
      paymentHash: OLDER_HASH,
      bolt11: "lnbcgoldenolder",
      createdAt: 870,
      expiresAt: 1030,
    },
  });
  await elsewhere.payments.commitAttempt({
    reference: SETTLED_GOLDEN_CHECKOUT.reference,
    paymentHash: SETTLED_GOLDEN_HASH,
    checkout: SETTLED_GOLDEN_CHECKOUT,
  });
  await elsewhere.onPaid({ paymentHash: SETTLED_GOLDEN_HASH, paidAt: 950 });
  await elsewhere.payments.claimReconcileGate({ now: 1000, intervalSeconds: 2 });
  handlers.repository_paid_elsewhere = createHttpHandler({
    service: settledService,
    host: elsewhere,
    authorize: () => true,
    clock: () => 1000,
  });
  // 29: unpaid, one pending attempt, gate closed: prepare names the attempt.
  const pending = await persistedHost();
  await pending.host.payments.claimReconcileGate({ now: 1000, intervalSeconds: 2 });
  handlers.repository_pending_gate_busy = createHttpHandler({
    service: settledService,
    host: pending.host,
    authorize: () => true,
    clock: () => 1000,
  });
  // 30: the wallet holds the payment of 7f..7f, which no scan has recorded;
  // its invoice is too close to expiry to re-serve, so a create would mint.
  const unseenDb = memoryPaymentsDb();
  databases.push(unseenDb);
  const unseen = createHost({
    db: unseenDb,
    clock: () => 1000,
    amountFor: () => ({ sats: 1 }),
    onPaid: () => {},
  });
  await unseen.payments.commitAttempt({
    reference: SETTLED_GOLDEN_CHECKOUT.reference,
    paymentHash: SETTLED_GOLDEN_HASH,
    checkout: { ...SETTLED_GOLDEN_CHECKOUT, expiresAt: 1030 },
  });
  await unseen.payments.claimReconcileGate({ now: 1000, intervalSeconds: 2 });
  handlers.repository_unseen_payment = createHttpHandler({
    service: settledService,
    host: unseen,
    authorize: () => true,
    clock: () => 1000,
  });
  const failing = await persistedHost(async ({ query }) => {
    await query("INSERT INTO entitlements (reference) VALUES ('order-golden-settled')");
    throw new Error("simulated fulfillment failure");
  });
  failing.db.exec("CREATE TABLE entitlements (reference TEXT PRIMARY KEY)");
  handlers.repository_failed_settlement = createHttpHandler({
    service: settledService,
    host: failing.host,
    authorize: () => true,
    clock: () => 1000,
  });
  handlers.hook_refused = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {
        throw new Error("host refused");
      },
    }),
  });
  const createFailureDb = memoryPaymentsDb();
  databases.push(createFailureDb);
  createFailureDb.exec(
    "CREATE TRIGGER fail_payment BEFORE INSERT ON openreceive_payments BEGIN SELECT RAISE(ABORT, 'simulated unavailable storage'); END",
  );
  handlers.repository_failed_create = createHttpHandler({
    service,
    authorize: () => true,
    host: createHost({ db: createFailureDb, amountFor: () => ({ sats: 1 }), onPaid: () => {} }),
  });
  for (const kind of ["status", "refund"]) {
    const vector = JSON.parse(
      readFileSync(
        `spec/test-vectors/http-golden/${kind === "status" ? "23-repository-swap-status" : "24-repository-swap-refund"}.json`,
        "utf8",
      ),
    );
    const order = vector.setup.provider_order;
    let state = order.state;
    const provider = {
      name: "fixedfloat",
      listAssets: async () => [],
      getStatus: async (saved) => {
        assert.equal(saved.provider_token, order.provider_token);
        return { ...saved, state };
      },
      requestRefund: async () => {
        state = "refund_pending";
      },
    };
    const swap = await persistedHost(() => {}, { version: 1, providerOrder: order });
    const swapService = await createOpenReceive({
      client: createTestkitReceiveClient(),
      swap: { provider },
      clock: () => 1000,
    });
    handlers[`repository_swap_${kind}`] = createHttpHandler({
      service: swapService,
      host: swap.host,
      authorize: () => true,
      clock: () => 1000,
    });
  }
  // Behind the swap_* vectors: a refused /create (the engine's own API error
  // of kind "api"), or a create the service-attached guard refuses on
  // FixedFloat after four creates in this window (4 x 50 = the 200 soft cap).
  for (const [name, failure] of [
    ["swap_provider_refused", "refused"],
    ["swap_weight_budget_exhausted", "weight_budget"],
  ]) {
    let budget;
    const provider = {
      name: "fixedfloat",
      limits: FIXEDFLOAT_SWAP_PROVIDER_LIMITS,
      supportedPayInAssets: async () => new Set(["USDT_TRON"]),
      invoiceExpirySeconds: () => 1800,
      attachWeightBudget: (attached) => {
        budget = attached;
      },
      createSwap: async () => {
        if (failure === "refused") {
          throw new FixedFloatApiError({
            path: "create",
            kind: "api",
            fixedFloatCode: 1,
            fixedFloatMessage: "Order could not be created",
            message: "Order could not be created",
          });
        }
        await budget.reserve("create");
        throw new Error("the spent weight budget must refuse this create");
      },
    };
    const failingService = await createOpenReceive({
      client: createTestkitReceiveClient(),
      swap: { provider },
      clock: () => 1000,
    });
    if (failure === "weight_budget") {
      for (let index = 0; index < 4; index += 1) await budget.reserve("create");
    }
    handlers[name] = createHttpHandler({ service: failingService, authorize: () => true, host });
  }
  for (const filename of readdirSync("spec/test-vectors/http-golden")
    .filter((name) => name !== "PLACEHOLDERS.json")
    .sort()) {
    const vector = JSON.parse(readFileSync(`spec/test-vectors/http-golden/${filename}`, "utf8"));
    assert.equal(vector.schema_version, 2, `${filename}: schema_version`);
    const handlerName = vector.handler ?? "default";
    const handler = handlers[handlerName];
    assert.ok(handler !== undefined, `${filename}: no golden handler named "${handlerName}"`);
    const response = await handler(
      new Request(`http://test${vector.request.path}`, {
        method: vector.request.method,
        // The content-type gate is the CSRF-equivalent on body-bearing routes;
        // vectors default to the contract type and opt out to test the refusal.
        headers: {
          "content-type": vector.request.content_type ?? "application/json",
          ...(vector.request.headers ?? {}),
        },
        // `body_bytes` synthesizes an oversized raw body so the vector does not
        // have to inline 64KB of JSON.
        ...(vector.request.body_bytes === undefined
          ? {}
          : { body: "x".repeat(vector.request.body_bytes) }),
        ...(vector.request.body === undefined ? {} : { body: JSON.stringify(vector.request.body) }),
      }),
    );
    assert.equal(
      response.status,
      vector.expected.status,
      `${vector.name}: ${await response.clone().text()}`,
    );
    for (const [name, value] of Object.entries(vector.expected.headers ?? {})) {
      assertGoldenValue(response.headers.get(name), value, `${vector.name}: header ${name}`);
    }
    // The whole wire body, not a code sample: an extra or missing field in
    // either engine fails the run.
    assertGoldenValue(await response.json(), vector.expected.body, `${vector.name}: body`);
  }
  assert.equal(failing.db.prepare("SELECT COUNT(*) AS n FROM entitlements").get().n, 0);
  assert.equal(
    (await failing.host.payments.findByPaymentHash(SETTLED_GOLDEN_HASH)).status,
    "pending",
  );
  for (const db of databases) db.close();
});

test("a host resolver returning a malformed payment hash is a 500 host bug, not a payer 400", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  for (const hostHash of [undefined, "not-a-hash"]) {
    const handler = createHttpHandler({
      service,
      authorize: () => true,
      host: testHost({
        resolveCheckout: () => ({
          amount: { sats: 1 },
          ...(hostHash === undefined ? {} : { paymentHash: hostHash }),
        }),
        onCheckoutCreated: () => {},
      }),
    });
    const response = await handler(
      new Request("http://test/openreceive/payments/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          reference: "order-host-bug",
          payment_hash: "c".repeat(64),
        }),
      }),
    );
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.equal(body.code, "INTERNAL");
    assert.match(body.message, /host resolver/);
  }
});

/** Run `work` with console.error captured; returns the captured lines. */
async function capturingConsoleError(work) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.map(String).join(" "));
  try {
    await work();
  } finally {
    console.error = original;
  }
  return lines;
}

test("an invalid amountFor price is a logged 500 host bug, never a payer 400", async () => {
  const service = await createOpenReceive({ client: createTestkitReceiveClient() });
  const invalidPrices = [
    undefined,
    7,
    { sats: 1.5 },
    { sats: Number.NaN },
    { sats: -5 },
    { sats: 0 },
    { sats: "12.5" },
    { currency: "usd", value: "1.00" },
    { currency: "USD", value: 1 },
    { currency: "USD", value: "-1" },
    { sats: 10, currency: "USD" },
    { sats: 10, description: 42 },
  ];
  for (const price of invalidPrices) {
    const host = createHost({
      db: memoryPaymentsDb(),
      clock: () => 1000,
      amountFor: () => price,
      onPaid: () => {},
    });
    const handler = createHttpHandler({ service, host, authorize: () => true });
    let response;
    const logged = await capturingConsoleError(async () => {
      response = await postCheckout(handler, { reference: "order-bad-price" });
    });
    const label = JSON.stringify(price) ?? "undefined";
    assert.equal(response.status, 500, label);
    const body = await response.json();
    assert.equal(body.code, "INTERNAL", label);
    assert.match(body.message, /amountFor returned an invalid price/, label);
    assert.equal(logged.length, 1, label);
    assert.match(logged[0], /POST \/openreceive\/checkouts failed/, label);
    assert.ok(logged[0].includes(body.request_id), label);
    assert.match(logged[0], /amountFor returned an invalid price/, label);
  }
  // The valid shapes still mint, including a digit-string sats and a null description.
  for (const price of [
    { sats: "12" },
    { currency: "USD", value: "1.00" },
    { sats: 3, description: null },
  ]) {
    const host = createHost({
      db: memoryPaymentsDb(),
      clock: () => 1000,
      amountFor: () => price,
      onPaid: () => {},
    });
    const handler = createHttpHandler({ service, host, authorize: () => true });
    const response = await postCheckout(handler, { reference: "order-good-price" });
    assert.notEqual(response.status, 500, JSON.stringify(price));
    assert.notEqual(response.status, 400, JSON.stringify(price));
  }
});

test("an unexpected error is logged server-side with the request id, secrets redacted", async () => {
  const service = await createOpenReceive({ client: createTestkitReceiveClient() });
  const handler = createHttpHandler({
    service,
    authorize: () => {
      throw new Error("session store down: nostr+walletconnect://abc?secret=deadbeef&relay=x");
    },
    host: createHost({
      db: memoryPaymentsDb(),
      clock: () => 1000,
      amountFor: () => ({ sats: 1 }),
      onPaid: () => {},
    }),
  });
  let response;
  const logged = await capturingConsoleError(async () => {
    response = await handler(
      new Request("http://test/openreceive/checkouts?token=leak", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reference: "order-1" }),
      }),
    );
  });
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ["code", "message", "request_id"]);
  assert.equal(body.message, "Internal server error.");
  assert.equal(logged.length, 1);
  assert.ok(logged[0].includes(body.request_id));
  assert.match(logged[0], /session store down: \[REDACTED_NWC\]/);
  assert.doesNotMatch(logged[0], /deadbeef|token=leak/);

  // An expected failure (a wallet outage, a payer 400) is not an error log line.
  const quiet = await capturingConsoleError(async () => {
    const answered = await handler(
      new Request("http://test/openreceive/checkouts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    );
    assert.equal(answered.status, 400);
  });
  assert.deepEqual(quiet, []);
});

test("handler extras.native reaches the authorize context", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  const contexts = [];
  const handler = createHttpHandler({
    service,
    authorize: (context) => {
      contexts.push(context);
      return true;
    },
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {},
    }),
  });
  const native = { session: { userId: "user-7" } };
  const response = await handler(
    new Request("http://test/openreceive/checkouts/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "order-native" }),
    }),
    { native },
  );
  assert.equal(response.status, 200);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].native, native);
  assert.equal(contexts[0].action, "checkout.prepare");
});

test("handler called without extras leaves the authorize context native undefined", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  const contexts = [];
  const handler = createHttpHandler({
    service,
    authorize: (context) => {
      contexts.push(context);
      return true;
    },
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {},
    }),
  });
  const response = await handler(
    new Request("http://test/openreceive/checkouts/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "order-no-native" }),
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].native, undefined);
});

test("the wire contract is snake_case only: camelCase aliases are rejected", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {},
    }),
  });
  const response = await handler(
    new Request("http://test/openreceive/payments/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: "order-camel",
        paymentHash: "a".repeat(64),
      }),
    }),
  );
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.code, "INVALID_REQUEST");
  assert.match(body.message, /Unexpected request field|payment_hash is required/);
});

test("undeclared request fields are rejected, including payment_hash on create", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {},
    }),
  });
  // The create schemas are additionalProperties: false; the old off-contract
  // payment_hash selector bypassed the paid/expired guards (H7).
  const hinted = await handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: "order-hint",
        payment_hash: "a".repeat(64),
      }),
    }),
  );
  assert.equal(hinted.status, 400);
  const stray = await handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: "order-stray",
        description_hash: "b".repeat(64),
      }),
    }),
  );
  assert.equal(stray.status, 400);
});

test("declared length caps are enforced (reference 200, memo 500)", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {},
    }),
  });
  const longOrder = await handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "x".repeat(201) }),
    }),
  );
  assert.equal(longOrder.status, 400);
  const longMemo = await handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "order-memo", memo: "m".repeat(501) }),
    }),
  );
  assert.equal(longMemo.status, 400);
});

// A host on the mounted routes writes no invoice code at all, so the display
// string it returns beside the price is the ONLY copy it can put in front of a
// payer. Without this fallback every such host mints BOLT11s with an empty
// description and the payer's wallet shows a blank line next to the amount.
// `description: null` means the host returns none at all (passing `undefined`
// would re-trigger the default).
function describedHandler(minted, description = "2 kg Ataulfo mangoes") {
  const wallet = createTestkitReceiveClient();
  const mintInvoice = wallet.makeInvoice.bind(wallet);
  wallet.makeInvoice = async (request) => {
    minted.push(request);
    return mintInvoice(request);
  };
  return async () =>
    createHttpHandler({
      service: await createOpenReceive({ client: wallet }),
      authorize: () => true,
      host: testHost({
        resolveCheckout: () => ({
          amount: { sats: 1 },
          ...(description === null ? {} : { description }),
        }),
        onCheckoutCreated: () => {},
      }),
    });
}

const postCheckout = (handler, body) =>
  handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

test("the host description is the invoice memo when the body writes none", async () => {
  const minted = [];
  const handler = await describedHandler(minted)();

  const plain = await postCheckout(handler, { reference: "order-described" });
  assert.equal(plain.status, 201);
  assert.equal(minted.at(-1).description, "2 kg Ataulfo mangoes");
  // Still echoed on the response: the fallback adds a use, it does not move it.
  assert.equal((await plain.json()).description, "2 kg Ataulfo mangoes");

  // A blank memo is the same as none: whitespace must not silently blank the
  // description the checkout itself is showing.
  const blank = await postCheckout(handler, { reference: "order-blank", memo: "   " });
  assert.equal(blank.status, 201);
  assert.equal(minted.at(-1).description, "2 kg Ataulfo mangoes");
});

test("an explicit body memo still beats the host description", async () => {
  const minted = [];
  const handler = await describedHandler(minted)();

  const written = await postCheckout(handler, { reference: "order-own", memo: "Table 4" });
  assert.equal(written.status, 201);
  assert.equal(minted.at(-1).description, "Table 4");
});

test("a host that returns no description mints an invoice without one", async () => {
  const minted = [];
  const handler = await describedHandler(minted, null)();

  const bare = await postCheckout(handler, { reference: "order-bare" });
  assert.equal(bare.status, 201);
  assert.equal(minted.at(-1).description, undefined);
});

test("oversized request bodies are rejected 413 before authorize runs", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  let authorized = 0;
  const handler = createHttpHandler({
    service,
    authorize: () => {
      authorized += 1;
      return true;
    },
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {},
    }),
  });
  const response = await handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: "order-big",
        metadata: { pad: "x".repeat(70_000) },
      }),
    }),
  );
  assert.equal(response.status, 413);
  assert.equal(authorized, 0);
});

test("create routes reject payer-supplied amounts", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {},
    }),
  });
  for (const body of [
    { reference: "order-amount", amount: { sats: 1 } },
    { reference: "order-amount", amount_msats: 1000 },
  ]) {
    const response = await handler(
      new Request("http://test/openreceive/checkouts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    assert.equal(response.status, 400);
    // The payer-amount refusal runs before the generic field whitelist, so the
    // client is told what is actually wrong.
    assert.equal(
      (await response.json()).message,
      "This route does not accept a payer-supplied amount; the host resolves its order price.",
    );
  }
});

test("a forged form body is refused before authorize, the CSRF-equivalent on cookie mounts", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  let authorized = 0;
  const handler = createHttpHandler({
    service,
    authorize: () => {
      authorized += 1;
      return true;
    },
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {},
    }),
  });
  // A cross-site HTML form cannot set application/json; the field names/values
  // are crafted so the concatenation parses as JSON if read raw. The gate must
  // refuse on the header alone, before authorize ever sees the victim's cookies.
  const forged = 'reference={"x":"1"&amount_msats=1&pad="}';
  for (const contentType of [
    "application/x-www-form-urlencoded",
    "text/plain",
    "multipart/form-data; boundary=x",
    undefined,
  ]) {
    const response = await handler(
      new Request("http://test/openreceive/checkouts", {
        method: "POST",
        headers: contentType === undefined ? {} : { "content-type": contentType },
        body: forged,
      }),
    );
    assert.equal(response.status, 415, `content-type: ${contentType ?? "(absent)"}`);
    assert.equal((await response.json()).message, "Request content type must be application/json.");
  }
  assert.equal(authorized, 0, "authorize must not run for a non-JSON content type");

  // A real browser checkout client sends the contract type (charset tolerated).
  const ok = await handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ reference: "order-json" }),
    }),
  );
  assert.equal(ok.status, 201);
  assert.equal(authorized, 1);
});

test("a chunked body is capped mid-stream, before authorize and before it is buffered", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  let authorized = 0;
  const handler = createHttpHandler({
    service,
    authorize: () => {
      authorized += 1;
      return true;
    },
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {},
    }),
  });
  // A chunked upload declares no content-length, so only a running byte cap on
  // the stream itself can stop an unauthenticated payer filling memory.
  let produced = 0;
  const chunk = new TextEncoder().encode("x".repeat(8 * 1024));
  const body = new ReadableStream({
    pull(controller) {
      produced += 1;
      if (produced > 500) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
  });
  const response = await handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      duplex: "half",
    }),
  );
  assert.equal(response.status, 413);
  assert.equal(authorized, 0);
  assert.ok(produced <= 16, `expected the read to stop at the cap, got ${produced} chunks`);
});

test("wallet failures keep their code and map to 502/503, never a generic 500", async () => {
  const cases = [
    { code: "WALLET_UNAVAILABLE", retryable: true, status: 503 },
    { code: "RESTRICTED", retryable: false, status: 502 },
  ];
  for (const expected of cases) {
    const wallet = createTestkitReceiveClient({ now: () => 1000 });
    const service = await createOpenReceive({
      client: wallet,
      clock: () => 1000,
    });
    wallet.makeInvoice = async () => {
      throw new OpenReceiveError({
        code: expected.code,
        message: "NWC wallet service is unavailable.",
        retryable: expected.retryable,
      });
    };
    const handler = createHttpHandler({
      service,
      authorize: () => true,
      host: testHost({
        resolveCheckout: () => ({ amount: { sats: 1 } }),
        onCheckoutCreated: () => {},
      }),
    });
    const response = await handler(
      new Request("http://test/openreceive/checkouts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reference: "order-outage" }),
      }),
    );
    assert.equal(response.status, expected.status);
    const body = await response.json();
    assert.equal(body.code, expected.code);
    assert.equal(body.retryable, expected.retryable);
  }
});

test("a payer is told the fixed sentence for a wallet failure; the wallet's own words go to the log", async (t) => {
  const words =
    "Failed to connect to wss://relay.internal.example/v1: node lnd-7 said: unable to route";
  const wallet = createTestkitReceiveClient({ now: () => 1000 });
  const service = await createOpenReceive({ client: wallet, clock: () => 1000 });
  wallet.makeInvoice = async () => {
    throw new OpenReceiveError({ code: "WALLET_UNAVAILABLE", message: words, retryable: true });
  };
  const warned = [];
  t.mock.method(console, "warn", (line) => warned.push(String(line)));
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {},
    }),
  });
  const response = await handler(
    new Request("http://test/openreceive/checkouts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: "order-outage" }),
    }),
  );
  assert.equal(response.status, 503);
  const text = await response.text();
  const body = JSON.parse(text);
  assert.deepEqual(
    { code: body.code, message: body.message, retryable: body.retryable },
    { code: "WALLET_UNAVAILABLE", message: "NWC wallet service is unavailable.", retryable: true },
  );
  for (const leaked of ["relay.internal.example", "lnd-7", "unable to route"]) {
    assert.ok(!text.includes(leaked), `the response names ${leaked}`);
  }
  // The operator still gets the words, under the request id the payer was given.
  const line = warned.find((entry) => entry.includes("could not use the wallet"));
  assert.ok(line?.includes("unable to route"), "the wallet's words are in the log");
  assert.ok(line?.includes(body.request_id), "the log line names the request");
  assert.deepEqual(
    mapHostRouteError(new OpenReceiveError({ code: "RESTRICTED", message: words })),
    {
      status: 502,
      body: {
        code: "RESTRICTED",
        message: "NWC wallet service restricted this request.",
        retryable: false,
      },
    },
  );
});

test("GET /rates rejects malformed currencies as input, not as a rates outage", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient(),
  });
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: testHost({
      resolveCheckout: () => ({ amount: { sats: 1 } }),
      onCheckoutCreated: () => {},
    }),
  });
  for (const query of ["?currencies=", "?currencies=,,", "?currencies=US%20Dollar"]) {
    const response = await handler(new Request(`http://test/openreceive/rates${query}`));
    assert.equal(response.status, 400, query);
    const body = await response.json();
    assert.equal(body.code, "INVALID_REQUEST");
    assert.equal(body.retryable, undefined);
  }
});

test("a wallet that ignores unpaid:true never flaps a live attempt to not_found", async () => {
  const now = 1_700_000_000;
  const checkout = {
    reference: "order-flap",
    paymentHash: "ab".repeat(32),
    bolt11: "lnbcflap",
    amountMsats: 1000,
    createdAt: now,
    expiresAt: now + 600,
    fiatQuote: null,
  };
  const service = await createOpenReceive({
    client: {
      preflight: async () => ({
        walletPubkey: "f".repeat(64),
        relays: [],
        methods: ["make_invoice", "list_transactions"],
        encryption: "nip04",
        spendCapabilityAdvertised: false,
        receiveCheckoutReady: true,
        warnings: [],
      }),
      makeInvoice: async () => {
        throw new Error("this handler mints nothing");
      },
      // Wallets that ignore `unpaid: true` list no live invoice at all, so the
      // scan reports not_found for an attempt that is genuinely pending.
      listTransactions: async () => ({ transactions: [] }),
    },
    clock: () => now,
  });
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    clock: () => now,
    host: testHost({
      resolveCheckout: () => ({
        amount: { sats: 1 },
        paymentHash: checkout.paymentHash,
        checkout,
      }),
      onCheckoutCreated: () => {},
      seededAttempts: [
        {
          reference: checkout.reference,
          paymentHash: checkout.paymentHash,
          checkout,
        },
      ],
    }),
  });
  const response = await handler(
    new Request("http://test/openreceive/payments/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: checkout.reference,
        payment_hash: checkout.paymentHash,
      }),
    }),
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  // The committed row is the durable truth; the request that won the gate must
  // report the same status as the ones served from the row.
  assert.equal(body.status, "pending");
});
