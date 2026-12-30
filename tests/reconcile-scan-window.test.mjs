import assert from "node:assert/strict";
import test from "node:test";
import { memoryPaymentsDb } from "./helpers/factories.mjs";
import {
  OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS,
  createPaymentScanWindow,
  reconcilePaymentAttempts,
} from "../packages/js/core/src/index.ts";
import { createHost, reconcileHostPayments } from "../packages/js/http/src/index.ts";

const PAGE = 20;
// Ordered hashes: index 0 < index 1 < ... as hex strings, so scan-window
// assertions can name a position in the wallet's history. This is NOT the
// shared `hash()` in ./helpers/factories.mjs, which is the unordered repeat
// form; the two are not interchangeable.
const orderedHash = (value) => value.toString(16).padStart(64, "0");

/** A wallet whose history is `count` incoming rows, newest last, plus extras. */
function walletWith(transactions) {
  const requests = [];
  return {
    requests,
    client: {
      async listTransactions(request) {
        requests.push(request);
        const offset = request.offset ?? 0;
        const limit = request.limit ?? transactions.length;
        return { transactions: transactions.slice(offset, offset + limit) };
      },
    },
  };
}

function settledRow(paymentHash, createdAt) {
  return {
    type: "incoming",
    payment_hash: paymentHash,
    created_at: createdAt,
    state: "settled",
    settled_at: createdAt + 1,
  };
}

function pendingRow(paymentHash, createdAt) {
  return { type: "incoming", payment_hash: paymentHash, created_at: createdAt, state: "pending" };
}

test("a page-capped walk decides nothing instead of reporting not_found", async () => {
  const target = orderedHash(0xbeef);
  // A full first page of unrelated rows, with the match only on page two.
  const history = [
    ...Array.from({ length: PAGE }, (_, index) => pendingRow(orderedHash(index + 1), 100 + index)),
    settledRow(target, 150),
  ];
  const wallet = walletWith(history);

  const capped = await reconcilePaymentAttempts({
    client: wallet.client,
    attempts: [{ paymentHash: target, createdAt: 150 }],
    clock: () => 1_000,
    maxPages: 1,
  });
  assert.deepEqual(capped, [], "a truncated walk must not claim the invoice is absent");

  // The same scan without the cap reaches page two and settles it.
  const complete = await reconcilePaymentAttempts({
    client: walletWith(history).client,
    attempts: [{ paymentHash: target, createdAt: 150 }],
    clock: () => 1_000,
  });
  assert.equal(complete.length, 1);
  assert.equal(complete[0].status, "settled");
});

test("a truncated pass leaves an expired attempt pending instead of closing it", async () => {
  // The attempt expired long before the scan (1_000 > 50 + the 900s grace), so
  // a genuine not_found here would close it as expired. The wallet holds the
  // settlement on page two, out of reach of a one-page walk.
  const now = 1_000;
  const paymentHash = orderedHash(0xbeef);
  const history = [
    ...Array.from({ length: PAGE }, (_, index) => pendingRow(orderedHash(index + 1), 10 + index)),
    settledRow(paymentHash, 45),
  ];
  const wallet = walletWith(history);
  const db = memoryPaymentsDb();
  const settled = [];
  const host = createHost({
    db,
    clock: () => now,
    amountFor: () => ({ sats: 1 }),
    onPaid: async (settlement) => settled.push(settlement.paymentHash),
  });
  await host.onCheckoutCreated({
    reference: "order-truncated",
    paymentHash,
    checkout: {
      reference: "order-truncated",
      paymentHash,
      bolt11: "lnbc-truncated",
      amountMsats: 1_000,
      createdAt: 40,
      expiresAt: 50,
      fiatQuote: null,
    },
  });

  const service = {
    reconcilePayments: (input) =>
      reconcilePaymentAttempts({
        client: wallet.client,
        attempts: input.attempts,
        clock: () => now,
        maxPages: 1,
      }),
  };
  await reconcileHostPayments({ service, host, clock: () => now });

  const row = (await host.payments.listForReference("order-truncated"))[0];
  assert.equal(row.status, "pending", "a capped scan must never close a possibly-paid attempt");
  assert.equal(row.statusReason, null);
  assert.deepEqual(settled, []);

  // The next pass, with pages to spare, finds the settlement and delivers it.
  const complete = {
    reconcilePayments: (input) =>
      reconcilePaymentAttempts({
        client: walletWith(history).client,
        attempts: input.attempts,
        clock: () => now,
      }),
  };
  await reconcileHostPayments({ service: complete, host, clock: () => now });
  assert.deepEqual(settled, [paymentHash]);
  assert.equal((await host.payments.listForReference("order-truncated"))[0].status, "settled");
});

test("the walk stops once every expected hash is accounted for", async () => {
  const target = orderedHash(1);
  const history = [
    settledRow(target, 100),
    ...Array.from({ length: PAGE * 3 }, (_, index) =>
      pendingRow(orderedHash(index + 2), 101 + index),
    ),
  ];
  const wallet = walletWith(history);

  const checks = await reconcilePaymentAttempts({
    client: wallet.client,
    attempts: [{ paymentHash: target, createdAt: 100 }],
    clock: () => 1_000,
  });
  assert.equal(checks[0].status, "settled");
  assert.equal(wallet.requests.length, 1, "a satisfied walk must not keep paging");
});

test("a wallet that ignores offset is stopped instead of paged to the cap", async () => {
  const page = Array.from({ length: PAGE }, (_, index) =>
    pendingRow(orderedHash(index + 1), 100 + index),
  );
  const requests = [];
  const client = {
    async listTransactions(request) {
      requests.push(request);
      // Broken wallet: the same full page for every offset.
      return { transactions: page };
    },
  };

  const checks = await reconcilePaymentAttempts({
    client,
    attempts: [{ paymentHash: orderedHash(0xbeef), createdAt: 100 }],
    clock: () => 1_000,
    maxPages: 500,
  });
  // Two walks (default, then the inclusive unpaid view), each stopping as soon
  // as the wallet repeats itself rather than walking 500 identical pages.
  assert.ok(requests.length <= 6, `repeated pages must end the walk: ${requests.length}`);
  assert.deepEqual(checks, [], "a walk that never advanced proves nothing");
});

// The Go engine's TestWalkEndsByTheWalletsClock. The walk ran to the host's
// "now" plus 60 s: with a wallet clock further ahead than that, a paid invoice
// was listed after the walk's end, read as absent, and a second invoice was
// made for a paid order.
test("the walk ends by the wallet's clock, never the host's", async () => {
  const paymentHash = orderedHash(0xaa);
  const createdAt = 10_000; // by the wallet's clock, three minutes ahead of the host's
  const paidAt = createdAt + 20;
  const hostNow = createdAt - 180 + 30;
  const requests = [];
  // The wallet lists a payment at the time it was paid, as Alby Hub does.
  const client = {
    async listTransactions(request) {
      requests.push(request);
      const visible =
        (request.offset ?? 0) === 0 &&
        paidAt >= (request.from ?? 0) &&
        paidAt <= (request.until ?? Infinity);
      const row = { ...settledRow(paymentHash, createdAt), settled_at: paidAt };
      return { transactions: visible ? [row] : [] };
    },
  };

  const timed = await reconcilePaymentAttempts({
    client,
    attempts: [{ paymentHash, createdAt, createdAtSource: "wallet", expiresAt: createdAt + 600 }],
    clock: () => hostNow,
  });
  assert.equal(timed[0]?.status, "settled", "a payment the wallet lists after the host's time");
  assert.equal(requests[0].from, createdAt - 60);
  assert.equal(requests[0].until, createdAt + 600 + OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS);

  // The window ends where the LAST attempt may be closed.
  requests.length = 0;
  await reconcilePaymentAttempts({
    client,
    attempts: [
      { paymentHash, createdAt, createdAtSource: "wallet", expiresAt: createdAt + 600 },
      {
        paymentHash: orderedHash(0xab),
        createdAt: createdAt + 5,
        createdAtSource: "wallet",
        expiresAt: createdAt + 3_600,
      },
    ],
    clock: () => hostNow,
  });
  assert.equal(requests[0].until, createdAt + 3_600 + OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS);

  // An invoice the host timed has no end the wallet gave: the walk has none.
  // One host-timed attempt among wallet-timed ones opens the whole walk.
  for (const attempts of [
    [{ paymentHash, createdAt: hostNow - 30, createdAtSource: "host", expiresAt: hostNow + 570 }],
    [{ paymentHash, createdAt: hostNow - 30 }],
    [
      { paymentHash, createdAt, createdAtSource: "wallet", expiresAt: createdAt + 600 },
      { paymentHash: orderedHash(0xab), createdAt: hostNow, expiresAt: hostNow + 600 },
    ],
  ]) {
    requests.length = 0;
    const hosted = await reconcilePaymentAttempts({ client, attempts, clock: () => hostNow });
    assert.equal(hosted[0]?.status, "settled");
    assert.ok(requests.length > 0);
    for (const request of requests) assert.equal(request.until, undefined);
  }

  // An explicit `until` still wins.
  requests.length = 0;
  await reconcilePaymentAttempts({
    client,
    attempts: [{ paymentHash, createdAt, createdAtSource: "wallet", expiresAt: createdAt + 600 }],
    clock: () => hostNow,
    until: 20_000,
  });
  assert.equal(requests[0].until, 20_000);
});

// The scheduled window and the walk before a new invoice end at the same place.
test("the scheduled window and the walk share one end", async () => {
  const paymentHash = orderedHash(0xaa);
  const requests = [];
  const client = {
    async listTransactions(request) {
      requests.push(request);
      return { transactions: [] };
    },
  };
  for (const source of ["wallet", "host"]) {
    requests.length = 0;
    const window = createPaymentScanWindow(
      [
        {
          payment_hash: paymentHash,
          created_at: 10_000,
          expires_at: 10_600,
          created_at_source: source,
        },
      ],
      9_850,
    );
    await reconcilePaymentAttempts({
      client,
      attempts: [{ paymentHash, createdAt: 10_000, createdAtSource: source, expiresAt: 10_600 }],
      clock: () => 9_850,
    });
    assert.equal(requests[0].until, window.until, source);
  }
});
