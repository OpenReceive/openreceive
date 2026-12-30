import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { VALID_NWC } from "./helpers/factories.mjs";
import { OpenReceiveError } from "../packages/js/core/src/index.ts";
import * as node from "../packages/js/node/src/index.ts";
import { createNwcReceiveClient, createOpenReceive } from "../packages/js/node/src/index.ts";
import { normalizeMakeInvoiceResult } from "../packages/js/node/src/nwc/normalize.ts";
import { isSensitiveLogKey, sanitizeEvent } from "../packages/js/node/src/service/logging.ts";
import {
  invoiceLimitsFromFixedFloatRate,
  quotePayAmountFromFixedFloatRate,
} from "../packages/js/node/src/swap/fixedfloat-rates.ts";
import {
  createTestkitReceiveClient,
  createTestkitSwapProvider,
} from "../packages/js/testkit/src/index.ts";

// The payments repository moved to @openreceive/http; the Node service stays
// persistence-free: no repository, schema, or SQL adapter surface leaks here.
test("@openreceive/node exports no persistence surface", () => {
  const names = Object.keys(node);
  assert.ok(names.includes("createOpenReceive"));
  for (const banned of [
    "createSqlPayments",
    "createHost",
    "paymentsSchemaSql",
    "resolveSqlAdapter",
    "listUnsettledAttempts",
  ]) {
    assert.ok(!names.includes(banned), `@openreceive/node must not export ${banned}`);
  }
  for (const name of names) {
    assert.doesNotMatch(
      name,
      /sql|repositor|schema|migration/i,
      `unexpected persistence export ${name}`,
    );
  }
});

test("@openreceive/node runtime never imports a database driver", () => {
  const sourceDir = "packages/js/node/src";
  const sources = readdirSync(sourceDir, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(".ts"))
    // Scaffold guides emit host-owned wiring snippets (template strings), where
    // driver imports are the host's own code, not this library's module graph.
    .filter((name) => !name.startsWith("scaffold/") && !name.startsWith("scaffold\\"));
  assert.ok(sources.length > 0);
  for (const filename of sources) {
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
      /DATABASE_URL|REDIS_URL|POSTGRES_URL/,
      `${filename} must not read a storage connection URL`,
    );
  }
});

// A wallet with its own expiry clamp must still be usable for plain checkouts:
// the ledger row stores the wallet's expires_at, so reuse buffering,
// reconciliation, and expiry+grace all stay consistent with the real invoice.
test("createCheckout records a clamped wallet expiry instead of refusing", async () => {
  const now = 1000;
  const wallet = createTestkitReceiveClient({ now: () => now });
  const originalMakeInvoice = wallet.makeInvoice.bind(wallet);
  wallet.makeInvoice = async (request) => {
    const invoice = await originalMakeInvoice(request);
    // Simulate wallets that ignore expiry and mint a 60-minute invoice.
    return { ...invoice, expires_at: now + 3600 };
  };
  const events = [];
  const openreceive = await createOpenReceive({
    client: wallet,
    clock: () => now,
    onEvent: (event) => events.push(event),
  });

  const checkout = await openreceive.createCheckout({
    reference: "order-expiry",
    amount: { sats: 1000 },
  });
  assert.equal(checkout.expiresAt, now + 3600);
  const adjusted = events.find((event) => event.event === "checkout.invoice_expiry.adjusted");
  assert.equal(adjusted?.level, "warn");
  assert.equal(adjusted?.requested_expiry_seconds, 600);
  assert.equal(adjusted?.actual_expiry_seconds, 3600);
  await openreceive.close();
});

// The swap path is the one that REQUIRES a floor: its shadow invoice must
// outlive the provider order, so an invoice the wallet cut short strands a
// deposit the payer already sent.
test("createCheckout fails closed when the wallet undercuts a required expiry", async () => {
  const now = 1000;
  const wallet = createTestkitReceiveClient({ now: () => now });
  const requested = [];
  const originalMakeInvoice = wallet.makeInvoice.bind(wallet);
  wallet.makeInvoice = async (request) => {
    requested.push(request);
    const invoice = await originalMakeInvoice(request);
    // A wallet capping every invoice at 10 minutes, under the 30 asked for.
    return { ...invoice, expires_at: now + 600 };
  };
  const events = [];
  const openreceive = await createOpenReceive({
    client: wallet,
    clock: () => now,
    onEvent: (event) => events.push(event),
  });

  await assert.rejects(
    () =>
      openreceive.createCheckout({
        reference: "order-expiry",
        amount: { sats: 1000 },
        expirySeconds: 1800,
      }),
    (error) => {
      assert.equal(error.code, "UNSUPPORTED_METHOD");
      // The buyer-facing message stays short; the requested/actual numbers
      // belong to the checkout.invoice_expiry.rejected log event instead.
      assert.match(error.message, /backing NWC wallet.*did not honor the requested invoice expiry/);
      assert.doesNotMatch(error.message, /600|1800/);
      return true;
    },
  );
  assert.equal(requested[0]?.expiry, 1800);
  const rejection = events.find((event) => event.event === "checkout.invoice_expiry.rejected");
  assert.equal(rejection?.level, "error");
  assert.equal(rejection?.requested_expiry_seconds, 1800);
  assert.equal(rejection?.actual_expiry_seconds, 600);
  await openreceive.close();
});

// The order is bound to the invoice's payment hash, so an invoice for another
// amount (a relay replaying an older, smaller one, say) would settle the order
// for that amount. It is refused before a payer sees it.
test("createCheckout refuses an invoice for a different amount", async () => {
  const now = 1000;
  for (const minted of [1_000n, 999_000n, 1_001_000n]) {
    const wallet = createTestkitReceiveClient({ now: () => now });
    const originalMakeInvoice = wallet.makeInvoice.bind(wallet);
    wallet.makeInvoice = async (request) => ({
      ...(await originalMakeInvoice(request)),
      amount_msats: minted,
    });
    const events = [];
    const openreceive = await createOpenReceive({
      client: wallet,
      clock: () => now,
      onEvent: (event) => events.push(event),
    });
    await assert.rejects(
      () => openreceive.createCheckout({ reference: "order-amount", amount: { sats: 1000 } }),
      (error) => {
        assert.equal(error.code, "UNSUPPORTED_METHOD");
        assert.equal(
          error.message,
          "Error with the backing NWC wallet: it returned an invoice for a different amount.",
        );
        return true;
      },
    );
    const rejection = events.find((event) => event.event === "checkout.invoice_amount.rejected");
    assert.equal(rejection?.level, "error");
    assert.equal(rejection?.requested_amount_msats, 1_000_000);
    assert.equal(rejection?.minted_amount_msats, String(minted));
    await openreceive.close();
  }
  const wallet = createTestkitReceiveClient({ now: () => now });
  const openreceive = await createOpenReceive({ client: wallet, clock: () => now });
  const checkout = await openreceive.createCheckout({
    reference: "order-amount-ok",
    amount: { sats: 1000 },
  });
  assert.equal(checkout.amountMsats, 1_000_000);
  await openreceive.close();
});

// A wallet that mints LONGER than a required floor is fine: the shadow invoice
// still outlives the provider order.
test("a wallet minting longer than a required expiry is accepted", async () => {
  const now = 1000;
  const wallet = createTestkitReceiveClient({ now: () => now });
  const originalMakeInvoice = wallet.makeInvoice.bind(wallet);
  wallet.makeInvoice = async (request) => {
    const invoice = await originalMakeInvoice(request);
    return { ...invoice, expires_at: now + 3600 };
  };
  const openreceive = await createOpenReceive({ client: wallet, clock: () => now });
  const checkout = await openreceive.createCheckout({
    reference: "order-expiry-long",
    amount: { sats: 1000 },
    expirySeconds: 1800,
  });
  assert.equal(checkout.expiresAt, now + 3600);
  await openreceive.close();
});

test("createCheckout accepts a wallet expiry within the small tolerance", async () => {
  const now = 1000;
  const wallet = createTestkitReceiveClient({ now: () => now });
  const originalMakeInvoice = wallet.makeInvoice.bind(wallet);
  wallet.makeInvoice = async (request) => {
    const invoice = await originalMakeInvoice(request);
    // A wallet that rounds or processes slowly may deviate slightly.
    return { ...invoice, expires_at: now + 600 + 30 };
  };
  const openreceive = await createOpenReceive({
    client: wallet,
    clock: () => now,
  });

  const checkout = await openreceive.createCheckout({
    reference: "order-expiry-tolerance",
    amount: { sats: 1000 },
  });
  assert.equal(checkout.expiresAt, now + 630);
  await openreceive.close();
});

test("Node service creates without persistence and verifies by payment_hash", async () => {
  let now = 1000;
  const wallet = createTestkitReceiveClient({ now: () => now });
  const openreceive = await createOpenReceive({
    client: wallet,
    clock: () => now,
  });

  const first = await openreceive.createCheckout({
    reference: "order-1",
    amount: { sats: 1000 },
  });
  const second = await openreceive.createCheckout({
    reference: "order-1",
    amount: { sats: 1000 },
  });
  assert.notEqual(first.paymentHash, second.paymentHash, "host payment repository is the guard");
  assert.equal(
    (
      await openreceive.reconcilePayments({
        attempts: [{ paymentHash: first.paymentHash, createdAt: first.createdAt }],
      })
    )[0].status,
    "pending",
  );

  now = 1100;
  wallet.settleInvoice({ payment_hash: first.paymentHash }, { settled_at: now });
  const [paid] = await openreceive.reconcilePayments({
    attempts: [{ paymentHash: first.paymentHash, createdAt: first.createdAt }],
  });
  assert.equal(paid.status, "settled");
  assert.equal(paid.paidAt, 1100);

  await openreceive.close();
});

test("reconcilePayments batches known attempts into shared list_transactions scans", async () => {
  let now = 1000;
  const wallet = createTestkitReceiveClient({ now: () => now });
  const requests = [];
  const originalList = wallet.listTransactions.bind(wallet);
  wallet.listTransactions = async (request) => {
    requests.push(request);
    return originalList(request);
  };
  const openreceive = await createOpenReceive({
    client: wallet,
    clock: () => now,
  });
  const attempts = await Promise.all(
    ["one", "two", "three"].map((reference) =>
      openreceive.createCheckout({ reference, amount: { sats: 1000 } }),
    ),
  );
  now = 1100;
  wallet.settleInvoice({ payment_hash: attempts[1].paymentHash }, { settled_at: now });

  const checked = await openreceive.reconcilePayments({
    attempts: attempts.map((attempt) => ({
      paymentHash: attempt.paymentHash,
      createdAt: attempt.createdAt,
    })),
  });

  assert.equal(checked.filter((payment) => payment.status === "settled").length, 1);
  assert.ok(requests.length <= 3, "the settled view needs an empty page before the inclusive view");
  await openreceive.close();
});

test("host-serialized swap data recovers provider state and provider state controls refunds", async () => {
  const wallet = createTestkitReceiveClient({ now: () => 1000 });
  const provider = createTestkitSwapProvider({ now: () => 1000 });
  const openreceive = await createOpenReceive({
    client: wallet,
    swap: { provider },
    clock: () => 1000,
  });
  const swap = await openreceive.createSwap({
    reference: "swap-1",
    amount: { sats: 20_000 },
    payInAsset: "USDT_TRON",
  });
  assert.equal(swap.swapData.version, 1);
  assert.equal(swap.swapData.paymentHash, undefined);
  assert.equal(swap.swapData.reference, undefined);
  const storedSwapData = JSON.parse(JSON.stringify(swap.swapData));

  provider.forceRefundRequired({ providerOrderId: "testkit-swap-1" });
  const status = await openreceive.getSwap({
    reference: swap.reference,
    paymentHash: swap.paymentHash,
    swapData: storedSwapData,
  });
  assert.equal(status.providerState, "refund_required");
  const refunded = await openreceive.refundSwap({
    reference: swap.reference,
    paymentHash: swap.paymentHash,
    swapData: storedSwapData,
    refundAddress: "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb",
  });
  assert.equal(refunded.providerState, "refund_pending");
});

test("default-constructed testkit swap provider mints orders that expire in the future", async () => {
  const provider = createTestkitSwapProvider();
  const order = await provider.createSwap({
    payInAsset: "USDT_TRON",
    bolt11: "lnbc1testkitswapclock",
    invoiceAmountMsats: 20_000_000,
  });
  assert.ok(
    order.expires_at > Math.floor(Date.now() / 1_000),
    "swap deposit window must be in the future relative to the real clock",
  );
});

test("normalizeMakeInvoiceResult rejects a malformed wallet payment_hash", () => {
  const valid = normalizeMakeInvoiceResult({
    invoice: "lnbc10n1valid",
    payment_hash: "a".repeat(64),
    amount: 1000,
  });
  assert.equal(valid.payment_hash, "a".repeat(64));
  for (const paymentHash of ["not-a-hash", "abc", `${"a".repeat(63)}g`, "a".repeat(63)]) {
    assert.throws(
      () =>
        normalizeMakeInvoiceResult({
          invoice: "lnbc10n1valid",
          payment_hash: paymentHash,
          amount: 1000,
        }),
      /payment_hash must be 64 hex characters/,
    );
  }
});

// A wallet that counts in fractions of a second does so on a new invoice as on
// a history row. Refused here, such a wallet could never make an invoice.
test("normalizeMakeInvoiceResult floors fractional timestamps and nothing else", () => {
  const reply = { invoice: "lnbc10n1valid", payment_hash: "a".repeat(64), amount: 1000 };
  const made = normalizeMakeInvoiceResult({ ...reply, created_at: 1000.9, expires_at: 1600.5 });
  assert.equal(made.created_at, 1000);
  assert.equal(made.expires_at, 1600);
  const absent = normalizeMakeInvoiceResult({ ...reply, created_at: null });
  assert.equal("created_at" in absent, false);
  assert.equal("expires_at" in absent, false);
  // Text, a negative time and a time that is no number are still refused.
  for (const value of ["1000", "1000.9", -1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, true]) {
    assert.throws(
      () => normalizeMakeInvoiceResult({ ...reply, created_at: value }),
      /created_at must be a non-negative number of Unix seconds/,
      String(value),
    );
    assert.throws(
      () => normalizeMakeInvoiceResult({ ...reply, expires_at: value }),
      /expires_at must be a non-negative number of Unix seconds/,
      String(value),
    );
  }
  // An amount stays exact: a fraction of a millisatoshi is not rounded.
  assert.throws(
    () => normalizeMakeInvoiceResult({ ...reply, amount: 1000.5, created_at: 1000.9 }),
    /amount_msats must be an integer/,
  );
});

test("makeInvoice surfaces a malformed payment_hash as a named wallet error", async () => {
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => ({
        methods: ["get_info", "make_invoice", "list_transactions"],
        encryption: ["nip04"],
      }),
      makeInvoice: async () => ({
        invoice: "lnbc10n1malformedhash",
        payment_hash: "definitely-not-hex",
        amount: 1000,
      }),
    },
  });
  await assert.rejects(
    () => client.makeInvoice({ amount_msats: 1000n }),
    (error) => {
      assert.ok(error instanceof OpenReceiveError);
      assert.match(error.message, /payment_hash must be 64 hex characters/);
      return true;
    },
  );
});

test("concurrent first NWC calls share one client and one preflight", async () => {
  let factoryCalls = 0;
  let getInfoCalls = 0;
  const wallet = {
    getInfo: async () => {
      getInfoCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { methods: ["make_invoice", "list_transactions"] };
    },
    makeInvoice: async () => ({
      invoice: "lnbc10n1shared",
      payment_hash: "c".repeat(64),
      amount: 1000,
    }),
    close: async () => {},
  };
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    clientFactory: async () => {
      factoryCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return wallet;
    },
  });
  const [first, second] = await Promise.all([
    client.makeInvoice({ amount_msats: 1000n }),
    client.makeInvoice({ amount_msats: 2000n }),
  ]);
  assert.equal(first.payment_hash, "c".repeat(64));
  assert.equal(second.payment_hash, "c".repeat(64));
  assert.equal(factoryCalls, 1, "concurrent first calls must share one client");
  assert.equal(getInfoCalls, 1, "concurrent first calls must share one preflight");
});

test("close() waits for an in-flight client, closes it once, and rejects later calls", async () => {
  let closeCalls = 0;
  const wallet = {
    getInfo: async () => ({ methods: ["make_invoice", "list_transactions"] }),
    makeInvoice: async () => ({
      invoice: "lnbc10n1closed",
      payment_hash: "d".repeat(64),
      amount: 1000,
    }),
    close: async () => {
      closeCalls += 1;
    },
  };
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    clientFactory: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return wallet;
    },
  });
  // Start constructing the client, then close before the factory resolves: the
  // client that lands a moment later must still be closed, not leaked.
  const inFlight = client.makeInvoice({ amount_msats: 1000n }).catch(() => undefined);
  await client.close();
  assert.equal(closeCalls, 1, "close() must wait for the in-flight client and close it");
  await client.close();
  assert.equal(closeCalls, 1, "close() is idempotent");
  await assert.rejects(() => client.makeInvoice({ amount_msats: 1000n }), /closed/);
  await inFlight;
});

test("isSensitiveLogKey redacts swap_data and provider credentials", () => {
  for (const key of [
    "swap_data",
    "swapData",
    "SWAP_DATA",
    "key",
    "secret",
    "provider_token",
    "X-API-KEY",
    "X-API-SIGN",
    "preimage",
    "bolt11",
  ]) {
    assert.equal(isSensitiveLogKey(key), true, `${key} must be sensitive`);
  }
  for (const key of [
    "reference",
    "payment_hash",
    "amount",
    "provider",
    "preimage_present",
    "pair_key",
  ]) {
    assert.equal(isSensitiveLogKey(key), false, `${key} must stay loggable`);
  }
  const sanitized = sanitizeEvent({
    level: "info",
    event: "swap.created",
    message: "swap created",
    swap_data: { providerOrder: { provider_token: "sekrit" } },
    nested: { swapData: { version: 1 } },
  });
  assert.equal(sanitized.swap_data, "[REDACTED]");
  assert.equal(sanitized.nested.swapData, "[REDACTED]");
});

test("FixedFloat rate math stays exact at the bigint boundary", () => {
  const pair = {
    from: "USDTTRC",
    to: "BTCLN",
    in: "1",
    out: "1",
    amount: "1",
    minamount: "0.00001000",
    maxamount: "90072",
  };
  // MAX_SAFE_INTEGER msats: ceil(9007199254740991 / 1000) = 9007199254741 sats.
  assert.equal(
    quotePayAmountFromFixedFloatRate({ pair, invoiceAmountMsats: Number.MAX_SAFE_INTEGER }),
    "90071.99254741",
  );
  // maxamount maps to invoice msats above 2^53: the unsafe maximum is omitted
  // rather than reported as a rounded float, while the minimum stays exact.
  const limits = invoiceLimitsFromFixedFloatRate(pair);
  assert.equal(limits.maximum_invoice_amount_msats, undefined);
  assert.equal(limits.minimum_invoice_amount_msats, 1000_000);
  const inRange = invoiceLimitsFromFixedFloatRate({ ...pair, maxamount: "90071.99254740" });
  assert.equal(inRange.maximum_invoice_amount_msats, 9_007_199_254_740_000);
});
