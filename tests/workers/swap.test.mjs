import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { dockerAvailable, startSwapProvider, startTlsWallet, startWorker } from "./harness.mjs";

// A shop on Cloudflare Workers with a swap provider code: the payer is offered
// the provider's coins and gets a price in one of them. The Worker of
// workers.test.mjs runs here with LSC_URI_PRIMARY set to the repository's test
// swap provider, which this file starts in a container (it needs Docker, and
// builds the image on its first run). Up to 0.6.19 the engine called the
// runtime's fetch as a method of its own objects. workerd refuses that, so
// every coin came back "provider_unreachable" and the checkout showed Bitcoin
// only, with no error. tests/fetch-receiver.test.mjs is the same check on Node.
//
// Same stacks and variables as workers.test.mjs.

const poolerUrl = process.env.OPENRECEIVE_TEST_POOLER_URL;
const relayUrl = process.env.OPENRECEIVE_TEST_RELAY_URL;
const skip =
  ((!poolerUrl || !relayUrl) &&
    "Set OPENRECEIVE_TEST_POOLER_URL and OPENRECEIVE_TEST_RELAY_URL (see tests/workers/workers.test.mjs)") ||
  (!dockerAvailable() && "Docker is not available");

const workerDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "worker");
// The test provider's prices: 1 BTC is 100000 USDT, and it adds 1 %. Its
// smallest USDT swap is 10 USDT, so the order is 21000 sats.
const ORDER_SATS = 21_000;
const USDT_FOR_ORDER = "21.21";
let relay;
let provider;
let worker;
let scratch;
let base;

before(async () => {
  if (skip) return;
  scratch = mkdtempSync(path.join(tmpdir(), "openreceive-workers-swap-"));
  relay = await startTlsWallet(relayUrl, scratch);
  provider = await startSwapProvider(relay.certificates);
  worker = await startWorker({
    workerDir,
    vars: {
      NWC_URI: relay.wallet.nwcUri,
      DATABASE_URL: poolerUrl,
      LSC_URI_PRIMARY: provider.lscUri,
    },
    ca: relay.ca,
    scratch,
  });
  base = worker.base;
  const setup = await fetch(`${base}/setup`, { method: "POST" });
  assert.equal(setup.status, 204, worker.output.join(""));
});

after(async () => {
  await worker?.stop();
  provider?.close();
  relay?.close();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

async function placeOrder() {
  const response = await fetch(`${base}/orders?sats=${ORDER_SATS}`, { method: "POST" });
  assert.equal(response.status, 200);
  return await response.json();
}

async function post(route, order, body = {}) {
  const response = await fetch(`${base}/openreceive/${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.7",
      cookie: `visitor=${order.visitor}`,
    },
    body: JSON.stringify({ reference: order.id, ...body }),
  });
  return { status: response.status, body: await response.json() };
}

test("the payer is offered the swap provider's coins", { skip }, async () => {
  const order = await placeOrder();
  const prepared = await post("checkouts/prepare", order);
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.equal(prepared.body.amount_msats, ORDER_SATS * 1000);
  const methods = prepared.body.payment_methods;
  // A provider that was not reached still lists its coins, each one refused.
  assert.deepEqual(
    methods.filter((method) => !method.available),
    [],
    `${provider.log()}\n${worker.output.join("")}`,
  );
  const usdt = methods.find((method) => method.pay_in_asset === "USDT_SOL");
  assert.ok(usdt, JSON.stringify(methods));
  // The provider's own smallest USDT swap, read from its prices.
  assert.equal(usdt.minimum_pay_amount, "10", JSON.stringify(usdt));
  // The provider itself saw both calls: the signed coin list and its prices.
  assert.match(provider.log(), /POST \/api\/v2\/ccies -> 200/);
  assert.match(provider.log(), /GET \/rates\/fixed\.xml/);
});

test("the payer gets a price in USDT on Solana", { skip }, async () => {
  const order = await placeOrder();
  const quoted = await post("swaps/quote", order, { pay_in_asset: "USDT_SOL" });
  assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
  assert.equal(quoted.body.available, true, JSON.stringify(quoted.body));
  assert.equal(quoted.body.pay_asset, "USDT_SOL");
  assert.equal(quoted.body.pay_amount, USDT_FOR_ORDER);
});
