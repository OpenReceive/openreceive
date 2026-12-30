import assert from "node:assert/strict";
import test from "node:test";
import { memoryPaymentsDb } from "./helpers/factories.mjs";
import { until } from "./helpers/lifecycle-harness.mjs";
import { createOpenReceive } from "../packages/js/node/src/index.ts";
import {
  createHost,
  createHttpHandler,
  maybeReconcilePayments,
  reconcileIntervalSeconds,
  startReconciler,
} from "../packages/js/http/src/index.ts";
import {
  createTestkitReceiveClient,
  createTestkitSwapProvider,
} from "../packages/js/testkit/src/index.ts";

// End-to-end fixture over the REAL SQL repository (including the
// openreceive_meta gate) and a wallet whose list_transactions calls we count:
// the durable gate is the NWC budget, so every test here is really about how
// many wallet walks a burst of traffic is allowed to cost.
async function fixture() {
  const state = { now: 1_000 };
  const clock = () => state.now;
  const wallet = createTestkitReceiveClient({ now: clock });
  const walks = [];
  const listTransactions = wallet.listTransactions.bind(wallet);
  wallet.listTransactions = async (request) => {
    walks.push(request);
    return listTransactions(request);
  };
  const service = await createOpenReceive({ client: wallet, clock });
  const db = memoryPaymentsDb();
  const orders = new Map();
  const paid = [];
  const host = createHost({
    db,
    clock,
    amountFor: (reference) => orders.get(reference)?.amount ?? null,
    onPaid: async (settlement) => {
      paid.push(settlement);
    },
  });
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host,
    clock,
  });
  return { state, wallet, service, db, orders, paid, host, handler, walks };
}

function postJson(path, body) {
  return new Request(`http://test/openreceive${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("disabling HTTP scans still allows the worker to settle through the shared gate", async () => {
  const fix = await fixture();
  const checkout = await createCheckout(fix, "worker-only");
  fix.wallet.settleInvoice({ payment_hash: checkout.payment_hash }, { settled_at: 1005 });
  fix.state.now = 1010;
  const handler = createHttpHandler({
    service: fix.service,
    host: fix.host,
    authorize: () => true,
    clock: () => fix.state.now,
    opportunisticReconcile: false,
  });
  const body = { reference: "worker-only", payment_hash: checkout.payment_hash };
  assert.equal((await (await handler(postJson("/payments/check", body))).json()).status, "pending");
  assert.equal(fix.walks.length, 0);
  const worker = await startReconciler({
    service: fix.service,
    host: fix.host,
    clock: () => fix.state.now,
    pollIntervalMs: 250,
  });
  try {
    await until(() => fix.paid.length === 1, {
      timeoutMs: 2000,
      stepMs: 10,
      label: "worker settlement",
    });
    const calls = fix.walks.length;
    assert.equal(
      (await (await handler(postJson("/payments/check", body))).json()).status,
      "settled",
    );
    assert.equal(fix.walks.length, calls);
    assert.equal(
      (
        await maybeReconcilePayments({
          service: fix.service,
          host: fix.host,
          clock: () => fix.state.now,
        })
      ).reason,
      "no_pending",
    );
  } finally {
    worker.stop();
    await worker.done;
  }
});

async function createCheckout(fix, reference) {
  fix.orders.set(reference, { amount: { sats: 21 } });
  const response = await fix.handler(postJson("/checkouts", { reference: reference }));
  assert.equal(response.status, 201);
  return (await response.json()).checkout;
}

test("user A's abandoned checkout settles when user B's later call wins the gate", async () => {
  const fix = await fixture();
  const checkout = await createCheckout(fix, "order-a");
  // User A closes the tab; the wallet settles the invoice afterwards.
  fix.wallet.settleInvoice({ payment_hash: checkout.payment_hash }, { settled_at: 1_005 });
  fix.state.now = 1_010;

  // User B's unrelated checkout create runs the gated pass before its own work.
  await createCheckout(fix, "order-b");

  assert.equal(fix.paid.length, 1);
  assert.equal(fix.paid[0].reference, "order-a");
  const row = fix.db
    .prepare("SELECT status, paid_at FROM openreceive_payments WHERE reference = ?")
    .get("order-a");
  assert.equal(row.status, "settled");
  assert.equal(row.paid_at, 1_005);
});

test("an empty pending set makes no wallet call", async () => {
  const fix = await fixture();
  await createCheckout(fix, "order-empty");
  // The create minted an invoice (make_invoice) but the pass before it had
  // nothing pending: zero list_transactions walks.
  assert.equal(fix.walks.length, 0);
});

test("a second request inside the interval is gate_busy and costs no wallet walk", async () => {
  const fix = await fixture();
  const checkout = await createCheckout(fix, "order-a");
  fix.state.now = 1_010;

  const first = await fix.handler(
    postJson("/payments/check", { reference: "order-a", payment_hash: checkout.payment_hash }),
  );
  assert.equal(first.status, 200);
  const walksAfterFirst = fix.walks.length;
  assert.ok(walksAfterFirst >= 1 && walksAfterFirst <= 2, "the winner scans at most two walks");

  // Same instant (well inside the 2s interval): the loser serves the row.
  const second = await fix.handler(
    postJson("/payments/check", { reference: "order-a", payment_hash: checkout.payment_hash }),
  );
  assert.equal(second.status, 200);
  assert.equal(fix.walks.length, walksAfterFirst, "gate_busy must not touch the wallet");
  const body = await second.json();
  assert.equal(body.status, "pending");
  assert.equal(body.details, undefined);
});

test("a pass slower than the interval still shuts the gate for the next request", async () => {
  const fix = await fixture();
  const checkout = await createCheckout(fix, "order-a");
  fix.state.now = 1_010;
  // A slow relay: every history page costs 2 s, so the pass outlasts the 3 s interval.
  const walk = fix.wallet.listTransactions;
  fix.wallet.listTransactions = async (request) => {
    fix.state.now += 2;
    return walk(request);
  };
  const check = () =>
    fix.handler(
      postJson("/payments/check", { reference: "order-a", payment_hash: checkout.payment_hash }),
    );

  assert.equal((await check()).status, 200);
  const walksAfterFirst = fix.walks.length;
  assert.ok(fix.state.now - 1_010 > 3, "the pass took longer than the interval");

  // The browser's next request comes right after the slow pass ended.
  assert.equal((await check()).status, 200);
  assert.equal(fix.walks.length, walksAfterFirst, "the interval runs from the end of the pass");

  fix.state.now += 3;
  assert.equal((await check()).status, 200);
  assert.ok(fix.walks.length > walksAfterFirst, "the gate reopens a full interval later");
});

test("a new invoice is checked at its own pace, not the older invoices' slower one", async () => {
  const fix = await fixture();
  await createCheckout(fix, "order-abandoned");

  // Only the abandoned order is pending, ten minutes on: the next create's own
  // pass runs before its row exists and paces at 12 s.
  fix.state.now = 1_600;
  const checkout = await createCheckout(fix, "order-new");
  const walksAfterCreate = fix.walks.length;
  assert.ok(walksAfterCreate >= 1, "the create's pass scanned for the abandoned order");

  fix.wallet.settleInvoice({ payment_hash: checkout.payment_hash }, { settled_at: 1_602 });
  fix.state.now = 1_604;
  const answer = await fix.handler(
    postJson("/payments/check", { reference: "order-new", payment_hash: checkout.payment_hash }),
  );
  assert.equal(answer.status, 200);
  assert.ok(fix.walks.length > walksAfterCreate, "the 3 s pace applies once the new row exists");
  assert.equal((await answer.json()).status, "settled");
});

test("a throwing scan still returns user B's 200", async () => {
  const fix = await fixture();
  await createCheckout(fix, "order-a");
  fix.state.now = 1_010;
  fix.wallet.listTransactions = async () => {
    throw new Error("relay down");
  };

  fix.orders.set("order-b", { amount: { sats: 21 } });
  const response = await fix.handler(postJson("/checkouts", { reference: "order-b" }));
  assert.equal(response.status, 201);
});

test("two workers sharing one openreceive_meta run one scan per interval", async () => {
  const fix = await fixture();
  await createCheckout(fix, "order-a");
  fix.state.now = 1_010;

  // A second logical worker: its own repository over the SAME host database.
  const workerHost = createHost({
    db: fix.db,
    clock: () => fix.state.now,
    amountFor: (reference) => fix.orders.get(reference)?.amount ?? null,
    onPaid: async () => undefined,
  });

  const first = await maybeReconcilePayments({
    service: fix.service,
    host: workerHost,
    clock: () => fix.state.now,
  });
  assert.equal(first.reason, "ran");
  const second = await maybeReconcilePayments({
    service: fix.service,
    host: fix.host,
    clock: () => fix.state.now,
  });
  assert.equal(second.reason, "gate_busy");

  // After the interval (all pending invoices young: 2s), the gate reopens.
  fix.state.now = 1_013;
  const third = await maybeReconcilePayments({
    service: fix.service,
    host: fix.host,
    clock: () => fix.state.now,
  });
  assert.equal(third.reason, "ran");
});

test("a worker pass inside the gate interval never touches the wallet", async () => {
  const fix = await fixture();
  await createCheckout(fix, "order-a");
  fix.state.now = 1_010;

  // The web request path wins the gate first.
  const first = await maybeReconcilePayments({
    service: fix.service,
    host: fix.host,
    clock: () => fix.state.now,
  });
  assert.equal(first.reason, "ran");
  const walksAfterWeb = fix.walks.length;

  // The polling worker starts inside the interval: its passes are gate_busy.
  // Counted, not slept on — a fixed wall-clock sleep against a real 250ms
  // timer both costs that time on every run and couples the assertion to
  // scheduler timing.
  let busyPasses = 0;
  const claim = fix.host.payments.claimReconcileGate.bind(fix.host.payments);
  fix.host.payments.claimReconcileGate = async (input) => {
    const claimed = await claim(input);
    if (!claimed) busyPasses += 1;
    return claimed;
  };
  const reconciler = await startReconciler({
    service: fix.service,
    host: fix.host,
    pollIntervalMs: 250,
    clock: () => fix.state.now,
  });
  await until(() => busyPasses >= 2, {
    timeoutMs: 2_000,
    stepMs: 10,
    label: "two gate_busy worker passes",
  });
  assert.equal(fix.walks.length, walksAfterWeb, "worker + web must not double-scan");

  // Once the interval elapses, the worker wins the gate and scans.
  fix.state.now = 1_013;
  await until(() => fix.walks.length !== walksAfterWeb, {
    timeoutMs: 2_000,
    stepMs: 25,
    label: "the worker to scan after the interval",
  });

  reconciler.stop();
  await reconciler.done;
});

test("GET /rates never claims the reconcile gate or scans the wallet", async () => {
  const fix = await fixture();
  await createCheckout(fix, "order-a");
  fix.state.now = 1_010;
  let claims = 0;
  const claim = fix.host.payments.claimReconcileGate.bind(fix.host.payments);
  fix.host.payments.claimReconcileGate = (input) => {
    claims += 1;
    return claim(input);
  };
  const walksBefore = fix.walks.length;
  const handler = createHttpHandler({
    service: { ...fix.service, listRates: async () => ({ rates: [] }) },
    authorize: () => true,
    host: fix.host,
    clock: () => fix.state.now,
  });

  const response = await handler(new Request("http://test/openreceive/rates"));
  assert.equal(response.status, 200);
  assert.equal(claims, 0, "an unauthenticated rates fetch must not consume the scan budget");
  assert.equal(fix.walks.length, walksBefore);

  // A payment route on the same handler still triggers the gated pass.
  const checked = await fix.handler(postJson("/checkouts/prepare", { reference: "order-a" }));
  assert.equal(checked.status, 200);
  assert.equal(claims, 1);
});

test("payments/check with three pending orders costs one gate claim and two history views", async () => {
  const fix = await fixture();
  const checkout = await createCheckout(fix, "order-1");
  await createCheckout(fix, "order-2");
  await createCheckout(fix, "order-3");
  fix.wallet.settleInvoice({ payment_hash: checkout.payment_hash }, { settled_at: 1_005 });
  fix.state.now = 1_010;

  let claims = 0;
  const claim = fix.host.payments.claimReconcileGate.bind(fix.host.payments);
  fix.host.payments.claimReconcileGate = (input) => {
    claims += 1;
    return claim(input);
  };
  const walksBefore = fix.walks.length;

  const response = await fix.handler(
    postJson("/payments/check", { reference: "order-1", payment_hash: checkout.payment_hash }),
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "settled");
  assert.equal(body.paid_at, 1_005);
  assert.notEqual(body.details, undefined, "the gate winner serves details from the pass");

  assert.equal(claims, 1, "exactly one gate claim per request");
  const walkCount = fix.walks.length - walksBefore;
  assert.ok(walkCount <= 3, `three pending orders share one window: ${walkCount} walks`);
  // One shared time window: from = oldest created_at (1000) minus the 60s overlap.
  for (const request of fix.walks.slice(walksBefore)) {
    assert.equal(request.from, 940);
  }
});

test("payments/check under gate_busy serves the row; attention reads as pending on the wire", async () => {
  const fix = await fixture();
  const settled = await createCheckout(fix, "order-settled");
  const stuck = await createCheckout(fix, "order-stuck");
  fix.db
    .prepare(
      "UPDATE openreceive_payments SET status = 'settled', paid_at = ? WHERE payment_hash = ?",
    )
    .run(1_005, settled.payment_hash);
  fix.db
    .prepare("UPDATE openreceive_payments SET status = 'attention' WHERE payment_hash = ?")
    .run(stuck.payment_hash);
  // order-stuck stays reconcilable? No: attention is terminal — make one more
  // pending order so the pass has work, then hold the gate so requests lose it.
  await createCheckout(fix, "order-pending");
  fix.state.now = 1_010;
  assert.equal(
    typeof (await fix.host.payments.claimReconcileGate({ now: 1_010, intervalSeconds: 2 })).token,
    "string",
  );

  const settledResponse = await fix.handler(
    postJson("/payments/check", { reference: "order-settled", payment_hash: settled.payment_hash }),
  );
  assert.equal(settledResponse.status, 200);
  const settledBody = await settledResponse.json();
  assert.equal(settledBody.status, "settled");
  assert.equal(settledBody.paid_at, 1_005);
  assert.equal(settledBody.details, undefined, "the row path omits details");

  const stuckResponse = await fix.handler(
    postJson("/payments/check", { reference: "order-stuck", payment_hash: stuck.payment_hash }),
  );
  assert.equal(stuckResponse.status, 200);
  const stuckBody = await stuckResponse.json();
  assert.equal(stuckBody.status, "pending", "attention is operator state, not payer information");
  assert.equal(stuckBody.paid_at, undefined);
  assert.equal(stuckBody.details, undefined);
});

test("a pass exceeding the scan timeout is a failed scan and the gate stays claimed", async () => {
  const fix = await fixture();
  await createCheckout(fix, "order-a");
  fix.state.now = 1_010;
  fix.wallet.listTransactions = () => new Promise(() => undefined);

  const warnings = [];
  const result = await maybeReconcilePayments({
    service: fix.service,
    host: fix.host,
    clock: () => fix.state.now,
    scanTimeoutMs: 50,
    onError: (error) => warnings.push(error),
  });
  assert.equal(result.reason, "scan_failed");
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0]), /deadline passed before the wallet answered/);
  // claimed_at stays: no stampede while the wallet is broken.
  assert.equal(
    await fix.host.payments.claimReconcileGate({ now: fix.state.now, intervalSeconds: 2 }),
    null,
  );
});

test("the default failure sink redacts secrets instead of printing raw error text", async () => {
  const fix = await fixture();
  await createCheckout(fix, "order-a");
  fix.state.now = 1_010;
  const leaked = "nostr+walletconnect://abc?relay=wss://relay.test&secret=deadbeefcafe";
  fix.wallet.listTransactions = async () => {
    throw new Error(`relay rejected ${leaked}`);
  };

  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    // No onError: this is the DEFAULT sink, the one a host never configures.
    const result = await maybeReconcilePayments({
      service: fix.service,
      host: fix.host,
      clock: () => fix.state.now,
    });
    assert.equal(result.reason, "scan_failed");
  } finally {
    console.warn = original;
  }

  const line = warnings.join("\n");
  assert.match(line, /opportunistic reconcile failed/);
  assert.doesNotMatch(line, /nostr\+walletconnect/);
  assert.doesNotMatch(line, /deadbeefcafe/);
  assert.match(line, /\[REDACTED_NWC\]/);
});

test("a custom repository without claimReconcileGate fails construction unless disabled", async () => {
  const service = await createOpenReceive({
    client: createTestkitReceiveClient({ now: () => 1_000 }),
    clock: () => 1_000,
  });
  const gateLessHost = {
    resolveCheckout: () => ({ amount: { sats: 1 } }),
    onCheckoutCreated: () => undefined,
    onPaid: async () => undefined,
    payments: {
      listForReference: async () => [],
      commitAttempt: () => undefined,
      listReconcilableAttempts: async () => [],
      recordReconciliation: async () => undefined,
    },
  };
  assert.throws(
    () => createHttpHandler({ service, authorize: () => true, host: gateLessHost }),
    /claimReconcileGate/,
  );
  const handler = createHttpHandler({
    service,
    authorize: () => true,
    host: gateLessHost,
    opportunisticReconcile: false,
  });
  assert.equal(typeof handler, "function");
});

test("the gate interval stretches with pending-invoice age", () => {
  const attempt = (createdAt) => ({ paymentHash: "ab".repeat(32), createdAt, expiresAt: 99_999 });
  assert.equal(reconcileIntervalSeconds([attempt(990)], 1_000), 3);
  assert.equal(reconcileIntervalSeconds([attempt(750)], 1_000), 6);
  assert.equal(reconcileIntervalSeconds([attempt(100)], 1_000), 12);
  // The youngest pending invoice drives the pace.
  assert.equal(reconcileIntervalSeconds([attempt(100), attempt(990)], 1_000), 3);
  // A configured floor can only slow it down, never beat the 3s minimum.
  assert.equal(reconcileIntervalSeconds([attempt(990)], 1_000, 5), 5);
  assert.equal(reconcileIntervalSeconds([attempt(990)], 1_000, 1), 3);
  // An empty pending set — the natural input from a host driving the gate —
  // is the floor, never Infinity.
  assert.equal(reconcileIntervalSeconds([], 1_000), 3);
  assert.equal(reconcileIntervalSeconds([], 1_000, 5), 5);
});

test("a failed settlement transaction's cause reaches the default log, redacted", async () => {
  const { warnFailure } = await import("../packages/js/http/src/host-payments.ts");
  const inner = new AggregateError(
    [new Error('invalid input syntax for type timestamp with time zone: "1762571234"')],
    'reconciliation failed for 1 of 1 checks: invalid input syntax for type timestamp with time zone: "1762571234"',
  );
  const leaked = new Error(
    "relay rejected nostr+walletconnect://abc?relay=wss://relay.test&secret=deadbeefcafe",
  );
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    warnFailure(
      "payment.reconcile.opportunistic.failed",
      "opportunistic reconcile failed (will retry)",
      new AggregateError(
        [inner, leaked, new Error("third"), new Error("fourth")],
        "One or more settlement transactions failed; pending attempts will be retried.",
      ),
    );
  } finally {
    console.warn = original;
  }
  const line = warnings.join("\n");
  assert.match(
    line,
    /settlement transactions failed.*Cause: reconciliation failed for 1 of 1 checks: invalid input syntax for type timestamp/,
  );
  assert.match(line, /\(and 1 more\)/);
  assert.doesNotMatch(line, /deadbeefcafe/);
});

// One unreadable row failed the whole pass, on every pass: while it stayed
// pending, no payment of any order was found.
test("a pass still settles the other orders when one pending row cannot be read", async () => {
  const fix = await fixture();
  const broken = await createCheckout(fix, "order-broken");
  const paid = await createCheckout(fix, "order-paid");
  fix.db
    .prepare("UPDATE openreceive_payments SET checkout_data = ? WHERE payment_hash = ?")
    .run("{not json", broken.payment_hash);
  fix.wallet.settleInvoice({ payment_hash: paid.payment_hash }, { settled_at: 1_005 });
  fix.state.now = 1_020;
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  let result;
  try {
    result = await maybeReconcilePayments({
      service: fix.service,
      host: fix.host,
      clock: () => fix.state.now,
    });
  } finally {
    console.warn = original;
  }
  assert.equal(result.reason, "ran", warnings.join("\n"));
  assert.deepEqual(
    fix.paid.map((settlement) => settlement.paymentHash),
    [paid.payment_hash],
  );
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0], new RegExp(`passed over.*checkout_data.*${broken.payment_hash}`));
});

// The Go engine's TestAPaidInvoiceIsFoundWhenTheWalletsClockRunsAhead. The
// walk before a new invoice or swap ran to the host's "now" plus 60 s. With the
// wallet's clock three minutes ahead, the paid invoice was listed after that
// end, the walk called it absent, and the paid order was handed a swap.
for (const comesBackAfter of [30, 70]) {
  test(`a paid invoice is found when the wallet's clock runs ahead (payer back after ${comesBackAfter} s)`, async () => {
    const state = { now: 1_000 };
    const clock = () => state.now;
    const wallet = createTestkitReceiveClient({ now: () => state.now + 180 });
    const provider = createTestkitSwapProvider({ now: clock });
    const service = await createOpenReceive({ client: wallet, swap: { provider }, clock });
    const paid = [];
    const host = createHost({
      db: memoryPaymentsDb(),
      clock,
      amountFor: () => ({ sats: 20_000 }),
      onPaid: async (settlement) => {
        paid.push(settlement.paymentHash);
      },
    });
    const handler = createHttpHandler({ service, authorize: () => true, host, clock });

    const created = await handler(postJson("/checkouts", { reference: "order" }));
    assert.equal(created.status, 201);
    const { checkout } = await created.json();
    assert.equal(checkout.created_at, 1_180, "the invoice is timed by the wallet");
    state.now += 20;
    wallet.settleInvoice({ payment_hash: checkout.payment_hash });
    state.now = 1_000 + comesBackAfter;
    // The payer comes back before any scan and picks another way to pay: the
    // scan at the top of the request finds the gate closed.
    assert.ok(await host.payments.claimReconcileGate({ now: state.now, intervalSeconds: 3 }));

    const swap = await handler(
      postJson("/swaps", { reference: "order", pay_in_asset: "USDT_TRON" }),
    );
    assert.equal(swap.status, 409, JSON.stringify(await swap.clone().json()));
    assert.equal((await swap.json()).message, "This reference is already paid.");
    assert.deepEqual(paid, [checkout.payment_hash]);
    assert.equal(provider.createCalls, 0, "no swap order for a paid order");
    const invoices = await wallet.listTransactions({ type: "incoming", unpaid: true, limit: 20 });
    assert.equal(invoices.transactions.length, 1, "no second invoice for a paid order");
  });
}
