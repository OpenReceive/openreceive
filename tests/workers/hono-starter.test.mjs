import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { freePort, startStaticPriceFeed, startTlsWallet } from "./harness.mjs";

// examples/hono-starter as a person runs it: `node src/server.js` on Node with
// @hono/node-server, Postgres behind PgBouncer, a wallet on the local relay,
// and a static price feed so the $5.00 sticker prices exactly. It shares this
// lane's services with workers.test.mjs, but not its database: the starter's
// `orders` table has other columns than the Vercel Functions recipe's, which
// the same lane runs next, so it gets openreceive_hono_starter on the same
// server (tests/orms/pooler/pgbouncer.ini routes it), created on first use.
//
//   docker compose -f tests/orms/pooler/compose.yml up -d --wait
//   docker compose -f tests/workers/compose.yml up -d --wait
//   npm ci --prefix tests/workers && npm run build:packages
//   OPENRECEIVE_TEST_POOLER_URL=postgresql://openreceive:openreceive@127.0.0.1:56432/openreceive_test \
//   OPENRECEIVE_TEST_RELAY_URL=ws://127.0.0.1:57777 \
//     npm run test:workers

const poolerUrl = process.env.OPENRECEIVE_TEST_POOLER_URL;
const relayUrl = process.env.OPENRECEIVE_TEST_RELAY_URL;
const skip =
  (!poolerUrl || !relayUrl) &&
  "Set OPENRECEIVE_TEST_POOLER_URL and OPENRECEIVE_TEST_RELAY_URL (see tests/workers/hono-starter.test.mjs)";

const STARTER_DATABASE = "openreceive_hono_starter";

/** The starter's own database, with no `orders` table left from an earlier run. */
async function starterDatabaseUrl() {
  const admin = new pg.Client({ connectionString: poolerUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${STARTER_DATABASE}`).catch((error) => {
      if (error.code !== "42P04") throw error; // it already exists
    });
  } finally {
    await admin.end();
  }
  const url = new URL(poolerUrl);
  url.pathname = `/${STARTER_DATABASE}`;
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query("DROP TABLE IF EXISTS orders");
  } finally {
    await db.end();
  }
  return url.href;
}

const starterDir = fileURLToPath(new URL("../../examples/hono-starter", import.meta.url));
let relay;
let wallet;
let prices;
let shop;
let scratch;
let base;
const output = [];

before(async () => {
  if (skip) return;
  scratch = mkdtempSync(path.join(tmpdir(), "openreceive-hono-starter-"));
  relay = await startTlsWallet(relayUrl, scratch);
  wallet = relay.wallet;
  prices = await startStaticPriceFeed();
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  shop = spawn(process.execPath, ["src/server.js"], {
    cwd: starterDir,
    env: {
      PATH: process.env.PATH,
      NWC_URI: wallet.nwcUri,
      DATABASE_URL: await starterDatabaseUrl(),
      SESSION_SECRET: randomBytes(32).toString("hex"),
      PORT: String(port),
      NODE_EXTRA_CA_CERTS: relay.ca,
      ...prices.env,
    },
  });
  shop.stdout.on("data", (chunk) => output.push(String(chunk)));
  shop.stderr.on("data", (chunk) => output.push(String(chunk)));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (shop.exitCode !== null) throw new Error(`the starter exited:\n${output.join("")}`);
    const up = await fetch(base).then(
      (response) => response.ok,
      () => false,
    );
    if (up) break;
    if (Date.now() > deadline) throw new Error(`the starter did not answer:\n${output.join("")}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
});

after(async () => {
  if (shop && shop.exitCode === null) {
    const exited = new Promise((resolve) => shop.once("exit", resolve));
    shop.kill("SIGTERM");
    await exited;
  }
  prices?.close();
  relay?.close();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

async function buy() {
  const response = await fetch(`${base}/orders`, { method: "POST", redirect: "manual" });
  assert.equal(response.status, 303);
  const id = response.headers.get("location").match(/^\/orders\/([0-9a-f-]+)$/)?.[1];
  assert.ok(id, response.headers.get("location"));
  const cookie = response.headers.get("set-cookie").split(";")[0];
  assert.match(cookie, /^visitor=/);
  return { id, cookie };
}

async function post(route, body, cookie) {
  const response = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

test("hono starter: the order page belongs to the browser that bought", { skip }, async () => {
  assert.match(await (await fetch(base)).text(), /Demo sticker/);
  const { id, cookie } = await buy();
  const own = await fetch(`${base}/orders/${id}`, { headers: { cookie } });
  assert.equal(own.status, 200);
  const page = await own.text();
  assert.match(page, new RegExp(`<openreceive-checkout id="checkout" reference="${id}"`));
  assert.match(page, /Awaiting payment/);
  assert.equal((await fetch(`${base}/orders/${id}`)).status, 404);

  const script = await fetch(`${base}/checkout-assets/openreceive-checkout.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /javascript/);
});

test("hono starter: a buyer gets a $5.00 invoice, and a stranger is refused", {
  skip,
}, async () => {
  const { id, cookie } = await buy();
  const created = await post("/openreceive/checkouts", { reference: id }, cookie);
  assert.equal(created.status, 201, JSON.stringify(created.body) + output.join(""));
  // $5.00 at the static feed's 50,000 USD per BTC is 10,000 sats.
  assert.equal(created.body.checkout.amount_msats, 10_000_000);
  assert.equal((await post("/openreceive/checkouts", { reference: id })).status, 403);
  const stranger = await buy();
  assert.equal(
    (await post("/openreceive/checkouts", { reference: id }, stranger.cookie)).status,
    403,
  );
});

test("hono starter: the swap hash is kept on the order row, for its owner only", {
  skip,
}, async () => {
  const { id, cookie } = await buy();
  const hash = "ab".repeat(32);
  assert.equal(
    (await post(`/orders/${id}/swap-hash`, { payment_hash: "nope" }, cookie)).status,
    400,
  );
  assert.equal((await post(`/orders/${id}/swap-hash`, { payment_hash: hash })).status, 404);
  assert.equal((await post(`/orders/${id}/swap-hash`, { payment_hash: hash }, cookie)).status, 204);
  const page = await (await fetch(`${base}/orders/${id}`, { headers: { cookie } })).text();
  assert.match(page, new RegExp(`resume-payment-hash="${hash}"`));
});

test("hono starter: a paid invoice settles once and the page becomes the receipt", {
  skip,
}, async () => {
  const { id, cookie } = await buy();
  const created = await post("/openreceive/checkouts", { reference: id }, cookie);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const paymentHash = created.body.checkout.payment_hash;
  wallet.settle(paymentHash);

  let check;
  const deadline = Date.now() + 30_000;
  do {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    check = await post(
      "/openreceive/payments/check",
      { reference: id, payment_hash: paymentHash },
      cookie,
    );
    assert.equal(check.status, 200, JSON.stringify(check.body));
  } while (check.body.status !== "settled" && Date.now() < deadline);
  assert.equal(check.body.status, "settled");

  const page = await (await fetch(`${base}/orders/${id}`, { headers: { cookie } })).text();
  assert.match(page, /Paid, thank you\./);
  assert.doesNotMatch(page, /openreceive-state/, "a paid order's page keeps no swap listener");
  // A new checkout under a reference that already settled is refused.
  const again = await post("/openreceive/checkouts", { reference: id }, cookie);
  assert.equal(again.status, 409, JSON.stringify(again.body));
});
