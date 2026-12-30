import assert from "node:assert/strict";
import test from "node:test";

import { deriveStatus } from "../packages/js/browser/src/index.ts";

// deriveStatus() follows the server's transaction_state verdict. It never re-derives
// settlement from a timestamp: the settlement rule lives in @openreceive/core
// and is not duplicated in the browser.
test("status follows transaction_state and the expiry clock", () => {
  assert.equal(deriveStatus({ transaction_state: "settled" }), "settled");
  assert.equal(deriveStatus({ transaction_state: "failed" }), "failed");
  assert.equal(deriveStatus({ transaction_state: "expired" }), "expired");
  assert.equal(
    deriveStatus({ transaction_state: "pending", expires_at: 2_000 }, { now: 1_000 }),
    "pending",
  );
  assert.equal(
    deriveStatus({ transaction_state: "pending", expires_at: 2_000 }, { now: 2_000 }),
    "expired",
  );
  // A string expiry is read as seconds; an unreadable one leaves the invoice pending.
  assert.equal(
    deriveStatus({ transaction_state: "pending", expires_at: "2000" }, { now: 2_500 }),
    "expired",
  );
  assert.equal(
    deriveStatus({ transaction_state: "pending", expires_at: "soon" }, { now: 2_500 }),
    "pending",
  );
  assert.equal(deriveStatus({}, { now: 1 }), "pending");
});

// `now` is compared against `expires_at`, which is unix SECONDS. Passing
// `Date.now()` — the obvious guess — used to make every invoice read as
// permanently expired, with no error and no warning: the types said `number`
// and the mistake only showed up as a UI that would not render a payable
// invoice. It throws at the call that made it instead.
test("a milliseconds `now` is rejected instead of expiring everything", () => {
  const invoice = { transaction_state: "pending", expires_at: 2_000_000_000 };
  assert.throws(() => deriveStatus(invoice, { now: Date.now() }), {
    name: "RangeError",
    message: /SECONDS/,
  });
  // The correct value works, and so does the seconds clock the option defaults to.
  assert.equal(deriveStatus(invoice, { now: Math.floor(Date.now() / 1000) }), "pending");
  assert.equal(deriveStatus(invoice), "pending");
});

// The same unit applies to the swap panel's countdown, which measures
// provider_expires_at against `now`.
test("createSwapDisplayModel rejects a milliseconds `now` too", async () => {
  const { createSwapDisplayModel } = await import("../packages/js/browser/src/headless.ts");
  const invoice = {
    invoice_id: "a".repeat(64),
    rail: "swap",
    transaction_state: "pending",
    workflow_state: "invoice_created",
    swap: {
      provider: "lsc",
      pay_in_asset: "USDT_TRON",
      provider_state: "awaiting_deposit",
      provider_expires_at: 2_000_000_000,
      deposit_address: "TXyz",
      deposit_amount: "10.00",
    },
  };
  assert.throws(() => createSwapDisplayModel(invoice, { now: Date.now() }), {
    name: "RangeError",
  });
  assert.equal(createSwapDisplayModel(invoice, { now: 1_000_000_000 })?.payInAsset, "USDT_TRON");
});

// ---------------------------------------------------------------- refund-only
//
// A refund-only checkout sits on an order that is closed: paid through another
// attempt, cancelled, or expired. It may ask `swaps/status` and nothing else.
// On a paid order `payments/check` answers `paid`, and the status fetcher then
// puts that order's receipt over the refund screen.

const REFUND_HASH = "b".repeat(64);

function refundSwapBody(providerState) {
  return {
    payment_hash: REFUND_HASH,
    provider: "fixedfloat",
    pay_in_asset: "USDT_TRON",
    deposit_address: "TDepositAddress",
    deposit_amount: "10.50",
    provider_state: providerState,
    // A late deposit: the payment window closed before the coins arrived.
    provider_expires_at: Math.floor(Date.now() / 1000) - 3600,
    ...(providerState.startsWith("refund") ? { refund_reason: "late_deposit" } : {}),
  };
}

function jsonAnswer(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * A shop whose order is PAID: `payments/check` says so to anyone who asks.
 * `swaps/status` walks through `states` and stays on the last one.
 */
function paidShopWithSwap(states) {
  const requests = [];
  let statusCalls = 0;
  const fetch = async (input) => {
    const path = new URL(String(input), "http://shop.local").pathname;
    requests.push(path);
    if (path.endsWith("/swaps/status")) {
      const state = states[Math.min(statusCalls, states.length - 1)];
      statusCalls += 1;
      return state instanceof Response ? state.clone() : jsonAnswer(refundSwapBody(state));
    }
    if (path.endsWith("/payments/check")) {
      return jsonAnswer({ status: "paid", payment_hash: "c".repeat(64), paid_at: 1 });
    }
    throw new Error(`Unexpected request to ${path}`);
  };
  return { fetch, requests, count: (suffix) => requests.filter((p) => p.endsWith(suffix)).length };
}

/** Interval timers the test fires by hand, so a poll is a call, not a wait. */
function manualIntervals() {
  const timers = new Map();
  let nextId = 0;
  return {
    set: (callback, ms) => {
      nextId += 1;
      timers.set(nextId, { callback, ms });
      return nextId;
    },
    clear: (id) => {
      timers.delete(id);
    },
    active: () => [...timers.values()].map((timer) => timer.ms),
    async tick() {
      for (const timer of [...timers.values()]) timer.callback();
      // The poll is a request and a publish: let both finish.
      for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("a refund-only checkout never asks payments/check, and stops polling at refunded", async () => {
  const { createCheckoutController, openRefundOnlyCheckout } = await import(
    "../packages/js/browser/src/headless.ts"
  );
  const shop = paidShopWithSwap([
    "refund_required",
    "refund_required",
    "refund_pending",
    "refunded",
  ]);
  const snapshot = await openRefundOnlyCheckout({
    fetch: shop.fetch,
    prefix: "/pay",
    reference: "order-paid",
    paymentHash: REFUND_HASH,
  });
  assert.deepEqual(shop.requests, ["/pay/swaps/status"], "opening is one request");
  assert.equal(snapshot?.active?.swap?.provider_state, "refund_required");
  assert.equal(snapshot.reference, "order-paid");

  const intervals = manualIntervals();
  const states = [];
  const controller = createCheckoutController({
    snapshot,
    prefix: "/pay",
    fetch: shop.fetch,
    pollIntervalMs: 15_000,
    logger: false,
    setInterval: intervals.set,
    clearInterval: intervals.clear,
    onState: (state) => states.push(state),
  });
  controller.start();
  assert.deepEqual(intervals.active(), [15_000], "one timer: the poll, and no countdown");
  assert.equal(controller.getState().terminal, false, "a refund to request is watched");
  assert.equal(controller.getState().settled, false);

  await intervals.tick();
  assert.equal(controller.getState().swap.provider_state, "refund_required");
  await intervals.tick();
  assert.equal(controller.getState().swap.provider_state, "refund_pending");
  assert.equal(controller.getState().terminal, false, "a refund on its way is watched");
  await intervals.tick();
  assert.equal(controller.getState().swap.provider_state, "refunded");
  assert.equal(controller.getState().terminal, true);
  assert.deepEqual(intervals.active(), [], "the poll stops at refunded");

  await intervals.tick();
  assert.equal(shop.count("/swaps/status"), 4, "one to open, three polls, none after");
  assert.equal(shop.count("/payments/check"), 0, "the paid order's receipt is never asked for");
  assert.ok(
    states.every((state) => !state.settled && !state.paid),
    "nothing here reports a payment",
  );
  controller.stop();
});

test("a refund-only checkout opens on nothing unless a refund is owed, sent or done", async () => {
  const { openRefundOnlyCheckout } = await import("../packages/js/browser/src/headless.ts");
  const open = (fetch, overrides = {}) =>
    openRefundOnlyCheckout({
      fetch,
      prefix: "/pay",
      reference: "order-paid",
      paymentHash: REFUND_HASH,
      ...overrides,
    });

  for (const state of ["refund_required", "refund_pending", "refunded"]) {
    const shop = paidShopWithSwap([state]);
    const snapshot = await open(shop.fetch);
    assert.equal(snapshot?.active?.swap?.provider_state, state);
    assert.deepEqual(shop.requests, ["/pay/swaps/status"]);
  }
  for (const state of [
    "awaiting_deposit",
    "confirming",
    "exchanging",
    "completed",
    "expired",
    "attention",
    "failed",
    jsonAnswer({ code: "NOT_FOUND", message: "No such attempt." }, 404),
    jsonAnswer({ code: "FORBIDDEN", message: "Not yours." }, 403),
    jsonAnswer({ code: "INTERNAL", message: "unreachable", retryable: true }, 503),
  ]) {
    const shop = paidShopWithSwap([state]);
    assert.equal(await open(shop.fetch), null, `nothing for ${state.status ?? state}`);
    assert.deepEqual(shop.requests, ["/pay/swaps/status"], "and no second request");
  }

  // The network is down: still nothing, and nothing thrown.
  let attempts = 0;
  const offline = async () => {
    attempts += 1;
    throw new TypeError("Failed to fetch");
  };
  assert.equal(await open(offline), null);
  assert.equal(attempts, 1);

  // Without the order or the attempt there is nothing to ask about.
  const unused = paidShopWithSwap(["refund_required"]);
  assert.equal(await open(unused.fetch, { reference: "" }), null);
  assert.equal(await open(unused.fetch, { paymentHash: "" }), null);
  assert.deepEqual(unused.requests, []);
});
