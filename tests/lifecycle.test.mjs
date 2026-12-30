// P1/P2/P3: full-loop lifecycle tests. Real browser components (React and the custom
// element, both modes) run against the real HTTP handler, the real SQL repository on
// in-memory SQLite, and the testkit fake wallet + fake swap provider. The scenario the
// existing fixture tests could never cover: a payer selects USDT, the swap starts, the
// status poll re-keys onto the swap payment hash, the shadow invoice settles, and the
// settled event plus the paid panel reach the payer (H1/H2 regression coverage).
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://harness.local/" });

const assert = (await import("node:assert/strict")).default;
const test = (await import("node:test")).default;
const { createLifecycleStack, installFastTimers, until } = await import(
  "./helpers/lifecycle-harness.mjs"
);
// Imported after DOM registration: these packages touch window/document at class-definition time.
const React = (await import("react")).default;
const { createRoot } = await import("react-dom/client");
const { Checkout } = await import("../packages/js/react/src/index.ts");
const { prepareCheckout, requestCheckout } = await import("../packages/js/browser/src/index.ts");
const elements = await import("../packages/js/elements/src/index.ts");

// Kept and used: leaving the clamped timers installed after the suite leaks a patched
// global into every later file in the same process.
const restoreTimers = installFastTimers();
test.after(restoreTimers);
// Every test stubs globalThis.fetch with its stack's handler; restore the real
// fetch between tests so a stub never leaks past the test that installed it.
const originalFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});
elements.defineElements();

const TESTKIT_TRON_DEPOSIT_ADDRESS = "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb";
const PAID_PANEL_PATTERN = /Payment (complete|received)/;

/** Let `ticks` clamped poll intervals elapse (installFastTimers caps delays). */
async function settle(ticks) {
  for (let index = 0; index < ticks; index += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
}

function setInputValue(input, value) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function findRefundAddressInput(root) {
  return (
    [...root.querySelectorAll("input")].find(
      (el) =>
        el instanceof HTMLInputElement &&
        el.type !== "hidden" &&
        (el.name === "refund_address" ||
          el.hasAttribute("data-or-swap-refund-address") ||
          /refund address/i.test(el.placeholder)),
    ) ?? null
  );
}

async function createCheckoutViaHandler(stack, reference) {
  const response = await stack.fetchStub("/openreceive/checkouts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reference: reference }),
  });
  assert.equal(response.status, 201);
  return (await response.json()).checkout;
}

function elementSurface(mode) {
  return {
    name: `element-${mode}`,
    async mount(stack, reference) {
      const el = document.createElement("openreceive-checkout");
      let settledCount = 0;
      let terminal = false;
      el.addEventListener("openreceive-settled", () => {
        settledCount += 1;
      });
      // The watcher stops itself on a terminal state and announces it here, so tests
      // can wait for "polling stopped" instead of for a stretch of wall clock.
      el.addEventListener("openreceive-state", (event) => {
        if (event.detail?.state?.terminal === true) terminal = true;
      });
      if (mode === "snapshot") {
        const created = await createCheckoutViaHandler(stack, reference);
        el.setAttribute("invoice-id", created.payment_hash);
        el.setAttribute("invoice", created.bolt11);
        el.setAttribute("payment-hash", created.payment_hash);
        el.setAttribute("amount-msats", String(created.amount_msats));
        el.setAttribute("expires-at", String(created.expires_at));
      }
      el.setAttribute("reference", reference);
      if (mode === "snapshot") {
        // Snapshot mode opts into status polling by passing the mount prefix,
        // exactly like React snapshot mode.
        el.setAttribute("prefix", "/openreceive");
      }
      document.body.appendChild(el);
      const root = () => el.shadowRoot ?? el;
      return {
        root,
        settled: () => settledCount,
        terminal: () => terminal,
        text: () => root().textContent ?? "",
        html: () => root().innerHTML,
        bitcoinTile: () => root().querySelector('[data-or-method="bitcoin"]'),
        async selectUsdtTron() {
          const picker = await until(
            () => root().querySelector('[data-or-picker-select="swap:USDT"]'),
            { label: `${this.name} USDT picker` },
          );
          picker.click();
          const network = await until(
            () => root().querySelector('[data-or-swap-network-value="USDT_TRON"]'),
            { label: `${this.name} Tron network button` },
          );
          network.click();
          const cont = await until(() => root().querySelector("[data-or-picker-continue]"), {
            label: `${this.name} continue button`,
          });
          cont.click();
        },
        unmount() {
          el.remove();
        },
      };
    },
  };
}

function reactSurface(mode) {
  return {
    name: `react-${mode}`,
    async mount(stack, reference) {
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      let settledCount = 0;
      const onSettled = () => {
        settledCount += 1;
      };
      if (mode === "snapshot" || mode === "minted-snapshot") {
        // A snapshot host either prepared the amount or minted the invoice itself.
        const load = mode === "snapshot" ? prepareCheckout : requestCheckout;
        const snapshot = await load({ reference, prefix: "/openreceive", fetch: stack.fetchStub });
        root.render(
          React.createElement(Checkout, {
            checkout: snapshot,
            prefix: "/openreceive",
            onSettled,
          }),
        );
      } else {
        root.render(React.createElement(Checkout, { reference, onSettled }));
      }
      const findButton = (text) =>
        [...container.querySelectorAll("button")].find((button) =>
          button.textContent.replace(/\s+/g, " ").trim().startsWith(text),
        );
      return {
        root: () => container,
        settled: () => settledCount,
        text: () => container.textContent ?? "",
        html: () => container.innerHTML,
        bitcoinTile: () => findButton("Bitcoin"),
        async selectUsdtTron() {
          const picker = await until(() => findButton("USDT"), {
            label: `${this.name} USDT picker`,
          });
          picker.click();
          // startsWith, not "contains": the USDT TILE names the networks that
          // coin can arrive on, so "contains Tron" matches the tile itself.
          const network = await until(() => findButton("Tron"), {
            label: `${this.name} Tron network button`,
          });
          network.click();
          const cont = await until(() => findButton("Continue"), {
            label: `${this.name} continue button`,
          });
          cont.click();
        },
        unmount() {
          root.unmount();
          container.remove();
        },
      };
    },
  };
}

const SURFACES = [
  reactSurface("create"),
  reactSurface("snapshot"),
  elementSurface("create"),
  elementSurface("snapshot"),
];

// P2: the one parametrized lifecycle scenario, run identically across all four surfaces.
for (const surface of SURFACES) {
  test(`${surface.name}: USDT swap start re-keys polling and settlement reaches the payer`, async () => {
    const stack = await createLifecycleStack();
    globalThis.fetch = stack.fetchStub;
    stack.addOrder("order-1", 2000);
    const handle = await surface.mount(stack, "order-1");
    try {
      await handle.selectUsdtTron();

      // Swap started against the real handler and the deposit address reached the UI.
      await until(() => handle.html().includes(TESTKIT_TRON_DEPOSIT_ADDRESS), {
        label: `${surface.name} deposit address`,
      });
      const swapCreate = stack.requests.find(
        (entry) => entry.method === "POST" && entry.path === "/openreceive/swaps",
      );
      assert.equal(swapCreate?.status, 201);

      // The status poll must carry the swap's shadow-invoice hash (H1: snapshot modes
      // used to keep polling the stale pre-swap hash, or nothing at all).
      const swapHash = stack.wallet.listInvoices().at(-1)?.payment_hash;
      assert.ok(swapHash, "swap start must mint a shadow invoice in the wallet");
      await until(() => stack.checkCalls().some((call) => call.body?.payment_hash === swapHash), {
        label: `${surface.name} poll with swap payment_hash`,
      });

      // Settle the shadow invoice in the fake wallet; the poll settles the repository
      // row, runs the host's onPaid, and the settled event + paid panel reach the payer.
      stack.wallet.settleInvoice({ payment_hash: swapHash });
      await until(() => handle.settled() > 0, { label: `${surface.name} settled callback` });
      await until(() => PAID_PANEL_PATTERN.test(handle.text()), {
        label: `${surface.name} paid panel`,
      });
      assert.deepEqual(
        stack.settlements.map((settlement) => settlement.reference),
        ["order-1"],
      );
      const lastCheck = stack.checkCalls().at(-1);
      assert.equal(lastCheck.body?.payment_hash, swapHash);
    } finally {
      handle.unmount();
      await stack.close();
    }
  });
}

// Issue 122: paid on an earlier visit, then reopened where no attempt is remembered
// (another device). The checkout opens on the receipt, and nothing is minted.
for (const surface of [reactSurface("create"), elementSurface("create")]) {
  for (const hostPricesPaidOrders of [true, false]) {
    test(`${surface.name}: a reopened paid order shows its receipt (amountFor ${hostPricesPaidOrders ? "prices it" : "answers null"})`, async () => {
      const stack = await createLifecycleStack({
        noSwapProvider: true,
        ...(hostPricesPaidOrders ? {} : { nullPriceOncePaid: true }),
      });
      globalThis.fetch = stack.fetchStub;
      stack.addOrder("order-reopened", 2100);
      const { checkout } = await stack.postJson("/checkouts", { reference: "order-reopened" });
      stack.wallet.settleInvoice({ payment_hash: checkout.payment_hash });
      const handle = await surface.mount(stack, "order-reopened");
      try {
        await until(() => handle.settled() > 0, { label: `${surface.name} settled callback` });
        await until(() => PAID_PANEL_PATTERN.test(handle.text()), {
          label: `${surface.name} paid panel`,
        });
        assert.ok(!handle.bitcoinTile(), "the method chooser is gone");
        assert.ok(handle.root().querySelector('[role="alert"]') === null, "no error on the page");
        assert.equal(stack.wallet.listInvoices().length, 1, "nothing new was minted");
        assert.equal(stack.settlements.length, 1, "onPaid fired once");
      } finally {
        handle.unmount();
        await stack.close();
      }
    });
  }
}

for (const surface of [reactSurface("create"), elementSurface("create")]) {
  test(`${surface.name}: a reopened order paid by swap shows its receipt`, async () => {
    const stack = await createLifecycleStack();
    globalThis.fetch = stack.fetchStub;
    stack.addOrder("order-reopened-swap", 2000);
    await stack.postJson("/swaps", {
      reference: "order-reopened-swap",
      pay_in_asset: "USDT_TRON",
    });
    stack.wallet.settleInvoice({ payment_hash: stack.wallet.listInvoices().at(-1).payment_hash });
    const handle = await surface.mount(stack, "order-reopened-swap");
    try {
      await until(() => handle.settled() > 0, { label: `${surface.name} settled callback` });
      await until(() => PAID_PANEL_PATTERN.test(handle.text()), {
        label: `${surface.name} paid panel`,
      });
      const prepared = stack.requests.find((entry) => entry.path.endsWith("/checkouts/prepare"));
      assert.equal(prepared.responseBody.paid.rail, "swap");
      assert.equal(prepared.responseBody.paid.bolt11, undefined, "a swap's invoice stays private");
    } finally {
      handle.unmount();
      await stack.close();
    }
  });
}

test("a paid reference is refused before the host is asked for a price", async () => {
  const stack = await createLifecycleStack({ nullPriceOncePaid: true });
  globalThis.fetch = stack.fetchStub;
  stack.addOrder("order-paid", 2000);
  const { checkout } = await stack.postJson("/checkouts", { reference: "order-paid" });
  stack.wallet.settleInvoice({ payment_hash: checkout.payment_hash });
  const prepared = await stack.postJson("/checkouts/prepare", { reference: "order-paid" });
  assert.equal(prepared.paid.payment_hash, checkout.payment_hash);
  assert.equal(prepared.paid.rail, "lightning");
  assert.deepEqual(prepared.payment_methods, []);
  for (const [route, body] of [
    ["/checkouts", { reference: "order-paid" }],
    ["/swaps", { reference: "order-paid", pay_in_asset: "USDT_TRON" }],
  ]) {
    const refused = await stack.postJson(route, body);
    assert.equal(refused.code, "CONFLICT", route);
    assert.equal(refused.message, "This reference is already paid.");
  }
  assert.equal(stack.wallet.listInvoices().length, 1, "nothing new was minted");
  await stack.close();
});

// A shop with no swap provider: the picker gets no swap methods, so the whole page
// depends on the checkout finishing its load with nothing but Bitcoin to offer. The
// mint is the payer's click, never the page view (element-checkout-session: "Bitcoin
// selection mints later").
const NO_SWAP_SURFACES = [
  reactSurface("create"),
  reactSurface("minted-snapshot"),
  elementSurface("create"),
  elementSurface("snapshot"),
];

for (const surface of NO_SWAP_SURFACES) {
  test(`${surface.name}: no swap provider: the checkout loads, mints on the click and turns paid`, async () => {
    const stack = await createLifecycleStack({ noSwapProvider: true });
    globalThis.fetch = stack.fetchStub;
    stack.addOrder("order-no-swap", 2100);
    // Create mode asks for the amount first and mints on the click; the snapshot
    // surfaces are hosts that minted the invoice before rendering it.
    const hostMintedFirst = surface.name !== "react-create" && surface.name !== "element-create";
    const handle = await surface.mount(stack, "order-no-swap");
    const minted = () => stack.wallet.listInvoices().length;
    const qr = () => handle.root().querySelector("[data-openreceive-qr]");
    try {
      const tile = await until(() => handle.bitcoinTile() ?? (hostMintedFirst ? qr() : null), {
        label: `${surface.name} Bitcoin tile`,
      });
      await settle(4);
      assert.doesNotMatch(handle.text(), /Loading currencies/, "no stuck loading tile");
      assert.ok(handle.root().querySelector('[role="alert"]') === null, "no error on the page");
      assert.doesNotMatch(handle.text(), /USDT|USDC|Could not|failed/i);
      assert.equal(minted(), hostMintedFirst ? 1 : 0, "the page view mints nothing");
      if (!hostMintedFirst) {
        const prepared = stack.requests.find((entry) => entry.path.endsWith("/checkouts/prepare"));
        assert.equal(prepared?.status, 200);
        assert.deepEqual(prepared.responseBody.payment_methods, []);
      }

      if (tile !== qr()) tile.click();
      await until(qr, { label: `${surface.name} QR code` });
      assert.equal(minted(), 1, "one invoice, minted by the click");
      assert.ok(handle.root().querySelector('[role="alert"]') === null);

      const hash = stack.wallet.listInvoices().at(-1).payment_hash;
      stack.wallet.settleInvoice({ payment_hash: hash });
      await until(() => handle.settled() > 0, { label: `${surface.name} settled callback` });
      await until(() => PAID_PANEL_PATTERN.test(handle.text()), {
        label: `${surface.name} paid panel`,
      });
      assert.deepEqual(
        stack.settlements.map((settlement) => settlement.reference),
        ["order-no-swap"],
        "the paid hook fires exactly once",
      );
    } finally {
      handle.unmount();
      await stack.close();
    }
  });
}

// P3: reachability, not fixtures — every state below is REACHED by driving the real
// controller from wire responses, never injected as a pre-built render input.
for (const surface of [elementSurface("create"), reactSurface("create")]) {
  test(`${surface.name}: refund_required remains actionable after deposit expiry`, async () => {
    const stack = await createLifecycleStack();
    globalThis.fetch = stack.fetchStub;
    stack.addOrder("order-1", 2000);
    const handle = await surface.mount(stack, "order-1");
    try {
      await handle.selectUsdtTron();
      await until(() => handle.html().includes(TESTKIT_TRON_DEPOSIT_ADDRESS), {
        label: `${surface.name} deposit address`,
      });
      // Advance the browser past the displayed deposit deadline while the
      // trusted wallet still owns its longer Lightning lifetime.
      const realNow = Date.now;
      const depositExpiry = stack.requests.find((entry) => entry.path === "/openreceive/swaps")
        .responseBody.swap.provider_expires_at;
      Date.now = () => (depositExpiry + 1) * 1000;
      try {
        await until(() => !handle.html().includes(TESTKIT_TRON_DEPOSIT_ADDRESS), {
          label: "expired deposit instructions hidden",
        });
      } finally {
        Date.now = realNow;
      }
      stack.swapProvider.forceRefundRequired("USDT_TRON");
      await until(() => handle.text().includes("Refund needed"), {
        label: `${surface.name} refund panel`,
      });
      // The payer must get an actionable form, not just a label.
      const input = await until(() => findRefundAddressInput(handle.root()), {
        label: `${surface.name} refund address input`,
      });
      // Neither surface is mounted with `syncUrl` or `resumable`, so neither has
      // a URL the payer could come back to — and the copy says so instead of
      // telling them to bookmark a page that would not bring them back.
      assert.ok(handle.text().includes("Do not close this tab"));
      assert.ok(!handle.text().includes("Bookmark this page"));

      const refundAddress = TESTKIT_TRON_DEPOSIT_ADDRESS;
      setInputValue(input, refundAddress);
      const checksBefore = stack.checkCalls().length;
      await until(() => stack.checkCalls().length >= checksBefore + 2, {
        label: `${surface.name} polls after typing refund address`,
      });
      const still = findRefundAddressInput(handle.root());
      assert.ok(still instanceof HTMLInputElement);
      assert.equal(still.value, refundAddress);

      const review = [...handle.root().querySelectorAll("button")].find((button) =>
        (button.textContent ?? "").includes("Review refund address"),
      );
      assert.ok(review, `${surface.name} Review refund address button`);
      assert.equal(review.disabled, false);
      review.click();
      await until(() => (handle.text().includes("Confirm refund to") ? true : null), {
        label: `${surface.name} confirm refund address`,
      });
      assert.ok(handle.text().includes(refundAddress));
    } finally {
      handle.unmount();
      await stack.close();
    }
  });
}

test("element-create: live provider progress states reach the UI", async () => {
  const stack = await createLifecycleStack();
  globalThis.fetch = stack.fetchStub;
  stack.addOrder("order-1", 2000);
  const handle = await elementSurface("create").mount(stack, "order-1");
  try {
    await handle.selectUsdtTron();
    await until(() => handle.html().includes(TESTKIT_TRON_DEPOSIT_ADDRESS), {
      label: "deposit address",
    });
    // H2 regression: /swaps/status is polled live, so provider transitions appear.
    stack.swapProvider.script("USDT_TRON", ["confirming", "exchanging"]);
    await until(() => handle.text().includes("Confirming payment"), {
      label: "confirming state",
    });
    await until(() => handle.text().includes("Converting payment"), {
      label: "exchanging state",
    });
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test("element-create: completed refund stops provider reads and wallet finality stops payment reads", async () => {
  const stack = await createLifecycleStack();
  globalThis.fetch = stack.fetchStub;
  stack.addOrder("order-1", 2000);
  const handle = await elementSurface("create").mount(stack, "order-1");
  try {
    await handle.selectUsdtTron();
    await until(() => handle.html().includes(TESTKIT_TRON_DEPOSIT_ADDRESS), {
      label: "deposit address",
    });
    stack.swapProvider.script("USDT_TRON", ["refund_pending", "refunded"]);
    await until(() => handle.text().includes("Refund pending"), {
      label: "refund pending state",
    });
    // refund_pending is not terminal: polling must continue to see "refunded".
    await until(() => handle.text().includes("Refunded"), { label: "refunded state" });

    // A refund settles the provider workflow, but only the wallet/server can
    // close its pending Lightning attempt. Keep discovering historical finality.
    assert.equal(handle.terminal(), false);
    const providerReads = stack.requests.filter((entry) =>
      entry.path.endsWith("/swaps/status"),
    ).length;
    const paymentReads = stack.checkCalls().length;
    await until(() => stack.checkCalls().length > paymentReads);
    assert.equal(
      stack.requests.filter((entry) => entry.path.endsWith("/swaps/status")).length,
      providerReads,
    );
    stack.wallet.expireInvoice({ payment_hash: stack.wallet.listInvoices().at(-1).payment_hash });
    await until(() => handle.terminal(), { label: "terminal checkout state" });
    const requestsAfterRefund = stack.requests.length;
    await settle(10);
    assert.equal(
      stack.requests.length,
      requestsAfterRefund,
      `polling continued after the refund: ${stack.requests
        .slice(requestsAfterRefund)
        .map((entry) => entry.path)
        .join(", ")}`,
    );
    // The refund screen stays on the page; only the polling stops.
    assert.ok(handle.text().includes("Refunded"));
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test("element-create: the attention state reaches the UI", async () => {
  const stack = await createLifecycleStack();
  globalThis.fetch = stack.fetchStub;
  stack.addOrder("order-1", 2000);
  const handle = await elementSurface("create").mount(stack, "order-1");
  try {
    await handle.selectUsdtTron();
    await until(() => handle.html().includes(TESTKIT_TRON_DEPOSIT_ADDRESS), {
      label: "deposit address",
    });
    stack.swapProvider.forceAttention("USDT_TRON");
    await until(() => handle.text().includes("Needs attention"), {
      label: "attention state",
    });
  } finally {
    handle.unmount();
    await stack.close();
  }
});

// A wallet may report an invoice as failed while its clock still runs. That
// invoice can never be paid: the screen must stop offering it and lead the
// payer to a fresh one.
for (const surface of [elementSurface("create"), reactSurface("create")]) {
  test(`${surface.name}: an invoice the wallet reports failed ends in Start over and a fresh invoice`, async () => {
    const stack = await createLifecycleStack({ noSwapProvider: true });
    globalThis.fetch = stack.fetchStub;
    stack.addOrder("order-failed", 2100);
    const handle = await surface.mount(stack, "order-failed");
    const qr = () => handle.root().querySelector("[data-openreceive-qr]");
    const startOver = () =>
      [...handle.root().querySelectorAll("button")].find(
        (button) => button.textContent.trim() === "Start over",
      );
    // What is on the screen: the screen-reader announcer keeps its last words.
    const shown = () => {
      const copy = handle.root().cloneNode(true);
      for (const announcer of copy.querySelectorAll('[aria-atomic="true"]')) announcer.remove();
      return copy.textContent ?? "";
    };
    const lastCheckedHash = () => stack.checkCalls().at(-1)?.body?.payment_hash;
    try {
      (await until(() => handle.bitcoinTile(), { label: "Bitcoin tile" })).click();
      await until(qr, { label: "QR code" });
      const failed = stack.wallet.listInvoices().at(-1);
      assert.ok(
        failed.expires_at > Math.floor(Date.now() / 1000) + 60,
        "the invoice's own clock is still running",
      );
      stack.wallet.failInvoice({ payment_hash: failed.payment_hash });

      const button = await until(startOver, { label: "Start over on the failed invoice" });
      assert.match(shown(), /Invoice no longer valid/);
      assert.match(shown(), /Create a fresh invoice to keep going\./);
      assert.doesNotMatch(shown(), /Waiting for payment|Copy invoice|Invoice expires in/);
      assert.ok(qr() === null, "no QR code for an invoice that cannot be paid");
      assert.equal(stack.wallet.listInvoices().length, 1);
      // The wallet has spoken: the dead invoice is not asked about again.
      const checks = stack.checkCalls().length;
      await settle(8);
      assert.equal(stack.checkCalls().length, checks);

      button.click();
      (await until(() => handle.bitcoinTile(), { label: "method grid after Start over" })).click();
      await until(qr, { label: "QR code of the fresh invoice" });
      const invoices = stack.wallet.listInvoices();
      assert.equal(invoices.length, 2, "Start over minted a new invoice");
      const fresh = invoices.at(-1);
      assert.notEqual(fresh.payment_hash, failed.payment_hash);
      assert.match(shown(), /Waiting for payment/);
      await until(() => lastCheckedHash() === fresh.payment_hash, {
        label: "the fresh invoice is the one being watched",
      });

      stack.wallet.settleInvoice({ payment_hash: fresh.payment_hash });
      await until(() => PAID_PANEL_PATTERN.test(handle.text()), { label: "paid panel" });
      assert.deepEqual(
        stack.settlements.map((settlement) => settlement.reference),
        ["order-failed"],
      );
    } finally {
      handle.unmount();
      await stack.close();
    }
  });
}
