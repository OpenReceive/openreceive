// Custom-element lifecycle regressions (M33/L21/M34): one mint per Bitcoin
// selection, order swaps that land mid-prepare, self-written attributes that must
// not re-enter the element, stale QR encodes, and the shared stylesheet.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

process.env.LOG_LEVEL ??= "error";
GlobalRegistrator.register({ url: "http://elements.local/" });

const assert = (await import("node:assert/strict")).default;
const test = (await import("node:test")).default;
// Imported after DOM registration: the package touches window/document when the
// element classes are defined.
const { defineElements } = await import("../packages/js/elements/src/index.ts");
const { until } = await import("./helpers/lifecycle-harness.mjs");

/**
 * This file's `until` defaults (4s, 5ms) over the shared helper — the three
 * copies of this loop that used to live in the DOM-lifecycle tests differed
 * only in those two numbers.
 */
const untilLocal = (predicate, options = {}) =>
  until(predicate, { timeoutMs: 4000, stepMs: 5, ...options });

const qrRequests = [];
const qrEncoder = {
  toString(payload) {
    return new Promise((resolve) => {
      qrRequests.push({ payload, resolve });
    });
  },
};

defineElements({ qrEncoder, logger: false });

// Every test stubs globalThis.fetch; restore the real one so the stub cannot
// leak into other files sharing this process.
const originalFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Let queued microtasks and timers settle. */
async function flush(times = 6) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}

/** A route handler's error answer: the engine's JSON error body under a non-2xx status. */
class ErrorAnswer {
  constructor(status, body) {
    this.status = status;
    this.body = body;
  }
}

/** The swap provider outage every engine answers with: payer text, kept as sent. */
const PROVIDER_UNREACHABLE = new ErrorAnswer(503, {
  code: "INTERNAL",
  message: "The swap provider is temporarily unreachable. Please try again shortly.",
  retryable: true,
});

/**
 * Fetch stub recording every call. `routes` maps a path suffix to a handler that
 * returns a body (or a promise of one, for deliberately slow endpoints), or an
 * {@link ErrorAnswer} for a server's refusal.
 */
function createFetchStub(routes) {
  const calls = [];
  const fetchStub = async (input, init) => {
    const url = String(input);
    const body = init?.body === undefined ? undefined : JSON.parse(init.body);
    const path = new URL(url, "http://elements.local").pathname;
    calls.push({ path, body });
    const handler = Object.entries(routes).find(([suffix]) => path.endsWith(suffix))?.[1];
    if (handler === undefined) throw new Error(`Unexpected request to ${path}`);
    const answer = await handler(body);
    return answer instanceof ErrorAnswer
      ? jsonResponse(answer.body, answer.status)
      : jsonResponse(answer);
  };
  fetchStub.calls = calls;
  fetchStub.pathCount = (suffix) => calls.filter((call) => call.path.endsWith(suffix)).length;
  return fetchStub;
}

function prepareBody(reference, amountMsats) {
  return {
    reference: reference,
    amount_msats: amountMsats,
    payment_methods: [],
  };
}

function checkoutBody(reference, amountMsats, paymentHash) {
  return {
    checkout: {
      reference: reference,
      payment_hash: paymentHash,
      bolt11: `lnbc-${paymentHash}`,
      amount_msats: amountMsats,
      expires_at: Math.floor(Date.now() / 1000) + 900,
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function mount(attributes) {
  const element = document.createElement("openreceive-checkout");
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  document.body.appendChild(element);
  return element;
}

/**
 * A coin tile: `swap:SOL`, `swap:USDT`. A tile only SELECTS. It opens the
 * coin's review step (the amount, and Continue) and starts nothing.
 */
function coinTile(element, label) {
  return untilLocal(
    () => element.shadowRoot?.querySelector(`[data-or-picker-select="swap:${label}"]`),
    { label: `${label} tile` },
  );
}

/** A network button inside an open multi-network coin. */
function networkButton(element, payInAsset) {
  return untilLocal(
    () => element.shadowRoot?.querySelector(`[data-or-swap-network-value="${payInAsset}"]`),
    { label: `${payInAsset} network button` },
  );
}

/** Continue, enabled for this asset: the one picker control that starts a swap. */
function continueButton(element, payInAsset) {
  return untilLocal(
    () =>
      element.shadowRoot?.querySelector(
        `[data-or-picker-continue][data-or-swap-start="${payInAsset}"]`,
      ),
    { label: `Continue for ${payInAsset}` },
  );
}

/** The payer's whole way into a one-network coin: its tile, then Continue. */
async function payWithCoin(element, label, payInAsset) {
  (await coinTile(element, label)).click();
  const button = await continueButton(element, payInAsset);
  button.click();
  return button;
}

/** The amount line beside Continue, as the payer reads it. */
function estimateText(element) {
  return element.shadowRoot?.querySelector('[part="method-estimate"]')?.textContent.trim() ?? "";
}

test("double-clicking Bitcoin mints exactly one Lightning invoice", async () => {
  const mint = deferred();
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-1", 21_000),
    "/checkouts": () => mint.promise,
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-1", prefix: "/openreceive" });

  try {
    const bitcoin = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'),
      { label: "Bitcoin method tile" },
    );
    // A real double-click delivers both events to the same node before any
    // re-render can swap it out.
    bitcoin.click();
    bitcoin.click();
    await flush(2);
    assert.equal(
      fetchStub.pathCount("/checkouts"),
      1,
      "a second Bitcoin click must not POST a second checkout",
    );
    const loading = element.shadowRoot.querySelector('[role="status"]');
    assert.match(loading?.textContent ?? "", /Preparing payment/);
    assert.ok(loading.querySelector('[part="spinner"]'));
    assert.equal(loading.getAttribute("aria-live"), "polite");
    assert.ok(element.shadowRoot.querySelector('[part="payment-layout"]') === null);

    mint.resolve(checkoutBody("order-1", 21_000, "a".repeat(64)));
    await untilLocal(() => element.getAttribute("invoice") !== null, { label: "minted invoice" });
    await untilLocal(() => element.shadowRoot.querySelector('[part="copy"]'), {
      label: "payable invoice",
    });
    assert.doesNotMatch(element.shadowRoot.textContent, /Preparing payment/);
    assert.match(element.shadowRoot.textContent, /Waiting for payment/);
    assert.equal(fetchStub.pathCount("/checkouts"), 1);
    assert.doesNotMatch(element.shadowRoot?.innerHTML ?? "", /Could not create the Lightning/);
  } finally {
    element.remove();
  }
});

test("a failed Lightning mint clears the loading status and lets the payer retry", async () => {
  const mint = deferred();
  let failMint = true;
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-retry-ln", 21_000),
    "/checkouts": async () => {
      if (failMint) {
        await mint.promise;
        throw new Error("Could not create the Lightning invoice. Please try again.");
      }
      return checkoutBody("order-retry-ln", 21_000, "b".repeat(64));
    },
    "/payments/check": () => ({ status: "pending" }),
  });
  const element = mount({ reference: "order-retry-ln", prefix: "/openreceive" });
  try {
    (
      await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'))
    ).click();
    assert.match(element.shadowRoot.textContent, /Preparing payment/);
    mint.resolve();
    await untilLocal(() => element.shadowRoot.querySelector('[role="alert"]'));
    assert.doesNotMatch(element.shadowRoot.textContent, /Preparing payment/);
    assert.match(element.shadowRoot.textContent, /Could not create the Lightning invoice/);
    assert.ok(element.shadowRoot.querySelector('[part="payment-layout"]') === null);

    failMint = false;
    element.shadowRoot.querySelector('[data-or-breadcrumb="method"]').click();
    element.shadowRoot.querySelector('[data-or-method="bitcoin"]').click();
    await untilLocal(() => element.shadowRoot.querySelector('[part="copy"]'));
    assert.ok(element.shadowRoot.querySelector('[role="alert"]') === null);
    assert.doesNotMatch(element.shadowRoot.textContent, /Preparing payment/);
  } finally {
    mint.resolve();
    element.remove();
  }
});

// Video 11 (2026-11-06): a shopper picking Bitcoin saw the bare line
// "Configured NWC relays are unavailable." over the method list, with no way
// forward. The payer reads one sentence they can act on, and Try again mints.
test("a mint the wallet did not answer shows payer words and a Try again that mints", async () => {
  let failMint = true;
  const stub = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-wallet-down", 21_000),
    "/checkouts": () => checkoutBody("order-wallet-down", 21_000, "d".repeat(64)),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input), "http://elements.local").pathname;
    if (failMint && path.endsWith("/checkouts")) {
      return jsonResponse(
        {
          code: "WALLET_UNAVAILABLE",
          message: "Configured NWC relays are unavailable.",
          retryable: true,
        },
        503,
      );
    }
    return stub(input, init);
  };
  const element = mount({ reference: "order-wallet-down", prefix: "/openreceive" });
  try {
    (
      await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'))
    ).click();
    const alert = await untilLocal(() => element.shadowRoot.querySelector('[part="wizard-error"]'));
    assert.equal(alert.getAttribute("role"), "alert");
    assert.match(alert.textContent, /The payment service did not answer in time/);
    assert.doesNotMatch(element.shadowRoot.textContent, /NWC|relays/);

    failMint = false;
    element.shadowRoot.querySelector('[part="wizard-retry"]').click();
    await untilLocal(() => element.shadowRoot.querySelector('[part="copy"]'), {
      label: "minted invoice after Try again",
    });
    assert.ok(element.shadowRoot.querySelector('[part="wizard-error"]') === null);
  } finally {
    element.remove();
  }
});

// Agent trials, 2026-11-08: a payer whose session did not own the order read
// the handler's 403 text, written for the developer ("The application's
// authorize hook denied it; … the payer's session reaches the checkout
// routes"). The payer reads where the order can be opened; the developer still
// gets the server's code and text on `openreceive-error`.
const AUTHORIZE_DENIED = new ErrorAnswer(403, {
  code: "FORBIDDEN",
  message:
    "Not authorized for this action. The application's authorize hook denied it; if this is " +
    "unexpected, check that the payer's session reaches the checkout routes. " +
    "https://openreceive.org/guides/authorization.md",
});

test("a refused prepare shows the payer where the order opens, not the authorize hook", async () => {
  const { checkoutLabels } = await import("../packages/js/browser/src/headless.ts");
  globalThis.fetch = createFetchStub({ "/checkouts/prepare": () => AUTHORIZE_DENIED });
  const element = document.createElement("openreceive-checkout");
  const errors = [];
  element.addEventListener("openreceive-error", (event) => errors.push(event.detail.error));
  element.setAttribute("reference", "order-not-yours");
  element.setAttribute("prefix", "/openreceive");
  document.body.appendChild(element);
  try {
    const panel = await untilLocal(
      () => element.shadowRoot?.querySelector("[data-openreceive-create-error]"),
      { label: "create-error screen" },
    );
    assert.match(panel.textContent, /Could not start checkout\./);
    assert.ok(panel.textContent.includes(checkoutLabels.paymentNotYours));
    assert.doesNotMatch(panel.textContent, /hook|session|route|FORBIDDEN/);
    // The developer's copy is the server's own, code and all.
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "FORBIDDEN");
    assert.equal(errors[0].status, 403);
    assert.equal(errors[0].message, AUTHORIZE_DENIED.body.message);
  } finally {
    element.remove();
  }
});

test("a refused prepare logs the server's own words once, for the developer", async () => {
  const { checkoutLabels } = await import("../packages/js/browser/src/headless.ts");
  const logs = [];
  defineElements({
    tagName: "openreceive-checkout-logged",
    qrEncoder,
    logger: (entry) => logs.push(entry),
  });
  globalThis.fetch = createFetchStub({ "/checkouts/prepare": () => AUTHORIZE_DENIED });
  const element = document.createElement("openreceive-checkout-logged");
  element.setAttribute("reference", "order-logged");
  element.setAttribute("prefix", "/openreceive");
  document.body.appendChild(element);
  try {
    await untilLocal(() => element.shadowRoot?.querySelector("[data-openreceive-create-error]"), {
      label: "create-error screen",
    });
    const reworded = logs.filter((entry) => entry.event === "checkout.error.reworded");
    assert.equal(reworded.length, 1);
    assert.equal(reworded[0].level, "warn");
    assert.equal(reworded[0].action, "checkout.prepare");
    assert.equal(reworded[0].error_code, "FORBIDDEN");
    assert.equal(reworded[0].status, 403);
    assert.equal(reworded[0].error_message, AUTHORIZE_DENIED.body.message);
    assert.equal(reworded[0].payer_message, checkoutLabels.paymentNotYours);
  } finally {
    element.remove();
  }
});

test("a refused mint and a refused swap start show the payer sentence", async () => {
  const { checkoutLabels } = await import("../packages/js/browser/src/headless.ts");
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAsset("order-refused-later", "SOL_SOL"),
    "/checkouts": () => AUTHORIZE_DENIED,
    "/swaps/quote": () => AUTHORIZE_DENIED,
    "/payments/check": () => ({ status: "pending" }),
  });
  const element = mount({ reference: "order-refused-later", prefix: "/openreceive" });
  try {
    (
      await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'))
    ).click();
    const alert = await untilLocal(() => element.shadowRoot.querySelector('[part="wizard-error"]'));
    assert.ok(alert.textContent.includes(checkoutLabels.paymentNotYours));
    assert.doesNotMatch(alert.textContent, /hook|session|route/);

    element.remove();
    const again = mount({ reference: "order-refused-later", prefix: "/openreceive" });
    try {
      // The tile's own quote is refused too, and that one is silent: Continue
      // is still there, and pressing it is what reports the refusal.
      await payWithCoin(again, "SOL", "SOL_SOL");
      const swapError = await untilLocal(
        () => again.shadowRoot.querySelector('[part="swap-error"]'),
        { label: "swap-start failure" },
      );
      assert.ok(swapError.textContent.includes(checkoutLabels.paymentNotYours));
      assert.doesNotMatch(swapError.textContent, /hook|session|route/);
    } finally {
      again.remove();
    }
  } finally {
    element.remove();
  }
});

// The in-flight guard above is only half of the mint's double-POST story. The
// other half is the payer whose bolt11 has ALREADY landed: they walk back to
// the method grid and pick Bitcoin again. `mintingLightning` is false by then,
// so the only thing standing between that click and a second POST /checkouts
// is the reuse branch in the shared session (ensureLightning's
// findReusableLightningInvoice short-circuit). The pair of this is
// tests/react-checkout-behavior.test.mjs, "Bitcoin selected again after the
// mint reuses the bolt11 instead of minting a second one".
test("re-selecting Bitcoin after the mint reuses the bolt11 instead of minting again", async () => {
  const paymentHash = "d".repeat(64);
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-reuse-ln", 21_000),
    "/checkouts": () => checkoutBody("order-reuse-ln", 21_000, paymentHash),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-reuse-ln", prefix: "/openreceive" });

  try {
    const bitcoin = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'),
      { label: "Bitcoin method tile" },
    );
    bitcoin.click();
    await untilLocal(() => element.getAttribute("invoice") !== null, { label: "minted invoice" });
    assert.equal(fetchStub.pathCount("/checkouts"), 1);

    await untilLocal(() => element.shadowRoot.querySelector('[part="copy"]'));
    // Hide the payment pane on the grid, keeping the live invoice for reuse.
    const breadcrumb = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-breadcrumb="method"]'),
      { label: "method breadcrumb" },
    );
    breadcrumb.click();
    const again = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'),
      { label: "method grid again" },
    );
    assert.ok(!element.shadowRoot.querySelector('[part="payment-layout"]'));
    assert.ok(!element.shadowRoot.querySelector('[part="copy"]'));
    assert.doesNotMatch(element.shadowRoot.textContent, /Waiting for payment/);
    again.click();
    await untilLocal(() => element.shadowRoot.querySelector('[part="copy"]'));
    await flush(4);
    assert.equal(
      fetchStub.pathCount("/checkouts"),
      1,
      "Bitcoin re-selected with a live bolt11 must not POST a second checkout",
    );
    // Reuse means the SAME invoice, not a silently replaced one.
    assert.equal(element.getAttribute("invoice"), `lnbc-${paymentHash}`);
    assert.equal(element.getAttribute("payment-hash"), paymentHash);
    assert.doesNotMatch(element.shadowRoot?.innerHTML ?? "", /Could not create the Lightning/);
  } finally {
    element.remove();
  }
});

test("a reference change mid-prepare wins over the request it superseded", async () => {
  const firstPrepare = deferred();
  const fetchStub = createFetchStub({
    "/checkouts/prepare": (body) =>
      body.reference === "order-1" ? firstPrepare.promise : prepareBody("order-2", 2_000),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-1", prefix: "/openreceive" });

  try {
    await untilLocal(() => fetchStub.pathCount("/checkouts/prepare") === 1, {
      label: "first prepare",
    });
    element.setAttribute("reference", "order-2");
    // The first order's response lands after the swap; it must not be applied.
    firstPrepare.resolve(prepareBody("order-1", 1_000));

    await untilLocal(() => element.getAttribute("amount-msats") === "2000", {
      label: "order-2 attributes",
    });
    assert.equal(element.getAttribute("reference"), "order-2");
    assert.equal(fetchStub.pathCount("/checkouts/prepare"), 2);
    assert.deepEqual(
      fetchStub.calls
        .filter((call) => call.path.endsWith("/payments/check"))
        .map((call) => call.body.reference)
        .filter((reference) => reference !== "order-2"),
      [],
      "no controller may poll the superseded order",
    );
  } finally {
    element.remove();
  }
});

test("a status transition the element wrote does not restart the controller", async () => {
  const paymentHash = "b".repeat(64);
  const fetchStub = createFetchStub({
    "/payments/check": () => ({ status: "settled", paid_at: Math.floor(Date.now() / 1000) }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({
    reference: "order-3",
    prefix: "/openreceive",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": String(Math.floor(Date.now() / 1000) + 900),
  });

  try {
    await untilLocal(() => element.getAttribute("status") === "settled", {
      label: "settled status",
    });
    await flush();
    assert.equal(
      fetchStub.pathCount("/payments/check"),
      1,
      "writing status/expires-at back must not re-enter attributeChangedCallback",
    );
  } finally {
    element.remove();
  }
});

for (const [status, words] of [
  ["settled", "Payment received"],
  ["expired", "Invoice expired"],
  // The wallet gave up on the invoice while its clock still ran.
  ["failed", "Invoice no longer valid"],
])
  test(`"${words}" is read out by the live region that survives the redraw`, async () => {
    // The status region is rebuilt with the screen, so it arrives already
    // filled and is not read. The announcer is the node that stays.
    const paymentHash = "8".repeat(64);
    globalThis.fetch = createFetchStub({
      "/payments/check": () => ({ payment_hash: paymentHash, status }),
    });
    const element = mount({
      reference: `order-announce-${status}`,
      prefix: "/openreceive",
      "invoice-id": paymentHash,
      invoice: `lnbc-${paymentHash}`,
      "payment-hash": paymentHash,
      "amount-msats": "21000",
      "expires-at": String(Math.floor(Date.now() / 1000) + 900),
    });
    try {
      const announcer = await untilLocal(
        () => element.shadowRoot?.querySelector('[part="announcer"]'),
        { label: "announcer" },
      );
      assert.equal(announcer.getAttribute("aria-live"), "polite");
      await untilLocal(() => announcer.textContent === words, { label: `"${words}" announced` });
      assert.ok(
        element.shadowRoot.querySelector('[part="announcer"]') === announcer,
        "the same node, not one rebuilt with the screen",
      );
    } finally {
      element.remove();
    }
  });

test("coming back to the tab checks the status at once, until the element is removed", async () => {
  // A payer who paid in a wallet app returns to a tab whose timers the browser
  // slowed down: the receipt must not wait for the next poll tick.
  const paymentHash = "6".repeat(64);
  const fetchStub = createFetchStub({
    "/payments/check": () => ({ payment_hash: paymentHash, status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({
    reference: "order-return",
    prefix: "/openreceive",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": String(Math.floor(Date.now() / 1000) + 900),
  });
  try {
    await untilLocal(() => fetchStub.pathCount("/payments/check") === 1, {
      label: "the status request on mount",
    });
    await flush();
    assert.equal(document.visibilityState, "visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await untilLocal(() => fetchStub.pathCount("/payments/check") === 2, {
      label: "the status request on return",
    });
  } finally {
    element.remove();
  }
  document.dispatchEvent(new Event("visibilitychange"));
  await flush();
  assert.equal(fetchStub.pathCount("/payments/check"), 2, "a removed element asks nothing");
});

test("a slow QR encode never paints over a newer invoice", async () => {
  const fetchStub = createFetchStub({
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  qrRequests.length = 0;
  const expiresAt = String(Math.floor(Date.now() / 1000) + 900);
  const element = mount({
    reference: "order-4",
    prefix: "/openreceive",
    "payment-wizard": "false",
    "invoice-id": "c".repeat(64),
    invoice: "lnbc-first",
    "payment-hash": "c".repeat(64),
    "amount-msats": "21000",
    "expires-at": expiresAt,
  });

  try {
    await untilLocal(() => qrRequests.some((request) => request.payload.includes("lnbc-first")), {
      label: "first QR encode",
    });
    element.setAttribute("invoice", "lnbc-second");
    await untilLocal(() => qrRequests.some((request) => request.payload.includes("lnbc-second")), {
      label: "second QR encode",
    });
    await flush(2);

    // The slow first encode resolves last, after the invoice moved on.
    for (const request of qrRequests.filter((entry) => entry.payload.includes("lnbc-second"))) {
      request.resolve("<svg data-qr='second'></svg>");
    }
    await flush(2);
    for (const request of qrRequests.filter((entry) => entry.payload.includes("lnbc-first"))) {
      request.resolve("<svg data-qr='first'></svg>");
    }
    await flush();

    const qr = element.shadowRoot?.querySelector("[data-openreceive-qr]");
    assert.match(qr?.innerHTML ?? "", /second/);
    assert.doesNotMatch(qr?.innerHTML ?? "", /first/);
  } finally {
    element.remove();
  }
});

test("checkout and theme-toggle shadow roots share one adopted stylesheet", async () => {
  const fetchStub = createFetchStub({
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const paymentHash = "e".repeat(64);
  const element = mount({
    reference: "order-5",
    prefix: "/openreceive",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": String(Math.floor(Date.now() / 1000) + 900),
  });
  const toggle = document.createElement("openreceive-theme-toggle");
  document.body.appendChild(toggle);

  try {
    const root = await untilLocal(() => element.shadowRoot, { label: "checkout shadow root" });
    assert.equal(root.adoptedStyleSheets.length, 1);
    assert.ok(root.querySelector("style") === null, "styles must not be inlined per render");
    assert.equal(toggle.shadowRoot?.adoptedStyleSheets.length, 1);
    assert.ok(toggle.shadowRoot?.querySelector("style") === null);
    assert.equal(
      root.adoptedStyleSheets[0],
      toggle.shadowRoot?.adoptedStyleSheets[0],
      "every OpenReceive shadow root shares one constructable sheet",
    );

    // A re-render keeps exactly one sheet rather than stacking copies.
    element.setAttribute("theme", "dark");
    await flush(2);
    assert.equal(element.shadowRoot.adoptedStyleSheets.length, 1);
  } finally {
    element.remove();
    toggle.remove();
  }
});

test('theme="system" follows prefers-color-scheme, and stops listening when removed', async (t) => {
  // It used to read as "no theme": always light on a page with no themed
  // ancestor, whatever the system said.
  const listeners = new Set();
  const query = {
    matches: true,
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  };
  const matchMedia = globalThis.matchMedia;
  globalThis.matchMedia = (text) =>
    text.includes("prefers-color-scheme") ? query : matchMedia(text);
  t.after(() => {
    globalThis.matchMedia = matchMedia;
  });
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-system-theme", 21_000),
    "/payments/check": () => ({ status: "pending" }),
  });
  // An ancestor's theme does not win over the lock.
  const page = document.createElement("div");
  page.setAttribute("data-theme", "light");
  document.body.appendChild(page);
  const element = document.createElement("openreceive-checkout");
  element.setAttribute("reference", "order-system-theme");
  element.setAttribute("theme", "system");
  page.appendChild(element);
  const shown = () =>
    element.shadowRoot?.querySelector('[part="root"]')?.getAttribute("data-theme");
  try {
    await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'), {
      label: "method grid",
    });
    assert.equal(shown(), "dark");
    assert.equal(element.getAttribute("theme"), "system", "the lock is kept as written");
    assert.equal(listeners.size, 1);

    query.matches = false;
    for (const listener of listeners) listener({ matches: false });
    assert.equal(shown(), "light");

    element.setAttribute("theme", "dark");
    assert.equal(shown(), "dark");
    assert.equal(listeners.size, 0, "a fixed theme listens to nothing");
    element.setAttribute("theme", "system");
    assert.equal(shown(), "light");
    assert.equal(listeners.size, 1);
  } finally {
    page.remove();
  }
  assert.equal(listeners.size, 0, "a removed element listens to nothing");
});

test("a wrapper's theme toggle changes its own checkout, not the first on the page", async (t) => {
  const { createCheckoutShellModel, OPENRECEIVE_THEME_STORAGE_KEY } = await import(
    "../packages/js/browser/src/headless.ts"
  );
  t.after(() => globalThis.localStorage.removeItem(OPENRECEIVE_THEME_STORAGE_KEY));
  globalThis.localStorage.removeItem(OPENRECEIVE_THEME_STORAGE_KEY);
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": (body) => prepareBody(body.reference, 21_000),
    "/payments/check": () => ({ status: "pending" }),
  });
  // What the Vue, Svelte and Angular wrappers render: a themed section holding
  // the toggle and the checkout, with the attributes the shared shell gives.
  const wrappers = ["order-first", "order-second"].map((reference) => {
    const shell = createCheckoutShellModel(null, { reference, defaultTheme: "light" });
    const section = document.createElement("section");
    for (const [name, value] of Object.entries(shell.rootAttributes)) {
      section.setAttribute(name, value);
    }
    const toggle = document.createElement(shell.themeToggle.tagName);
    for (const [name, value] of Object.entries(shell.themeToggle.attributes)) {
      if (value !== undefined) toggle.setAttribute(name, value);
    }
    const checkout = document.createElement(shell.checkout.tagName);
    for (const [name, value] of Object.entries(shell.checkout.attributes)) {
      if (value !== undefined) checkout.setAttribute(name, value);
    }
    section.append(toggle, checkout);
    document.body.appendChild(section);
    return { section, toggle, checkout };
  });
  const [first, second] = wrappers;
  try {
    const button = await untilLocal(() => second.toggle.shadowRoot?.querySelector("button"), {
      label: "the second toggle",
    });
    assert.equal(first.checkout.getAttribute("theme"), "light");
    assert.equal(second.checkout.getAttribute("theme"), "light");
    button.click();
    assert.equal(second.checkout.getAttribute("theme"), "dark", "its own checkout turns dark");
    assert.equal(second.section.getAttribute("data-theme"), "dark");
    assert.equal(first.checkout.getAttribute("theme"), "light", "the first checkout is not its");
  } finally {
    for (const wrapper of wrappers) wrapper.section.remove();
  }
});

test("a cosmetic theme flip re-renders without restarting the poll controller", async () => {
  const fetchStub = createFetchStub({
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const paymentHash = "a".repeat(64);
  const element = mount({
    reference: "order-theme-poll",
    prefix: "/openreceive",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": String(Math.floor(Date.now() / 1000) + 900),
  });

  try {
    await untilLocal(() => fetchStub.pathCount("/payments/check") > 0, {
      label: "initial status request",
    });
    await flush(4);
    const before = fetchStub.pathCount("/payments/check");

    element.setAttribute("theme", "dark");
    await flush(4);
    assert.match(
      element.shadowRoot?.innerHTML ?? "",
      /data-theme="dark"/,
      "the theme change must still re-render the shadow tree",
    );
    assert.equal(
      fetchStub.pathCount("/payments/check"),
      before,
      "a display-only attribute must not restart the controller (extra POST /payments/check)",
    );
  } finally {
    element.remove();
  }
});

test("a failed prepare plus a theme flip never re-prepares", async () => {
  // M12 regression, behaviorally: the prepare failure must not clear the
  // element's created marker, and a display-only attribute change (theme) must
  // not restart the controller — together those two bugs made every theme sync
  // after an outage fire another prepare POST (a retry storm).
  let prepareCalls = 0;
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => {
      prepareCalls += 1;
      throw new Error("prepare endpoint unavailable");
    },
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-prepare-fail", prefix: "/openreceive" });

  try {
    await untilLocal(() => prepareCalls === 1, { label: "failed prepare attempt" });
    await flush(4);

    element.setAttribute("theme", "dark");
    await flush(4);
    assert.match(
      element.shadowRoot?.innerHTML ?? "",
      /data-theme="dark"/,
      "the theme change must still re-render the shadow tree",
    );
    assert.equal(
      prepareCalls,
      1,
      "a theme flip after a failed prepare must not POST /checkouts/prepare again",
    );
  } finally {
    element.remove();
  }
});

test('polling="false" renders the snapshot without any status requests', async () => {
  const fetchStub = createFetchStub({
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const paymentHash = "b".repeat(64);
  const element = mount({
    reference: "order-no-poll",
    prefix: "/openreceive",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": String(Math.floor(Date.now() / 1000) + 900),
    polling: "false",
  });

  try {
    await untilLocal(() => element.shadowRoot?.innerHTML.length > 0, { label: "snapshot render" });
    await flush(6);
    assert.equal(fetchStub.pathCount("/payments/check"), 0);

    // Turning polling back on is a polling-affecting change: the controller restarts.
    element.setAttribute("polling", "true");
    await untilLocal(() => fetchStub.pathCount("/payments/check") > 0, {
      label: "status request after enabling polling",
    });
  } finally {
    element.remove();
  }
});

/** Prepare body advertising one payable swap asset, so the wizard offers it directly. */
function prepareBodyWithSwapAsset(reference, payInAsset) {
  return {
    reference: reference,
    amount_msats: 5_000_000,
    payment_methods: [
      {
        pay_in_asset: payInAsset,
        label: payInAsset.split("_")[0],
        network_label: "Solana",
        provider: "fixedfloat",
        available: true,
      },
    ],
  };
}

// The shared checkout session quotes a pay-in asset before it starts the swap,
// so every swap fixture answers /swaps/quote. An available quote is the normal
// answer; an unavailable one drives the accepted-range pane instead of a start.
function swapQuoteBody(payInAsset, overrides = {}) {
  return {
    quote: {
      pay_asset: payInAsset,
      label: payInAsset.split("_")[0],
      network_label: "Solana",
      provider: "fixedfloat",
      available: true,
      ...overrides,
    },
  };
}

function swapStartBody(payInAsset, paymentHash) {
  return {
    swap: {
      payment_hash: paymentHash,
      provider: "fixedfloat",
      pay_in_asset: payInAsset,
      deposit_address: "SoLDeposit",
      deposit_amount: "1.50",
      provider_state: "awaiting_deposit",
      provider_expires_at: Math.floor(Date.now() / 1000) + 900,
      checkout: { payment_hash: paymentHash, amount_msats: 5_000_000 },
    },
  };
}

// The create-mode guards are double-POST guards, not tidiness: a second click
// while the first request is in flight mints a colliding attempt, and the
// loser's error then replaces a perfectly good deposit panel. This pins the
// swap-start half (the Lightning half is the double-click Bitcoin test above)
// and the prepare-once gate that has to survive the element re-rendering.
test("double-clicking Continue starts exactly one swap", async () => {
  const start = deferred();
  const paymentHash = "c".repeat(64);
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAsset("order-swap-1", "SOL_SOL"),
    "/swaps/quote": (body) => swapQuoteBody(body.pay_in_asset),
    "/swaps": () => start.promise,
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-swap-1", prefix: "/openreceive" });

  try {
    (await coinTile(element, "SOL")).click();
    const asset = await continueButton(element, "SOL_SOL");
    asset.click();
    // The DOM half of the guard: the clicked button marks itself busy.
    assert.equal(asset.disabled, true);
    // The state half: a poll-driven re-render hands the payer a fresh, enabled
    // button while the first start is still in flight. Clicking that one must
    // not mint a second attempt — the loser's 409 would then replace a good
    // deposit panel with an error.
    asset.disabled = false;
    asset.click();
    await flush(2);
    assert.equal(
      fetchStub.pathCount("/swaps"),
      1,
      "a second click must not POST a second swap start",
    );

    start.resolve(swapStartBody("SOL_SOL", paymentHash));
    await untilLocal(() => element.shadowRoot?.innerHTML.includes("SoLDeposit"), {
      label: "deposit panel",
    });
    assert.equal(fetchStub.pathCount("/swaps"), 1);
    assert.doesNotMatch(
      element.shadowRoot?.innerHTML ?? "",
      /Could not prepare the payment address/,
    );
    // Prepare stays a once-per-reference gate across all of that re-rendering.
    assert.equal(fetchStub.pathCount("/checkouts/prepare"), 1);
  } finally {
    element.remove();
  }
});

// The other half of the swap's double-POST story, and the one the in-flight
// test above cannot reach: the start has COMPLETED, so `startingSwapAsset` is
// null again. The payer holding SOL's deposit address breadcrumbs back to the
// grid and picks SOL again. What stops that click from minting a second,
// colliding attempt — and stranding the coins already sent to the first
// address — is the "already holding this asset's deposit instructions"
// short-circuit in the shared session's startSwap. The breadcrumb deliberately
// does not dismiss the attempt (only "back to Lightning" out of the deposit
// panel does), so the attempt is still the payer's to pay.
test("re-selecting a started swap asset re-opens its panel without a second start", async () => {
  const paymentHash = "e".repeat(64);
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAsset("order-swap-reselect", "SOL_SOL"),
    "/swaps/quote": (body) => swapQuoteBody(body.pay_in_asset),
    "/swaps": () => swapStartBody("SOL_SOL", paymentHash),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-swap-reselect", prefix: "/openreceive" });

  try {
    await payWithCoin(element, "SOL", "SOL_SOL");
    await untilLocal(() => element.shadowRoot?.innerHTML.includes("SoLDeposit"), {
      label: "deposit panel",
    });
    assert.equal(fetchStub.pathCount("/swaps"), 1);

    const breadcrumb = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-breadcrumb="swap-asset"]'),
      { label: "swap breadcrumb" },
    );
    breadcrumb.click();
    await payWithCoin(element, "SOL", "SOL_SOL");
    await flush(4);
    assert.equal(
      fetchStub.pathCount("/swaps"),
      1,
      "an asset whose deposit instructions the payer already holds must not POST a second start",
    );
    // The short-circuit is not a silent no-op: it re-selects the asset, so the
    // payer lands back on the address they were already given.
    assert.match(
      element.shadowRoot?.innerHTML ?? "",
      /SoLDeposit/,
      "the payer is shown the instructions they already hold",
    );
    assert.doesNotMatch(
      element.shadowRoot?.innerHTML ?? "",
      /Could not prepare the payment address/,
    );
  } finally {
    element.remove();
  }
});

// PRICE FIRST. Starting a swap opens an order with the swap provider, and a
// provider account holds only so many unpaid orders at once. A tile that
// started the swap opened one for every coin a payer looked at. So a tile, and
// a network button, only select: the payer sees what the order costs in that
// coin, from a quote that opens nothing, and the swap starts on Continue.
// React's twins are in tests/react-checkout-behavior.test.mjs under the same
// names.
const FOUR_COINS = [
  ["USDT_TRON", "Tron"],
  ["USDT_ETH", "Ethereum"],
  ["USDC_SOL", "Solana"],
  ["USDC_ETH", "Ethereum"],
  ["SOL_SOL", "Solana"],
  ["ETH_ETH", "Ethereum"],
];
const PAY_AMOUNTS = {
  USDT_TRON: "12.50",
  USDT_ETH: "12.75",
  USDC_SOL: "12.60",
  USDC_ETH: "12.80",
  SOL_SOL: "0.04210000",
  ETH_ETH: "0.0031",
};
const quoteRequests = (fetchStub) =>
  fetchStub.calls.filter((call) => call.path.endsWith("/swaps/quote"));

test("a one-network coin tile asks for the amount, shows it, and starts nothing until Continue", async () => {
  const paymentHash = "a".repeat(64);
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAssets("order-price-first", FOUR_COINS),
    "/swaps/quote": (body) =>
      swapQuoteBody(body.pay_in_asset, { pay_amount: PAY_AMOUNTS[body.pay_in_asset] }),
    "/swaps": () => swapStartBody("SOL_SOL", paymentHash),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-price-first", prefix: "/openreceive" });

  try {
    (await coinTile(element, "SOL")).click();
    await untilLocal(() => estimateText(element) === "≈ 0.0421 SOL", { label: "the SOL amount" });
    assert.deepEqual(
      quoteRequests(fetchStub).map((call) => call.body),
      [{ reference: "order-price-first", pay_in_asset: "SOL_SOL" }],
      "the tile sends exactly one quote, for the coin it opened",
    );
    assert.equal(fetchStub.pathCount("/swaps"), 0, "a tile click must not open a provider order");

    // One network is not a question: the review step is the amount and
    // Continue, with no network chooser to click past.
    const root = element.shadowRoot;
    assert.ok(root.querySelector("[data-or-swap-network-value]") === null);
    assert.doesNotMatch(root.textContent, /Choose SOL network/);
    const tile = await coinTile(element, "SOL");
    assert.equal(tile.getAttribute("aria-pressed"), "true");
    assert.equal(tile.getAttribute("aria-expanded"), "true");
    assert.ok(root.getElementById(tile.getAttribute("aria-controls")), "the tile names its panel");
    assert.equal(
      root.querySelector('[part="method-estimate"]').getAttribute("aria-live"),
      "polite",
    );
    const next = await continueButton(element, "SOL_SOL");
    assert.equal(next.disabled, false);
    assert.equal(next.textContent.trim(), "Continue");

    next.click();
    await untilLocal(() => element.shadowRoot?.innerHTML.includes("SoLDeposit"), {
      label: "deposit panel",
    });
    assert.equal(fetchStub.pathCount("/swaps"), 1, "Continue starts exactly one swap");
    assert.deepEqual(
      fetchStub.calls.filter((call) => call.path.endsWith("/swaps")).map((call) => call.body),
      [{ reference: "order-price-first", pay_in_asset: "SOL_SOL" }],
    );
  } finally {
    element.remove();
  }
});

test("choosing a network asks for that network's amount, and switching shows the other one", async () => {
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAssets("order-price-network", FOUR_COINS),
    "/swaps/quote": (body) =>
      swapQuoteBody(body.pay_in_asset, { pay_amount: PAY_AMOUNTS[body.pay_in_asset] }),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-price-network", prefix: "/openreceive" });
  const quoted = () => quoteRequests(fetchStub).map((call) => call.body.pay_in_asset);

  try {
    // The tile alone: a network is still owed, so there is nothing to quote
    // and nothing to continue with.
    (await coinTile(element, "USDT")).click();
    await networkButton(element, "USDT_TRON");
    assert.deepEqual(quoted(), []);
    assert.equal(estimateText(element), "");
    const waiting = element.shadowRoot.querySelector("[data-or-picker-continue]");
    assert.equal(waiting.disabled, true);

    (await networkButton(element, "USDT_TRON")).click();
    await untilLocal(() => estimateText(element) === "≈ 12.50 USDT · Tron", {
      label: "the Tron amount",
    });
    assert.deepEqual(quoted(), ["USDT_TRON"]);
    assert.equal((await continueButton(element, "USDT_TRON")).disabled, false);

    (await networkButton(element, "USDT_ETH")).click();
    await untilLocal(() => estimateText(element) === "≈ 12.75 USDT · Ethereum", {
      label: "the Ethereum amount",
    });
    assert.deepEqual(quoted(), ["USDT_TRON", "USDT_ETH"]);
    await continueButton(element, "USDT_ETH");

    // A network carried over to the next coin is on review straight from the
    // tile, so its amount is asked for without another click.
    (await coinTile(element, "USDC")).click();
    await untilLocal(() => estimateText(element) === "≈ 12.80 USDC · Ethereum", {
      label: "the carried-over network's amount",
    });
    assert.deepEqual(quoted(), ["USDT_TRON", "USDT_ETH", "USDC_ETH"]);

    assert.equal(fetchStub.pathCount("/swaps"), 0, "choosing a network must not start a swap");
  } finally {
    element.remove();
  }
});

test("a failed quote is silent: no amount, no error, and Continue still starts the swap", async () => {
  const logs = [];
  defineElements({
    tagName: "openreceive-checkout-quote-logged",
    qrEncoder,
    logger: (entry) => logs.push(entry),
  });
  let quotes = 0;
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAsset("order-quote-fails", "SOL_SOL"),
    // The picker's quote meets an outage; the one behind Continue is answered.
    "/swaps/quote": (body) => {
      quotes += 1;
      return quotes === 1 ? PROVIDER_UNREACHABLE : swapQuoteBody(body.pay_in_asset);
    },
    "/swaps": () => swapStartBody("SOL_SOL", "b".repeat(64)),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = document.createElement("openreceive-checkout-quote-logged");
  element.setAttribute("reference", "order-quote-fails");
  element.setAttribute("prefix", "/openreceive");
  const errors = [];
  element.addEventListener("openreceive-error", (event) => errors.push(event.detail.error));
  document.body.appendChild(element);

  try {
    (await coinTile(element, "SOL")).click();
    await untilLocal(() => logs.some((entry) => entry.event === "swap.quote.failed"), {
      label: "the quote failure in the log",
    });
    await flush(2);
    const root = element.shadowRoot;
    assert.equal(estimateText(element), "", "no amount, and nothing in its place");
    assert.ok(root.querySelector('[part="method-estimate"] [part="spinner"]') === null);
    assert.ok(root.querySelector('[role="alert"]') === null, "the payer is shown no error");
    assert.doesNotMatch(root.textContent, /unreachable|Try again|Could not/);
    assert.deepEqual(errors, [], "a failed quote is not a host error either");
    const failed = logs.filter((entry) => entry.event === "swap.quote.failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].level, "warn");
    assert.equal(failed[0].pay_in_asset, "SOL_SOL");
    assert.equal(failed[0].status, 503);
    assert.equal(failed[0].error_message, PROVIDER_UNREACHABLE.body.message);

    const next = await continueButton(element, "SOL_SOL");
    assert.equal(next.disabled, false);
    assert.equal(next.textContent.trim(), "Continue");
    assert.equal(fetchStub.pathCount("/swaps"), 0);
    next.click();
    await untilLocal(() => element.shadowRoot?.innerHTML.includes("SoLDeposit"), {
      label: "deposit panel",
    });
    assert.equal(fetchStub.pathCount("/swaps"), 1);
  } finally {
    element.remove();
  }
});

test("a quote that says out of range disables Continue with the limit message", async () => {
  const { swapOptionLimitMessage } = await import("../packages/js/browser/src/headless.ts");
  const outOfRange = {
    available: false,
    unavailable_reason: "amount_too_small",
    unavailable_message: "This invoice is below the provider minimum.",
    minimum_invoice_amount_msats: 9_000_000,
  };
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAsset("order-quote-range", "SOL_SOL"),
    "/swaps/quote": (body) => swapQuoteBody(body.pay_in_asset, outOfRange),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-quote-range", prefix: "/openreceive" });

  try {
    (await coinTile(element, "SOL")).click();
    const blocked = await untilLocal(
      () => {
        const button = element.shadowRoot?.querySelector("[data-or-picker-continue]");
        return button?.disabled === true && button.textContent.trim() !== "Continue" && button;
      },
      { label: "Continue disabled by the quote" },
    );
    // The same words a catalog entry out of range puts on a tile.
    const expected = swapOptionLimitMessage(
      { label: "SOL", ...outOfRange },
      { amount_msats: 5_000_000 },
    );
    assert.match(expected, /^Minimum amount /);
    assert.equal(blocked.textContent.trim(), expected);
    assert.equal(blocked.getAttribute("aria-disabled"), "true");
    assert.equal(blocked.hasAttribute("data-or-swap-start"), false, "nothing to start");
    assert.equal(estimateText(element), "");
    blocked.click();
    await flush(2);
    assert.equal(fetchStub.pathCount("/swaps"), 0);
  } finally {
    element.remove();
  }
});

test("looking at every coin and every network starts no swap", async () => {
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAssets("order-window-shopping", FOUR_COINS),
    "/swaps/quote": (body) =>
      swapQuoteBody(body.pay_in_asset, { pay_amount: PAY_AMOUNTS[body.pay_in_asset] }),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-window-shopping", prefix: "/openreceive" });

  try {
    await coinTile(element, "SOL");
    const labels = [...element.shadowRoot.querySelectorAll("[data-or-picker-select]")].map((tile) =>
      tile.getAttribute("data-or-picker-select").slice("swap:".length),
    );
    assert.deepEqual(labels, ["USDT", "USDC", "SOL", "ETH"]);
    // Twice round, the way a payer comparing prices does it.
    for (const label of [...labels, ...labels]) {
      (await coinTile(element, label)).click();
      const networks = [...element.shadowRoot.querySelectorAll("[data-or-swap-network-value]")]
        // The review step is drawn twice (narrow and wide); one copy is enough.
        .map((button) => button.getAttribute("data-or-swap-network-value"))
        .filter((value, index, all) => all.indexOf(value) === index);
      for (const payInAsset of networks) (await networkButton(element, payInAsset)).click();
      await flush(2);
    }
    await untilLocal(() => estimateText(element) === "≈ 0.0031 ETH", { label: "the last amount" });
    assert.deepEqual(
      [...new Set(quoteRequests(fetchStub).map((call) => call.body.pay_in_asset))].sort(),
      Object.keys(PAY_AMOUNTS).sort(),
      "every coin and network was priced",
    );
    assert.equal(fetchStub.pathCount("/swaps"), 0, "and not one provider order was opened");
    assert.doesNotMatch(element.shadowRoot.innerHTML, /SoLDeposit|Preparing payment address/);
  } finally {
    element.remove();
  }
});

// The amount arrives a moment after the click, and the element rebuilds its
// shadow tree to show it. A payer who had already tabbed to Continue must
// still be on Continue, or the Enter they press next goes nowhere.
test("the amount arriving does not take keyboard focus off Continue", async () => {
  const quote = deferred();
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAsset("order-quote-focus", "SOL_SOL"),
    "/swaps/quote": () => quote.promise,
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-quote-focus", prefix: "/openreceive" });

  try {
    (await coinTile(element, "SOL")).click();
    const before = await continueButton(element, "SOL_SOL");
    // While the quote is out: a spinner in the amount line, Continue usable.
    const line = element.shadowRoot.querySelector('[part="method-estimate"]');
    assert.equal(line.getAttribute("aria-busy"), "true");
    assert.ok(line.querySelector('[part="spinner"]'));
    before.focus();
    assert.ok(element.shadowRoot.activeElement === before);

    quote.resolve(swapQuoteBody("SOL_SOL", { pay_amount: "0.0421" }));
    await untilLocal(() => estimateText(element) === "≈ 0.0421 SOL", { label: "the SOL amount" });
    const after = element.shadowRoot.activeElement;
    assert.notEqual(after, before, "the tree was rebuilt");
    assert.ok(after?.hasAttribute("data-or-picker-continue"), "focus is on the new Continue");
    assert.equal(after.getAttribute("data-or-swap-start"), "SOL_SOL");
  } finally {
    element.remove();
  }
});

// Attributes the element writes back to itself must not re-enter
// attributeChangedCallback — the guard is a depth counter, so a nested apply
// (a status write while a create-mode attribute apply is still unwinding) must
// not open the gate early.
test("attributes the element writes never re-enter its own callback", async () => {
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-reentry", 21_000),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-reentry", prefix: "/openreceive" });

  try {
    await untilLocal(() => element.getAttribute("amount-msats") === "21000", {
      label: "create-mode attributes",
    });
    await flush(6);
    assert.equal(
      fetchStub.pathCount("/checkouts/prepare"),
      1,
      "self-written attributes must not re-run prepare",
    );
    const checksAfterCreate = fetchStub.pathCount("/payments/check");

    // A status attribute the element owns, written by hand, is indistinguishable
    // from one the element wrote: it must re-render without restarting the poll.
    element.setAttribute("theme", "dark");
    await flush(6);
    assert.equal(fetchStub.pathCount("/checkouts/prepare"), 1);
    assert.equal(
      fetchStub.pathCount("/payments/check"),
      checksAfterCreate,
      "a cosmetic attribute must not fire another status request",
    );
  } finally {
    element.remove();
  }
});

test("amount-msats renders on the settled screen and a non-number carries no amount", async () => {
  // `createOpenReceiveCheckoutElementAttributes` writes `amount-msats` from a
  // checkout snapshot; readElementAmountMsats reads it leniently so create
  // mode can omit it — an attribute that is no number at all simply carries no
  // amount rather than rendering NaN.
  const fetchStub = createFetchStub({
    "/payments/check": () => ({ status: "settled", paid_at: Math.floor(Date.now() / 1000) }),
  });
  globalThis.fetch = fetchStub;
  const paymentHash = "f".repeat(64);
  const element = mount({
    reference: "order-good-amount",
    prefix: "/openreceive",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    status: "settled",
  });

  try {
    await flush(4);
    // The settled panel is the shared `TransactionDetails` builder, which gives
    // the sats figure and the raw msats their own rows rather than one combined
    // string — so the payer can copy either without editing it by hand.
    const settled = element.shadowRoot?.innerHTML ?? "";
    assert.match(settled, /21 sats/);
    assert.match(settled, /Amount \(msats\)/);
    assert.match(settled, />21000</);

    element.setAttribute("amount-msats", "not-a-number");
    await flush(4);
    const junk = element.shadowRoot?.innerHTML ?? "";
    assert.match(junk, /<section part="root"/);
    assert.doesNotMatch(junk, /NaN/);
  } finally {
    element.remove();
  }
});

test("a missing or non-numeric expires-at costs the countdown, not the element", async () => {
  // Create mode legitimately omits `expires-at`, so readElementExpiresAt reads
  // it leniently: missing, empty, or no number at all answers undefined rather
  // than throwing inside render().
  const fetchStub = createFetchStub({
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const paymentHash = "c".repeat(64);
  const element = mount({
    reference: "order-no-expiry",
    prefix: "/openreceive",
    "payment-wizard": "false",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": "not-a-number",
  });

  try {
    await flush(4);
    const html = element.shadowRoot?.innerHTML ?? "";
    assert.match(html, /<section part="root"/, "the element must still render");
    assert.match(html, /21 sats/, "the amount must survive");
    assert.doesNotMatch(html, /Invoice expires in/, "no countdown row");
    // currentCheckoutSnapshot() reads the same attribute on the poll path, so a
    // rendered screen is not proof on its own: polling must survive it too.
    await untilLocal(() => fetchStub.pathCount("/payments/check") > 0, {
      label: "status request without a usable expires-at",
    });
  } finally {
    element.remove();
  }
});

test("an expires-at already in the past still reaches the expired screen", async () => {
  // A past deadline is the expired screen's whole input. Sibling of the
  // renderCheckoutHtml case in tests/elements.test.mjs, on the ATTRIBUTE path.
  globalThis.fetch = createFetchStub({
    "/payments/check": () => ({ status: "pending" }),
  });
  const paymentHash = "b".repeat(64);
  const element = mount({
    reference: "order-past-expiry",
    prefix: "/openreceive",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": String(Math.floor(Date.now() / 1000) - 1),
  });

  try {
    await flush(4);
    const html = element.shadowRoot?.innerHTML ?? "";
    assert.match(html, /Invoice expired/);
    assert.doesNotMatch(html, /Invoice expires in/);
    assert.doesNotMatch(html, /Waiting for payment/);

    // A deadline a year old is just as expired: the past side has no horizon.
    element.setAttribute("expires-at", String(Math.floor(Date.now() / 1000) - 400 * 24 * 60 * 60));
    await flush(4);
    assert.match(element.shadowRoot?.innerHTML ?? "", /Invoice expired/);
  } finally {
    element.remove();
  }
});

test("a legitimate expires-at still drives the countdown", async () => {
  // The other half of the rule: leniency must not cost the feature. A real
  // expiry still produces a real countdown, ticking down from ~15:00.
  const fetchStub = createFetchStub({
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const paymentHash = "d".repeat(64);
  const element = mount({
    reference: "order-good-expiry",
    prefix: "/openreceive",
    "payment-wizard": "false",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": String(Math.floor(Date.now() / 1000) + 900),
  });

  try {
    const countdown = await untilLocal(
      () => element.shadowRoot?.querySelector('[part="countdown"] strong'),
      { label: "countdown" },
    );
    assert.match(element.shadowRoot?.innerHTML ?? "", /Invoice expires in/);
    assert.match(countdown.textContent ?? "", /^1[45]:\d\d$/);
  } finally {
    element.remove();
  }
});

// A blank `invoice-id` is the create-mode discriminator, not a failure: it
// simply means no attempt yet. It renders the payment screen with no status row
// and no polling, like any other missing optional attribute — the server is
// trusted to send a real id when there is one.
test("a blank invoice-id renders the payment screen without a status row", async () => {
  for (const blank of ["", " ", "\t\n"]) {
    const fetchStub = createFetchStub({
      "/payments/check": () => ({ status: "pending" }),
    });
    globalThis.fetch = fetchStub;
    const element = document.createElement("openreceive-checkout");
    const errors = [];
    element.addEventListener("openreceive-error", (event) => errors.push(event.detail.error));
    for (const [name, value] of Object.entries({
      prefix: "/openreceive",
      "payment-wizard": "false",
      invoice: `lnbc-${"a".repeat(64)}`,
      "amount-msats": "21000",
      "invoice-id": blank,
    })) {
      element.setAttribute(name, value);
    }

    try {
      document.body.appendChild(element);
      await flush(4);

      const label = `invoice-id ${JSON.stringify(blank)}`;
      const html = element.shadowRoot?.innerHTML ?? "";
      assert.match(html, /part="qr"/, `${label} hid the payment screen`);
      assert.doesNotMatch(html, /data-openreceive-create-error/, `${label} showed a failure panel`);
      assert.equal(errors.length, 0, `${label} dispatched ${errors.length} error events`);
      // Nothing to poll: there is no attempt id to ask about.
      assert.equal(fetchStub.pathCount("/payments/check"), 0, `${label} polled anyway`);

      // A real id brings the status row and the poll with it.
      element.setAttribute("invoice-id", "b".repeat(64));
      await flush(4);
      assert.ok(
        fetchStub.pathCount("/payments/check") > 0,
        `${label} never started polling once identified`,
      );
    } finally {
      element.remove();
    }
  }
});

function prepareBodyWithSwapAssets(reference, assets) {
  return {
    reference: reference,
    amount_msats: 5_000_000,
    payment_methods: assets.map(([payInAsset, networkLabel]) => ({
      pay_in_asset: payInAsset,
      label: payInAsset.split("_")[0],
      network_label: networkLabel,
      provider: "fixedfloat",
      available: true,
    })),
  };
}

// PRODUCT CHANGE (G6b): the retry button used to leave its own error on screen
// while the retried request was in flight, because the element cleared
// `swapStartError` only after the re-render. The payer's click looked ignored.
// React always cleared it first; the merged flow keeps React's order.
test("retrying a failed swap start replaces the error with the preparing spinner", async () => {
  const retry = deferred();
  let starts = 0;
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAsset("order-swap-retry", "SOL_SOL"),
    "/swaps/quote": (body) => swapQuoteBody(body.pay_in_asset),
    "/swaps": () => {
      starts += 1;
      if (starts === 1) return PROVIDER_UNREACHABLE;
      return retry.promise;
    },
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-swap-retry", prefix: "/openreceive" });

  try {
    await payWithCoin(element, "SOL", "SOL_SOL");
    await untilLocal(
      () => element.shadowRoot?.innerHTML.includes(PROVIDER_UNREACHABLE.body.message),
      {
        label: "inline swap-start failure",
      },
    );
    const tryAgain = await untilLocal(
      () => element.shadowRoot?.querySelector('[part="swap-retry"]'),
      {
        label: "retry button",
      },
    );
    tryAgain.click();
    await flush(2);
    const html = element.shadowRoot?.innerHTML ?? "";
    assert.match(html, /Preparing payment address/);
    assert.doesNotMatch(html, /Could not prepare the payment address/);
    assert.equal(starts, 2);

    // Settle the retry inside the test: a start that lands after the element is
    // gone re-keys a poll controller onto a detached element and the process
    // never exits.
    retry.resolve(swapStartBody("SOL_SOL", "d".repeat(64)));
    await untilLocal(() => element.shadowRoot?.innerHTML.includes("SoLDeposit"), {
      label: "deposit panel after retry",
    });
  } finally {
    element.remove();
  }
});

// PRODUCT CHANGE (G6b): the "a start that lost a race must not replace a good
// deposit panel with the loser's error" recovery was not scoped to the asset
// being started. Any previously started swap satisfied it, so a failed start
// for a SECOND coin silently reopened the FIRST coin's panel and ate the error.
// The recovery now only fires for the same, undismissed attempt.
test("a failed start for a second coin does not reopen the first coin's panel", async () => {
  let starts = 0;
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () =>
      prepareBodyWithSwapAssets("order-two-coins", [
        ["SOL_SOL", "Solana"],
        ["ETH_ETH", "Ethereum"],
      ]),
    "/swaps/quote": (body) => swapQuoteBody(body.pay_in_asset),
    "/swaps": (body) => {
      starts += 1;
      if (body.pay_in_asset === "SOL_SOL") return swapStartBody("SOL_SOL", "e".repeat(64));
      return PROVIDER_UNREACHABLE;
    },
    "/checkouts": () => checkoutBody("order-two-coins", 5_000_000, "f".repeat(64)),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-two-coins", prefix: "/openreceive" });

  try {
    await payWithCoin(element, "SOL", "SOL_SOL");
    await untilLocal(() => element.shadowRoot?.innerHTML.includes("SoLDeposit"), {
      label: "SOL deposit panel",
    });
    const back = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-breadcrumb="swap-asset"]'),
      { label: "switch-payment-method breadcrumb" },
    );
    back.click();
    await payWithCoin(element, "ETH", "ETH_ETH");
    await untilLocal(
      () => element.shadowRoot?.innerHTML.includes(PROVIDER_UNREACHABLE.body.message),
      {
        label: "ETH swap-start failure",
      },
    );
    assert.equal(starts, 2);
    assert.doesNotMatch(
      element.shadowRoot?.innerHTML ?? "",
      /SoLDeposit/,
      "the first coin's deposit panel must not stand in for the second coin's failure",
    );
  } finally {
    element.remove();
  }
});

// The tutorial screenshots are the one image set behind a dynamic import.
// Opening a tutorial fetches the chunk once and re-renders: the caption is
// drawn alone first — never an `<img>` with an empty src — and the data-URI
// `<img>` appears when the chunk resolves.
test("opening a tutorial loads the screenshots, then draws them as data URIs", async () => {
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-tutorial", 21_000),
    "/payments/check": () => ({ status: "pending" }),
  });
  const element = mount({ reference: "order-tutorial", prefix: "/openreceive" });

  try {
    const tile = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'),
      { label: "method grid" },
    );
    tile.click();
    const open = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-provider-tutorial="strike"]'),
      { label: "Strike's tutorial button" },
    );
    open.click();
    await untilLocal(() => element.shadowRoot?.querySelector('[part="tutorial"]'), {
      label: "tutorial dialog",
    });
    await untilLocal(
      () => element.shadowRoot?.querySelector('[part="tutorial-step"]')?.textContent?.trim(),
      { label: "the steps draw before the chunk" },
    );
    const image = await untilLocal(
      () => element.shadowRoot?.querySelector('[part="tutorial-image"][alt="Tap Send"]'),
      { label: "tutorial image after the chunk resolves" },
    );
    assert.ok(image.getAttribute("src")?.startsWith("data:image/webp;base64,"));
    for (const img of element.shadowRoot.querySelectorAll("img")) {
      const src = img.getAttribute("src") ?? "";
      assert.ok(
        src.startsWith("data:image/"),
        `every <img> is a data URI, got "${src.slice(0, 40)}"`,
      );
    }
  } finally {
    element.remove();
  }
});

test("the tutorial's first step is the copy, and then the whole route shows", async (t) => {
  const written = [];
  const clipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (value) => void written.push(value) },
  });
  t.after(() => {
    if (clipboard === undefined) delete globalThis.navigator.clipboard;
    else Object.defineProperty(globalThis.navigator, "clipboard", clipboard);
  });
  const paymentHash = "c".repeat(64);
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-tutorial-copy", 21_000),
    "/checkouts": () => checkoutBody("order-tutorial-copy", 21_000, paymentHash),
    "/payments/check": () => ({ payment_hash: paymentHash, status: "pending" }),
  });
  const element = mount({ reference: "order-tutorial-copy", prefix: "/openreceive" });
  const part = (name) => element.shadowRoot?.querySelector(`[part="${name}"]`);
  const all = (name) => [...element.shadowRoot.querySelectorAll(`[part="${name}"]`)];

  try {
    const tile = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'),
      { label: "method grid" },
    );
    tile.click();
    const open = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-provider-tutorial="strike"]'),
      { label: "Strike's tutorial button" },
    );
    open.click();
    await untilLocal(() => part("tutorial-copy"), { label: "the Copy invoice button" });
    assert.deepEqual(written, [], "opening the tutorial copies nothing");

    assert.equal(all("tutorial-step").length, 4);
    assert.ok(all("tutorial-step").every((row) => row.className.includes("opacity-40")));
    assert.equal(all("tutorial-frame").length, 0);
    assert.ok(!part("tutorial-done"), "Done waits for the copy");

    part("tutorial-copy").click();
    await untilLocal(() => written.length === 1, { label: "the copy" });
    assert.deepEqual(written, [`lnbc-${paymentHash}`]);
    await untilLocal(() => part("tutorial-copy-label").textContent === "✓ Invoice copied", {
      label: "the copied note",
    });

    // The whole route shows at once, each step directly above its own picture.
    assert.doesNotMatch(part("tutorial-copy").className, /btn-lg/);
    assert.ok(all("tutorial-step").every((row) => !row.className.includes("opacity-40")));
    assert.equal(all("tutorial-frame").length, 4);
    assert.ok(
      all("tutorial-step").every(
        (row) => row.nextElementSibling?.getAttribute("part") === "tutorial-frame",
      ),
    );
    assert.ok(part("tutorial-done"), "Done appears once the steps do");
  } finally {
    element.remove();
  }
});

test("a browser that refuses the copy leaves the payer a way on", async (t) => {
  const clipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => Promise.reject(new Error("NotAllowedError")) },
  });
  const execCommand = document.execCommand;
  document.execCommand = () => false;
  t.after(() => {
    document.execCommand = execCommand;
    if (clipboard === undefined) delete globalThis.navigator.clipboard;
    else Object.defineProperty(globalThis.navigator, "clipboard", clipboard);
  });
  const paymentHash = "d".repeat(64);
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-tutorial-refused", 21_000),
    "/checkouts": () => checkoutBody("order-tutorial-refused", 21_000, paymentHash),
    "/payments/check": () => ({ payment_hash: paymentHash, status: "pending" }),
  });
  const element = mount({ reference: "order-tutorial-refused", prefix: "/openreceive" });
  const part = (name) => element.shadowRoot?.querySelector(`[part="${name}"]`);
  const all = (name) => [...element.shadowRoot.querySelectorAll(`[part="${name}"]`)];
  const errors = [];
  element.addEventListener("openreceive-error", (event) => errors.push(event));
  try {
    (
      await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'), {
        label: "method grid",
      })
    ).click();
    (
      await untilLocal(
        () => element.shadowRoot?.querySelector('[data-or-provider-tutorial="strike"]'),
        { label: "Strike's tutorial button" },
      )
    ).click();
    (await untilLocal(() => part("tutorial-copy"), { label: "Copy invoice" })).click();
    const field = await untilLocal(() => part("tutorial-invoice"), { label: "the invoice field" });
    assert.equal(field.value, `lnbc-${paymentHash}`);
    assert.ok(field.readOnly);
    assert.equal(all("tutorial-frame").length, 4, "the steps opened");
    assert.ok(part("tutorial-done"), "Done appears");
    assert.ok(!part("tutorial-copy"), "the button that failed is gone");
    assert.equal(errors.length, 0, "the payer goes on, so the host hears no error");
  } finally {
    element.remove();
  }
});

test("a refused Copy invoice says so on the button", async (t) => {
  // The click used to change nothing on the screen, which reads as a copy that
  // worked until the paste comes up empty.
  const clipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => Promise.reject(new Error("NotAllowedError")) },
  });
  const execCommand = document.execCommand;
  document.execCommand = () => false;
  t.after(() => {
    document.execCommand = execCommand;
    if (clipboard === undefined) delete globalThis.navigator.clipboard;
    else Object.defineProperty(globalThis.navigator, "clipboard", clipboard);
  });
  const paymentHash = "7".repeat(64);
  globalThis.fetch = createFetchStub({
    "/payments/check": () => ({ payment_hash: paymentHash, status: "pending" }),
  });
  const element = mount({
    reference: "order-copy-refused",
    prefix: "/openreceive",
    "payment-wizard": "false",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": String(Math.floor(Date.now() / 1000) + 900),
  });
  const errors = [];
  let copies = 0;
  element.addEventListener("openreceive-error", (event) => errors.push(event));
  element.addEventListener("openreceive-copy", () => {
    copies += 1;
  });
  try {
    const button = await untilLocal(() => element.shadowRoot?.querySelector('[part="copy"]'), {
      label: "Copy invoice",
    });
    assert.match(button.textContent, /Copy invoice/);
    button.click();
    await untilLocal(() => button.textContent.includes("Copy failed"), {
      label: "the refusal on the button",
    });
    assert.equal(errors.length, 1, "the host still hears the error");
    assert.equal(copies, 0);
    assert.ok(button.querySelector("[data-or-copied-icon]") === null, "no check mark");
  } finally {
    element.remove();
  }
});

test("the older copy command stands in when the clipboard API refuses", async (t) => {
  const clipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: undefined,
  });
  const execCommand = document.execCommand;
  const copied = [];
  document.execCommand = (command) => {
    copied.push([command, document.querySelector("textarea")?.value]);
    return true;
  };
  t.after(() => {
    document.execCommand = execCommand;
    if (clipboard === undefined) delete globalThis.navigator.clipboard;
    else Object.defineProperty(globalThis.navigator, "clipboard", clipboard);
  });
  const paymentHash = "e".repeat(64);
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-tutorial-fallback", 21_000),
    "/checkouts": () => checkoutBody("order-tutorial-fallback", 21_000, paymentHash),
    "/payments/check": () => ({ payment_hash: paymentHash, status: "pending" }),
  });
  const element = mount({ reference: "order-tutorial-fallback", prefix: "/openreceive" });
  const part = (name) => element.shadowRoot?.querySelector(`[part="${name}"]`);
  try {
    (
      await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'), {
        label: "method grid",
      })
    ).click();
    (
      await untilLocal(
        () => element.shadowRoot?.querySelector('[data-or-provider-tutorial="strike"]'),
        { label: "Strike's tutorial button" },
      )
    ).click();
    (await untilLocal(() => part("tutorial-copy"), { label: "Copy invoice" })).click();
    await untilLocal(() => part("tutorial-copy-label")?.textContent === "✓ Invoice copied", {
      label: "the copied note",
    });
    assert.deepEqual(copied, [["copy", `lnbc-${paymentHash}`]]);
    assert.ok(document.querySelector("textarea") === null, "the helper field is gone");
  } finally {
    element.remove();
  }
});

// The payment icons are compiled into @openreceive/browser and drawn inline in
// the shadow root — no `<img>`, no request, nothing for the host to serve — and
// labelled for assistive tech from the tile.
test("the wizard icons are inline SVG", async () => {
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-inline-icons", 21_000),
    "/payments/check": () => ({ status: "pending" }),
  });
  const element = mount({ reference: "order-inline-icons", prefix: "/openreceive" });

  try {
    const tile = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'),
      { label: "method grid" },
    );
    const inline = tile.querySelector('svg[role="img"]');
    assert.ok(inline, "the Bitcoin tile draws its icon as inline SVG");
    assert.equal(inline.getAttribute("aria-label"), "Bitcoin");
    assert.ok(tile.querySelector("img") === null);
    const imgSources = [...element.shadowRoot.querySelectorAll("img")].map((img) =>
      img.getAttribute("src"),
    );
    assert.ok(!imgSources.some((src) => src?.includes("assets/icons/")));
  } finally {
    element.remove();
  }
});

// The host's order description reaches the element the only way it can: off the
// prepare response, through the snapshot. There is deliberately no attribute for
// it — an attribute would let the payer write the copy next to the amount.
test("the order description rides the prepare response into the element", async () => {
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => ({
      ...prepareBody("order-described", 21_000),
      description: "2 kg Ataulfo mangoes",
    }),
    "/payments/check": () => ({ status: "pending" }),
  });
  const element = mount({ reference: "order-described", prefix: "/openreceive" });
  try {
    await untilLocal(
      () => element.shadowRoot?.querySelector("[data-openreceive-order-description]"),
      { label: "order description" },
    );
    assert.match(element.shadowRoot?.innerHTML ?? "", /2 kg Ataulfo mangoes/);
  } finally {
    element.remove();
  }
});

test("the order description survives the Lightning mint in the element", async () => {
  // The description rides two response shapes — beside the price on
  // /checkouts/prepare, and as a sibling of `checkout` on /checkouts — so the
  // mint is the transition that drops it if only the first one is folded in.
  const paymentHash = "b".repeat(64);
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => ({
      ...prepareBody("order-mint-described", 21_000),
      description: "2 kg Ataulfo mangoes",
    }),
    "/checkouts": () => ({
      checkout: {
        reference: "order-mint-described",
        payment_hash: paymentHash,
        bolt11: `lnbc-${paymentHash}`,
        amount_msats: 21_000,
        expires_at: Math.floor(Date.now() / 1000) + 900,
      },
      description: "2 kg Ataulfo mangoes",
      payment_methods: [],
    }),
    "/payments/check": () => ({ status: "pending" }),
  });
  const element = mount({ reference: "order-mint-described", prefix: "/openreceive" });
  try {
    await untilLocal(
      () => element.shadowRoot?.querySelector("[data-openreceive-order-description]"),
      { label: "description before the mint" },
    );
    const bitcoin = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'),
      { label: "bitcoin tile" },
    );
    bitcoin.click();
    await untilLocal(() => element.getAttribute("invoice") !== null, { label: "minted" });
    await flush(20);
    assert.ok(
      element.shadowRoot?.querySelector("[data-openreceive-order-description]"),
      "the description must survive the mint",
    );
  } finally {
    element.remove();
  }
});

// `csrf-header` (A6): the header NAME the page's `<meta name="csrf-token">`
// value is sent under. The default, X-CSRF-Token, is what Rails and Laravel
// read; Django reads X-CSRFToken and WordPress REST reads X-WP-Nonce, and a
// host on those stacks has no other way to make the packaged checkout pass
// its forgery check. Every request the element makes must carry it: prepare,
// the mint, and the status poll — and the poll must pick up a changed value,
// since the controller's status fetcher captured the name when it was built.
test("csrf-header renames the CSRF header on every request the element makes", async () => {
  const meta = document.createElement("meta");
  meta.setAttribute("name", "csrf-token");
  meta.setAttribute("content", "tok-django");
  document.head.appendChild(meta);
  const requests = [];
  const paymentHash = "e".repeat(64);
  const routes = {
    "/checkouts/prepare": () => prepareBody("order-csrf", 21_000),
    "/checkouts": () => checkoutBody("order-csrf", 21_000, paymentHash),
    "/payments/check": () => ({ status: "pending" }),
  };
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input), "http://elements.local").pathname;
    requests.push({ path, headers: init?.headers ?? {} });
    const handler = Object.entries(routes).find(([suffix]) => path.endsWith(suffix))?.[1];
    if (handler === undefined) throw new Error(`Unexpected request to ${path}`);
    return jsonResponse(await handler());
  };
  const element = mount({
    reference: "order-csrf",
    prefix: "/openreceive",
    "csrf-header": "X-CSRFToken",
  });
  const on = (suffix) => requests.filter((request) => request.path.endsWith(suffix));

  try {
    const bitcoin = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'),
      { label: "Bitcoin method tile" },
    );
    assert.equal(on("/checkouts/prepare")[0].headers["X-CSRFToken"], "tok-django");
    assert.equal(on("/checkouts/prepare")[0].headers["X-CSRF-Token"], undefined);

    bitcoin.click();
    await untilLocal(() => element.getAttribute("invoice") !== null, { label: "minted invoice" });
    assert.equal(on("/checkouts")[0].headers["X-CSRFToken"], "tok-django");
    await untilLocal(() => on("/payments/check").length > 0, { label: "first status poll" });
    assert.equal(on("/payments/check")[0].headers["X-CSRFToken"], "tok-django");

    // Observed: a changed name restarts the controller, and the next poll
    // carries the new header rather than the one captured at build time.
    const before = on("/payments/check").length;
    element.setAttribute("csrf-header", "X-WP-Nonce");
    await untilLocal(() => on("/payments/check").length > before, { label: "poll after rename" });
    const latest = on("/payments/check").at(-1);
    assert.equal(latest.headers["X-WP-Nonce"], "tok-django");
    assert.equal(latest.headers["X-CSRFToken"], undefined);
  } finally {
    element.remove();
    meta.remove();
  }
});

test("a remembered swap opens its refund panel without another create", async () => {
  const hash = "f".repeat(64);
  const status = { ...swapStartBody("SOL_SOL", hash).swap, provider_state: "refund_required" };
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAsset("order-return", "SOL_SOL"),
    "/swaps/status": () => status,
    "/payments/check": () => ({ payment_hash: hash, status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({
    reference: "order-return",
    prefix: "/openreceive",
    "resume-payment-hash": hash,
  });
  try {
    await untilLocal(() => element.shadowRoot?.textContent.includes("Refund needed"), {
      label: "restored refund panel",
    });
    assert.equal(fetchStub.pathCount("/swaps"), 0);
    assert.equal(fetchStub.pathCount("/checkouts"), 0);
  } finally {
    element.remove();
  }
});

test("identity changes discard delayed Lightning instructions and old finally cannot clear a newer mint", async () => {
  const mints = [];
  const fetchStub = createFetchStub({
    "/checkouts/prepare": (body) => prepareBody(body.reference, 21000),
    "/checkouts": (body) => {
      const request = deferred();
      mints.push({ ...request, reference: body.reference });
      return request.promise;
    },
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "A", prefix: "/one" });
  try {
    (
      await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'))
    ).click();
    await untilLocal(() => mints.length === 1);
    element.setAttribute("reference", "B");
    (
      await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'))
    ).click();
    await untilLocal(() => mints.length === 2);
    mints[0].resolve(checkoutBody("A", 21000, "a".repeat(64)));
    await flush();
    assert.equal(element.getAttribute("reference"), "B");
    assert.equal(element.getAttribute("invoice"), null);
    assert.doesNotMatch(element.shadowRoot.innerHTML, /lnbc-a{64}/);
    assert.match(element.shadowRoot.textContent, /Preparing payment/);
    mints[1].resolve(checkoutBody("B", 21000, "b".repeat(64)));
    await untilLocal(() => element.getAttribute("invoice")?.includes("b".repeat(64)));
    element.setAttribute("prefix", "/two");
    await untilLocal(() => fetchStub.calls.some((c) => c.path === "/two/checkouts/prepare"));
    assert.equal(element.getAttribute("invoice"), null);
  } finally {
    element.remove();
  }
});

for (const delayed of ["quote", "create"])
  test(`element identity discards obsolete swap ${delayed}`, async () => {
    const pending = deferred();
    const fetchStub = createFetchStub({
      "/checkouts/prepare": (body) => prepareBodyWithSwapAsset(body.reference, "SOL_SOL"),
      "/swaps/quote": (body) =>
        delayed === "quote" ? pending.promise : swapQuoteBody(body.pay_in_asset),
      "/swaps": () => pending.promise,
      "/payments/check": () => ({ status: "pending" }),
    });
    globalThis.fetch = fetchStub;
    const element = mount({ reference: "A", prefix: "/openreceive" });
    try {
      // The tile asks for the amount and Continue's start quotes again, so the
      // held quote is held twice: once for the picker, once for the start.
      await payWithCoin(element, "SOL", "SOL_SOL");
      await untilLocal(() =>
        delayed === "quote"
          ? fetchStub.pathCount("/swaps/quote") === 2
          : fetchStub.pathCount("/swaps") === 1,
      );
      element.setAttribute("reference", "B");
      await untilLocal(() =>
        fetchStub.calls.some((c) => c.path.endsWith("/prepare") && c.body.reference === "B"),
      );
      pending.resolve(
        delayed === "quote" ? swapQuoteBody("SOL_SOL") : swapStartBody("SOL_SOL", "a".repeat(64)),
      );
      await flush();
      assert.equal(element.getAttribute("reference"), "B");
      assert.doesNotMatch(element.shadowRoot.innerHTML, /SoLDeposit/);
      if (delayed === "quote") assert.equal(fetchStub.pathCount("/swaps"), 0);
      assert.equal(
        fetchStub.calls.some(
          (c) => c.body?.reference === "B" && c.body?.payment_hash === "a".repeat(64),
        ),
        false,
      );
    } finally {
      element.remove();
    }
  });

test("a remembered Lightning attempt opens its invoice without a swap-status request", async () => {
  const hash = "d".repeat(64);
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-lightning-return", 21000),
    "/checkouts": () => checkoutBody("order-lightning-return", 21000, hash),
    "/payments/check": () => ({ payment_hash: hash, status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({
    reference: "order-lightning-return",
    prefix: "/openreceive",
    "resume-payment-hash": hash,
    "resume-payment-rail": "lightning",
  });
  try {
    await untilLocal(() => element.shadowRoot?.textContent.includes("Switch payment method"), {
      label: "resumed Lightning invoice",
    });
    assert.equal(fetchStub.pathCount("/swaps/status"), 0);
    assert.equal(fetchStub.pathCount("/checkouts"), 1);
    assert.match(element.shadowRoot.textContent, /Switch payment method/);
  } finally {
    element.remove();
  }
});

test("a paid order reopened with the Lightning resume attributes shows the receipt", async () => {
  // WooCommerce and EDD render the resume attributes from a row that was still
  // pending; by the time the page prepares, the payment has landed. The server
  // answers a create for a paid order with 409, so none may be sent.
  const hash = "c".repeat(64);
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => ({
      ...prepareBody("order-paid-return", 21_000),
      paid: {
        payment_hash: hash,
        rail: "lightning",
        bolt11: `lnbc-${hash}`,
        paid_at: Math.floor(Date.now() / 1000),
      },
    }),
    "/checkouts": () =>
      new ErrorAnswer(409, { code: "CONFLICT", message: "This order is already paid." }),
    "/payments/check": () => ({ payment_hash: hash, status: "settled" }),
  });
  globalThis.fetch = fetchStub;
  let settled = 0;
  let errors = 0;
  const element = document.createElement("openreceive-checkout");
  element.addEventListener("openreceive-settled", () => {
    settled += 1;
  });
  element.addEventListener("openreceive-error", () => {
    errors += 1;
  });
  for (const [name, value] of Object.entries({
    reference: "order-paid-return",
    prefix: "/openreceive",
    "resume-payment-hash": hash,
    "resume-payment-rail": "lightning",
  })) {
    element.setAttribute(name, value);
  }
  document.body.appendChild(element);
  try {
    await untilLocal(() => element.shadowRoot?.textContent.includes("Payment received"), {
      label: "receipt",
    });
    await flush();
    assert.equal(fetchStub.pathCount("/checkouts"), 0, "a paid order mints nothing");
    assert.equal(settled, 1, "the settled event fires once");
    assert.equal(errors, 0);
    assert.doesNotMatch(element.shadowRoot.textContent, /Could not start checkout/);
  } finally {
    element.remove();
  }
});

test("a Lightning resume the server refuses opens the method grid, not an error", async () => {
  // The payer can still start a fresh payment, as after a refused swap resume.
  const hash = "c".repeat(64);
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-stale-return", 21_000),
    "/checkouts": () =>
      new ErrorAnswer(503, {
        code: "WALLET_UNAVAILABLE",
        message: "Configured NWC relays are unavailable.",
        retryable: true,
      }),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  let errors = 0;
  const element = document.createElement("openreceive-checkout");
  element.addEventListener("openreceive-error", () => {
    errors += 1;
  });
  for (const [name, value] of Object.entries({
    reference: "order-stale-return",
    prefix: "/openreceive",
    "resume-payment-hash": hash,
    "resume-payment-rail": "lightning",
  })) {
    element.setAttribute(name, value);
  }
  document.body.appendChild(element);
  try {
    await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'), {
      label: "method grid",
    });
    await flush();
    assert.equal(fetchStub.pathCount("/checkouts"), 1, "the refused resume is not repeated");
    assert.equal(errors, 0);
    assert.doesNotMatch(element.shadowRoot.textContent, /Could not/);
  } finally {
    element.remove();
  }
});

/**
 * A create-mode element on its "Invoice expired" screen: an expired Lightning
 * invoice reopened through the resume attributes. `ended` swaps in another
 * way for the invoice to be over: what the wallet says of it, and how long its
 * own clock still has.
 */
async function mountExpiredResume(reference, ended = { status: "expired", expiresIn: -60 }) {
  const paymentHash = "e".repeat(64);
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBody(reference, 21_000),
    "/checkouts": () => ({
      checkout: {
        ...checkoutBody(reference, 21_000, paymentHash).checkout,
        expires_at: Math.floor(Date.now() / 1000) + ended.expiresIn,
      },
    }),
    "/payments/check": () => ({ payment_hash: paymentHash, status: ended.status }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({
    reference,
    prefix: "/openreceive",
    "resume-payment-hash": paymentHash,
    "resume-payment-rail": "lightning",
  });
  const startOver = await untilLocal(
    () => element.shadowRoot?.querySelector('[part="start-over"]'),
    {
      label: "expired screen",
    },
  );
  return { element, fetchStub, startOver };
}

test("Start over with no host listener prepares the same order again", async () => {
  // The Express starter renders a bare <openreceive-checkout>: a payer back at an
  // expired QR used to click a button that only dispatched an event nobody heard.
  const { element, fetchStub, startOver } = await mountExpiredResume("order-late");
  try {
    const prepares = fetchStub.pathCount("/checkouts/prepare");
    const checkouts = fetchStub.pathCount("/checkouts");
    startOver.click();
    await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'), {
      label: "method grid after Start over",
    });
    assert.equal(fetchStub.pathCount("/checkouts/prepare"), prepares + 1);
    // A fresh start: the expired attempt the payer walked away from is not reopened.
    assert.equal(fetchStub.pathCount("/checkouts"), checkouts);
    assert.doesNotMatch(element.shadowRoot.innerHTML, /Invoice expired/);
  } finally {
    element.remove();
  }
});

test("an invoice the wallet reports failed gets the expired screen and its Start over", async () => {
  // Fifteen minutes are left on the invoice, and it can never be paid. The
  // checkout used to stop asking and keep the QR code up, with no way on.
  const { element, fetchStub, startOver } = await mountExpiredResume("order-failed", {
    status: "failed",
    expiresIn: 900,
  });
  try {
    const root = element.shadowRoot;
    assert.equal(element.getAttribute("status"), "failed", "the host still reads the truth");
    assert.equal(
      root.querySelector('[part="status"] strong').textContent,
      "Invoice no longer valid",
    );
    assert.match(root.querySelector('[part="status"]').textContent, /Create a fresh invoice/);
    for (const part of ["qr", "copy", "countdown", "spinner", "invoice-title", "wizard"]) {
      assert.ok(root.querySelector(`[part="${part}"]`) === null, `no ${part} on a dead invoice`);
    }
    assert.doesNotMatch(root.textContent, /Waiting for payment|Invoice expires in/);
    // The badge is the expired one; the attribute keeps the engine's word.
    const badge = root.querySelector('[part="state"]');
    assert.equal(badge.getAttribute("data-state"), "failed");
    assert.equal(badge.textContent, "Expired");

    const prepares = fetchStub.pathCount("/checkouts/prepare");
    const checkouts = fetchStub.pathCount("/checkouts");
    startOver.click();
    await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'), {
      label: "method grid after Start over",
    });
    assert.equal(fetchStub.pathCount("/checkouts/prepare"), prepares + 1);
    // A fresh start: the failed attempt is not reopened.
    assert.equal(fetchStub.pathCount("/checkouts"), checkouts);
    assert.doesNotMatch(element.shadowRoot.innerHTML, /Invoice no longer valid/);
    assert.notEqual(element.getAttribute("status"), "failed");
  } finally {
    element.remove();
  }
});

test("a host listener that calls preventDefault() replaces the built-in restart", async () => {
  const { element, fetchStub, startOver } = await mountExpiredResume("order-late-host");
  let heard = 0;
  element.addEventListener("openreceive-start-over", (event) => {
    heard += 1;
    event.preventDefault();
  });
  try {
    const prepares = fetchStub.pathCount("/checkouts/prepare");
    startOver.click();
    await flush(6);
    assert.equal(heard, 1);
    assert.equal(fetchStub.pathCount("/checkouts/prepare"), prepares);
    assert.match(element.shadowRoot.innerHTML, /Invoice expired/);
  } finally {
    element.remove();
  }
});

test("a wrapper's onStartOver cancels the element's own restart", async () => {
  // Vue, Svelte and Angular hand `onStartOver` to the element as a listener. A
  // host that passes one replaces the built-in restart, as in React.
  const { createCheckoutElementListeners } = await import("../packages/js/browser/src/headless.ts");
  let heard = 0;
  const listeners = createCheckoutElementListeners({
    onStartOver: () => {
      heard += 1;
    },
  });
  const event = new CustomEvent("openreceive-start-over", { cancelable: true });
  listeners["openreceive-start-over"](event);
  assert.equal(heard, 1);
  assert.equal(event.defaultPrevented, true);
  assert.equal(createCheckoutElementListeners({})["openreceive-start-over"], undefined);
});

test("a reopened Lightning invoice asks for its status once", async () => {
  // The resume published the invoice and started the poll; the code after it
  // then wrote the same attributes and started a second controller, so every
  // reopened invoice sent two status requests at once.
  const hash = "d".repeat(64);
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-resume-once", 21_000),
    "/checkouts": () => checkoutBody("order-resume-once", 21_000, hash),
    "/payments/check": () => ({ payment_hash: hash, status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({
    reference: "order-resume-once",
    prefix: "/openreceive",
    "resume-payment-hash": hash,
    "resume-payment-rail": "lightning",
  });
  try {
    await untilLocal(() => element.shadowRoot?.querySelector('[part="copy"]'), {
      label: "resumed Lightning invoice",
    });
    await flush(10);
    assert.equal(fetchStub.pathCount("/payments/check"), 1);
    assert.equal(fetchStub.pathCount("/checkouts"), 1);
  } finally {
    element.remove();
  }
});

test("a reopened invoice about to expire is replaced by the new one, and stays replaced", async () => {
  // The resume hands back an invoice with under a minute left, so the element
  // asks for a fresh one. The older invoice's attributes were then written
  // back over it: the payer was shown, and the poll watched, the dying invoice.
  const first = "1".repeat(64);
  const second = "2".repeat(64);
  let mints = 0;
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-resume-late", 21_000),
    "/checkouts": () => {
      mints += 1;
      if (mints > 1) return checkoutBody("order-resume-late", 21_000, second);
      const soon = checkoutBody("order-resume-late", 21_000, first);
      soon.checkout.expires_at = Math.floor(Date.now() / 1000) + 30;
      return soon;
    },
    "/payments/check": (body) => ({ payment_hash: body.payment_hash, status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({
    reference: "order-resume-late",
    prefix: "/openreceive",
    "resume-payment-hash": first,
    "resume-payment-rail": "lightning",
  });
  try {
    await untilLocal(() => element.getAttribute("invoice") === `lnbc-${second}`, {
      label: "the fresh invoice",
    });
    await flush(10);
    assert.equal(element.getAttribute("invoice"), `lnbc-${second}`);
    assert.equal(element.getAttribute("payment-hash"), second);
    const watched = fetchStub.calls
      .filter((call) => call.path.endsWith("/payments/check"))
      .map((call) => call.body.payment_hash);
    assert.deepEqual(watched, [second], "only the fresh invoice is watched");
  } finally {
    element.remove();
  }
});

test("one failed status request is one openreceive-error", async () => {
  // The controller reports a failed reload itself; the element's own catch on
  // the same promise reported it a second time.
  const paymentHash = "7".repeat(64);
  const fetchStub = createFetchStub({
    "/payments/check": () =>
      new ErrorAnswer(503, { code: "WALLET_UNAVAILABLE", message: "down", retryable: true }),
  });
  globalThis.fetch = fetchStub;
  let errors = 0;
  const element = document.createElement("openreceive-checkout");
  element.addEventListener("openreceive-error", () => {
    errors += 1;
  });
  for (const [name, value] of Object.entries({
    reference: "order-one-error",
    prefix: "/openreceive",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": String(Math.floor(Date.now() / 1000) + 900),
  })) {
    element.setAttribute(name, value);
  }
  document.body.appendChild(element);
  try {
    await untilLocal(() => errors > 0, { label: "the error event" });
    await flush(10);
    assert.equal(fetchStub.pathCount("/payments/check"), 1);
    assert.equal(errors, 1);
  } finally {
    element.remove();
  }
});

/** A create-mode element on a SOL deposit panel; `swap` overrides the started attempt. */
async function mountSwapDeposit(reference, { swap = {}, status = {}, routes = {} } = {}) {
  const paymentHash = "c".repeat(64);
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAsset(reference, "SOL_SOL"),
    "/swaps/quote": (body) => swapQuoteBody(body.pay_in_asset),
    "/swaps/status": () => ({ provider_state: "awaiting_deposit", ...status }),
    "/swaps": () => ({ swap: { ...swapStartBody("SOL_SOL", paymentHash).swap, ...swap } }),
    "/payments/check": (body) => ({ payment_hash: body.payment_hash, status: "pending" }),
    ...routes,
  });
  globalThis.fetch = fetchStub;
  const element = mount({ reference, prefix: "/openreceive" });
  await payWithCoin(element, "SOL", "SOL_SOL");
  await untilLocal(() => element.shadowRoot?.querySelector('[data-or-breadcrumb="swap-asset"]'), {
    label: "swap panel",
  });
  return { element, fetchStub, paymentHash };
}

test('"Pay with Lightning instead" opens the Lightning invoice it made', async () => {
  // The button dismissed the swap and minted an invoice, then left the payer
  // on the method list with nothing to scan: the invoice was hidden behind it.
  const lightningHash = "9".repeat(64);
  const { element, fetchStub } = await mountSwapDeposit("order-swap-to-lightning", {
    routes: {
      "/checkouts": () => checkoutBody("order-swap-to-lightning", 5_000_000, lightningHash),
    },
  });
  try {
    (
      await untilLocal(() => element.shadowRoot?.querySelector("[data-or-swap-back]"), {
        label: "Pay with Lightning instead",
      })
    ).click();
    await untilLocal(() => element.shadowRoot?.querySelector('[part="copy"]'), {
      label: "the Lightning invoice on screen",
    });
    assert.ok(element.shadowRoot.querySelector('[part="qr"]') !== null, "the QR is shown");
    assert.equal(element.getAttribute("invoice"), `lnbc-${lightningHash}`);
    assert.equal(fetchStub.pathCount("/checkouts"), 1);
    assert.doesNotMatch(element.shadowRoot.innerHTML, /SoLDeposit/);
  } finally {
    element.remove();
  }
});

test('"Switch payment method" on an expired swap shows the payment methods', async () => {
  // The expired checkout drew no method list unless the swap was on screen, and
  // with no Lightning invoice there was nothing else to draw: a blank checkout.
  const { element } = await mountSwapDeposit("order-swap-expired-switch", {
    swap: { provider_state: "expired", provider_expires_at: Math.floor(Date.now() / 1000) - 5 },
    status: { provider_state: "expired" },
  });
  try {
    await untilLocal(() => element.getAttribute("status") === "expired", {
      label: "expired swap",
    });
    element.shadowRoot.querySelector('[data-or-breadcrumb="swap-asset"]').click();
    await flush(4);
    assert.ok(
      element.shadowRoot.querySelector('[data-or-method="bitcoin"]') !== null,
      "the Bitcoin tile",
    );
    assert.ok(
      element.shadowRoot.querySelector('[data-or-picker-select="swap:SOL"]') !== null,
      "the coin tile",
    );
  } finally {
    element.remove();
  }
});

test("a swap that settles is announced once, in the words on the receipt", async (t) => {
  // The swap's own "Payment complete" and the receipt's "Payment received"
  // were both written to the live region in the same moment.
  let paid = false;
  const { element } = await mountSwapDeposit("order-swap-settles", {
    swap: { provider_state: "exchanging" },
    routes: {
      "/swaps/status": () => ({ provider_state: paid ? "completed" : "exchanging" }),
      "/payments/check": (body) => ({
        payment_hash: body.payment_hash,
        status: paid ? "settled" : "pending",
      }),
    },
  });
  element.setAttribute("poll-interval-ms", "20");
  const announcer = await untilLocal(() => element.shadowRoot?.querySelector('[part="announcer"]'));
  const said = [];
  const observer = new MutationObserver(() => {
    if (announcer.textContent !== "") said.push(announcer.textContent);
  });
  observer.observe(announcer, { childList: true, characterData: true, subtree: true });
  t.after(() => observer.disconnect());
  try {
    await flush(10);
    paid = true;
    await untilLocal(() => said.includes("Payment received"), { label: "the receipt announced" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(said, ["Payment received"]);
  } finally {
    element.remove();
  }
});

test('polling="false" shows no "Loading currencies": no status read will bring the list', async () => {
  const fetchStub = createFetchStub({ "/payments/check": () => ({ status: "pending" }) });
  globalThis.fetch = fetchStub;
  const paymentHash = "b".repeat(64);
  const element = mount({
    reference: "order-no-poll-loader",
    prefix: "/openreceive",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": String(Math.floor(Date.now() / 1000) + 900),
    polling: "false",
  });
  try {
    await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'), {
      label: "method grid",
    });
    await flush(6);
    assert.ok(element.shadowRoot.querySelector('[part="currencies-loading"]') === null);
    assert.equal(fetchStub.pathCount("/payments/check"), 0);
  } finally {
    element.remove();
  }
});

test("a resume hash set on a checkout that is already open restarts nothing", async () => {
  // The resume attributes say which attempt to reopen when the checkout OPENS.
  // A host that saves the attempt from openreceive-state and writes it straight
  // back made the element rebuild its poll and ask for the status again.
  const paymentHash = "e".repeat(64);
  const fetchStub = createFetchStub({
    "/payments/check": () => ({ payment_hash: paymentHash, status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({
    reference: "order-late-resume",
    prefix: "/openreceive",
    "invoice-id": paymentHash,
    invoice: `lnbc-${paymentHash}`,
    "payment-hash": paymentHash,
    "amount-msats": "21000",
    "expires-at": String(Math.floor(Date.now() / 1000) + 900),
  });
  try {
    await untilLocal(() => fetchStub.pathCount("/payments/check") === 1, {
      label: "the first status request",
    });
    await flush(6);
    element.setAttribute("resume-payment-hash", paymentHash);
    element.setAttribute("resume-payment-rail", "lightning");
    await flush(10);
    assert.equal(fetchStub.pathCount("/payments/check"), 1);
  } finally {
    element.remove();
  }
});

test("a wallet walkthrough that the receipt replaced is closed, not left waiting", async (t) => {
  // The payment settled while the walkthrough was open: its dialog went with
  // the wizard, but the element still counted it open. The Back-button watcher
  // stayed armed, so the next Back on an Android phone did nothing at all.
  const watchers = [];
  const hadWatcher = "CloseWatcher" in globalThis;
  const previousWatcher = globalThis.CloseWatcher;
  globalThis.CloseWatcher = class {
    onclose = null;
    destroyed = false;
    constructor() {
      watchers.push(this);
    }
    destroy() {
      this.destroyed = true;
    }
  };
  t.after(() => {
    if (hadWatcher) globalThis.CloseWatcher = previousWatcher;
    else delete globalThis.CloseWatcher;
  });
  const hash = "f".repeat(64);
  let paid = false;
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-tutorial-settles", 21_000),
    "/checkouts": () => checkoutBody("order-tutorial-settles", 21_000, hash),
    "/payments/check": () => ({ payment_hash: hash, status: paid ? "settled" : "pending" }),
  });
  const element = mount({
    reference: "order-tutorial-settles",
    prefix: "/openreceive",
    "poll-interval-ms": "20",
  });
  try {
    (
      await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'), {
        label: "method grid",
      })
    ).click();
    (
      await untilLocal(
        () => element.shadowRoot?.querySelector('[data-or-provider-tutorial="strike"]'),
        { label: "Strike's tutorial button" },
      )
    ).click();
    await untilLocal(() => element.shadowRoot?.querySelector('[part="tutorial"]'), {
      label: "tutorial dialog",
    });
    assert.equal(watchers.length, 1);
    assert.equal(watchers[0].destroyed, false);
    paid = true;
    await untilLocal(() => element.getAttribute("status") === "settled", { label: "the receipt" });
    await flush(6);
    assert.ok(element.shadowRoot.querySelector('[part="tutorial"]') === null);
    assert.equal(watchers[0].destroyed, true, "Back is the page's again");
    assert.equal(watchers.length, 1);
  } finally {
    element.remove();
  }
});

test("a refund failure is not shown again on the next order's refund form", async () => {
  // The message under the refund field outlived the order it was about: an
  // element re-pointed at another order drew the old failure on a fresh form.
  const hash = "f".repeat(64);
  const status = { ...swapStartBody("SOL_SOL", hash).swap, provider_state: "refund_required" };
  const fetchStub = createFetchStub({
    "/checkouts/prepare": (body) => prepareBodyWithSwapAsset(body.reference, "SOL_SOL"),
    "/swaps/status": () => status,
    "/swaps/refunds": () =>
      new ErrorAnswer(503, { code: "INTERNAL", message: "unreachable", retryable: true }),
    "/payments/check": () => ({ payment_hash: hash, status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mount({
    reference: "order-refund-a",
    prefix: "/openreceive",
    "resume-payment-hash": hash,
  });
  const shownError = () => {
    const error = element.shadowRoot?.querySelector("[data-or-swap-refund-error]");
    return error !== null && error !== undefined && !error.hasAttribute("hidden");
  };
  try {
    const input = await untilLocal(
      () => element.shadowRoot?.querySelector('input[name="refund_address"]'),
      { label: "the refund form" },
    );
    input.value = "So11111111111111111111111111111111111111112";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    // Review, then confirm: the confirmation is the request that fails.
    const review = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-swap-refund-confirm="true"]'),
      { label: "the refund review" },
    );
    review.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await untilLocal(shownError, { label: "the failure under the field" });

    element.setAttribute("reference", "order-refund-b");
    await untilLocal(
      () =>
        fetchStub.calls.some(
          (call) => call.path.endsWith("/swaps/status") && call.body.reference === "order-refund-b",
        ),
      { label: "the next order's swap" },
    );
    await untilLocal(() => element.shadowRoot?.querySelector('input[name="refund_address"]'), {
      label: "the next order's refund form",
    });
    await flush(6);
    assert.equal(shownError(), false);
    assert.equal(
      element.shadowRoot.querySelector('input[name="refund_address"]').value,
      "",
      "nor is the address typed for the order before",
    );
  } finally {
    element.remove();
  }
});

test("a wrapper given a snapshot whose attempt is a swap opens that swap, not the method list", async () => {
  // The element has no attributes for a swap attempt, so a wrapper handed a
  // snapshot with only a swap wrote `reference` and nothing else: the payer who
  // had a deposit address, or had already sent the coins, was asked to choose
  // how to pay. The shell now names the attempt to reopen.
  const { createCheckoutShellModel } = await import("../packages/js/browser/src/headless.ts");
  const hash = "d".repeat(64);
  const started = swapStartBody("SOL_SOL", hash).swap;
  const swapInvoice = {
    invoice_id: hash,
    payment_hash: hash,
    rail: "swap",
    amount_msats: 5_000_000,
    transaction_state: "pending",
    swap: {
      provider: started.provider,
      pay_in_asset: started.pay_in_asset,
      deposit_address: started.deposit_address,
      deposit_amount: started.deposit_amount,
      provider_state: started.provider_state,
      provider_expires_at: started.provider_expires_at,
    },
  };
  const snapshot = {
    checkout_id: "or_chk_wrapper_swap",
    reference: "order-wrapper-swap",
    status: "open",
    amount_msats: 5_000_000,
    active: swapInvoice,
    invoices: [swapInvoice],
  };
  const fetchStub = createFetchStub({
    "/checkouts/prepare": () => prepareBodyWithSwapAsset("order-wrapper-swap", "SOL_SOL"),
    "/swaps/status": () => started,
    "/payments/check": () => ({ payment_hash: hash, status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const shell = createCheckoutShellModel(snapshot, { prefix: "/openreceive" });
  const element = document.createElement(shell.checkout.tagName);
  for (const [name, value] of Object.entries(shell.checkout.attributes)) {
    if (value !== undefined) element.setAttribute(name, value);
  }
  document.body.appendChild(element);
  try {
    await untilLocal(() => element.shadowRoot?.innerHTML.includes("SoLDeposit"), {
      label: "the swap's deposit panel",
    });
    assert.equal(fetchStub.pathCount("/swaps"), 0, "no second swap is started");
    assert.equal(fetchStub.pathCount("/checkouts"), 0);
    assert.equal(element.getAttribute("resume-payment-hash"), hash);
  } finally {
    element.remove();
  }

  // The host's own choice wins, and a paid order is left to the prepare.
  assert.equal(
    createCheckoutShellModel(snapshot, {
      prefix: "/openreceive",
      resumePaymentHash: "e".repeat(64),
    }).checkout.attributes["resume-payment-hash"],
    "e".repeat(64),
  );
  const paid = { ...swapInvoice, transaction_state: "settled" };
  assert.equal(
    createCheckoutShellModel(
      { ...snapshot, status: "paid", active: paid, invoices: [paid] },
      { prefix: "/openreceive" },
    ).checkout.attributes["resume-payment-hash"],
    undefined,
  );
});

// ---------------------------------------------------------------- refund-only
//
// `refund-only` puts the element on an order that takes no payment any more.
// It may ask `swaps/status` and nothing else, and it shows the swap's refund
// screens or nothing at all: no method list, no way to start a payment, no
// error panel. The route table below has no prepare, create or payment-check
// route, so any of those requests fails the test by itself.

const REFUND_ONLY_HASH = "9".repeat(64);
const SOL_REFUND_ADDRESS = "So11111111111111111111111111111111111111112";

function refundOnlySwap(providerState, overrides = {}) {
  return {
    ...swapStartBody("SOL_SOL", REFUND_ONLY_HASH).swap,
    provider_state: providerState,
    // A late deposit: the payment window closed before the coins arrived.
    provider_expires_at: Math.floor(Date.now() / 1000) - 3600,
    ...(providerState.startsWith("refund") ? { refund_reason: "late_deposit" } : {}),
    ...overrides,
  };
}

function mountRefundOnly(reference, attributes = {}) {
  return mount({
    reference,
    prefix: "/openreceive",
    "resume-payment-hash": REFUND_ONLY_HASH,
    "refund-only": "",
    ...attributes,
  });
}

/** Nothing of the element is on the page: no rendered child, and `hidden`. */
function showsNothing(element) {
  const root = element.shadowRoot;
  return (root === null || root.childElementCount === 0) && element.hasAttribute("hidden");
}

/** Count the events a host page would act on. */
function countEvents(element) {
  const seen = { settled: 0, state: 0, error: 0 };
  element.addEventListener("openreceive-settled", () => {
    seen.settled += 1;
  });
  element.addEventListener("openreceive-state", () => {
    seen.state += 1;
  });
  element.addEventListener("openreceive-error", () => {
    seen.error += 1;
  });
  return seen;
}

test("refund-only: a refund that is owed shows its form and nothing else, from one request", async () => {
  const fetchStub = createFetchStub({
    "/swaps/status": () => refundOnlySwap("refund_required"),
  });
  globalThis.fetch = fetchStub;
  const element = document.createElement("openreceive-checkout");
  const seen = countEvents(element);
  for (const [name, value] of Object.entries({
    reference: "order-closed",
    prefix: "/openreceive",
    "resume-payment-hash": REFUND_ONLY_HASH,
    "refund-only": "",
  })) {
    element.setAttribute(name, value);
  }
  document.body.appendChild(element);
  try {
    assert.ok(showsNothing(element), "nothing shows while the request is out");
    await untilLocal(() => element.shadowRoot?.querySelector('input[name="refund_address"]'), {
      label: "the refund form",
    });
    await flush(10);
    assert.deepEqual(
      fetchStub.calls.map((call) => [call.path, call.body]),
      [
        [
          "/openreceive/swaps/status",
          { reference: "order-closed", payment_hash: REFUND_ONLY_HASH },
        ],
      ],
      "one request, to swaps/status, for the attempt the host named",
    );
    assert.equal(element.hasAttribute("hidden"), false);
    const root = element.shadowRoot;
    assert.match(root.textContent, /Refund needed/);
    assert.equal(root.querySelectorAll('[part="swap-panel"]').length, 1);
    for (const [selector, what] of [
      ["[data-or-swap-back]", "back to Lightning button"],
      ["[data-or-breadcrumb]", "switch-payment-method breadcrumb"],
      ['[part="start-over"]', "Start over button"],
      ["[data-or-method]", "method tile"],
      ["[data-or-picker-select]", "coin tile"],
      ["[data-or-swap-start]", "way to start a swap"],
      ['[part="sats-detail"]', "amount caption"],
      ['[part="payment-layout"]', "Lightning layout"],
      ['[part="keep-order"]', "order note"],
      ["slot", "order slot"],
    ]) {
      assert.equal(root.querySelectorAll(selector).length, 0, `no ${what}`);
    }
    // Nothing the element wrote back describes an invoice.
    for (const name of ["invoice", "invoice-id", "status", "expires-at", "payment-hash"]) {
      assert.equal(element.getAttribute(name), null, `no ${name} attribute`);
    }
    assert.deepEqual(seen, { settled: 0, state: 0, error: 0 });
  } finally {
    element.remove();
  }
});

test("refund-only: every state but a refund, and every failed first request, shows nothing", async () => {
  const answers = {
    "an unused swap that expired": () => refundOnlySwap("expired"),
    "a swap that completed": () => refundOnlySwap("completed"),
    "a swap still waiting for its deposit": () => refundOnlySwap("awaiting_deposit"),
    "a swap that needs support": () => refundOnlySwap("attention"),
    "an attempt the server does not know": () =>
      new ErrorAnswer(404, { code: "NOT_FOUND", message: "No such attempt." }),
    "a visitor the shop turns away": () =>
      new ErrorAnswer(403, { code: "FORBIDDEN", message: "Not yours." }),
    "a provider outage": () => PROVIDER_UNREACHABLE,
    "a network failure": () => {
      throw new TypeError("Failed to fetch");
    },
  };
  for (const [label, answer] of Object.entries(answers)) {
    const fetchStub = createFetchStub({ "/swaps/status": answer });
    globalThis.fetch = fetchStub;
    const element = mountRefundOnly("order-closed");
    const seen = countEvents(element);
    try {
      await untilLocal(() => fetchStub.pathCount("/swaps/status") === 1, {
        label: `the status request (${label})`,
      });
      await flush(10);
      assert.ok(showsNothing(element), `${label}: an empty root, and hidden`);
      assert.equal(fetchStub.calls.length, 1, `${label}: no retry and no other request`);
      assert.deepEqual(seen, { settled: 0, state: 0, error: 0 }, `${label}: nothing is reported`);
    } finally {
      element.remove();
    }
  }

  // Without the attempt's hash there is nothing to ask about.
  const fetchStub = createFetchStub({});
  globalThis.fetch = fetchStub;
  const element = mount({ reference: "order-closed", prefix: "/openreceive", "refund-only": "" });
  try {
    await flush(10);
    assert.ok(showsNothing(element));
    assert.equal(fetchStub.calls.length, 0);
  } finally {
    element.remove();
  }
});

test("refund-only: review then confirm posts the refund and ends on the pending screen", async () => {
  let providerState = "refund_required";
  const fetchStub = createFetchStub({
    "/swaps/status": () => refundOnlySwap(providerState),
    "/swaps/refunds": (body) => {
      providerState = "refund_pending";
      return refundOnlySwap(providerState, { refund_address: body.refund_address });
    },
  });
  globalThis.fetch = fetchStub;
  const element = mountRefundOnly("order-closed");
  const seen = countEvents(element);
  try {
    const input = await untilLocal(
      () => element.shadowRoot?.querySelector('input[name="refund_address"]'),
      { label: "the refund form" },
    );
    input.value = SOL_REFUND_ADDRESS;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    const review = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-swap-refund-confirm="true"]'),
      { label: "the refund review" },
    );
    assert.match(
      element.shadowRoot.textContent,
      new RegExp(`Confirm refund to ${SOL_REFUND_ADDRESS}`),
    );
    assert.equal(fetchStub.pathCount("/swaps/refunds"), 0, "a review sends no refund");

    review.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await untilLocal(() => /Refund pending/.test(element.shadowRoot?.textContent ?? ""), {
      label: "the refund-pending screen",
    });
    assert.deepEqual(
      fetchStub.calls
        .filter((call) => call.path.endsWith("/swaps/refunds"))
        .map((call) => call.body),
      [
        {
          reference: "order-closed",
          payment_hash: REFUND_ONLY_HASH,
          refund_address: SOL_REFUND_ADDRESS,
        },
      ],
      "one refund, to the address the payer confirmed",
    );
    assert.ok(
      element.shadowRoot.querySelector('input[name="refund_address"]') === null,
      "no form is left to send a second refund from",
    );
    assert.ok(element.shadowRoot.querySelector("[data-or-breadcrumb]") === null);
    assert.ok(element.shadowRoot.querySelector("[data-or-swap-back]") === null);
    assert.equal(element.hasAttribute("hidden"), false);
    assert.ok(
      fetchStub.calls.every(
        (call) => call.path.endsWith("/swaps/status") || call.path.endsWith("/swaps/refunds"),
      ),
      "and never a prepare, a create or a payment check",
    );
    assert.deepEqual(seen, { settled: 0, state: 0, error: 0 });
  } finally {
    element.remove();
  }
});

test("refund-only: polls swaps/status alone, stops at refunded, and keeps its screen through an outage", async () => {
  // refund_pending, then an outage, then refunded: the screen up when the
  // outage starts is the screen through it.
  const answers = [
    () => refundOnlySwap("refund_pending", { refund_address: SOL_REFUND_ADDRESS }),
    () => PROVIDER_UNREACHABLE,
    () => PROVIDER_UNREACHABLE,
    () => PROVIDER_UNREACHABLE,
    () => PROVIDER_UNREACHABLE,
    () =>
      refundOnlySwap("refunded", { refund_address: SOL_REFUND_ADDRESS, refund_tx_id: "refundtx1" }),
  ];
  let asked = 0;
  const fetchStub = createFetchStub({
    "/swaps/status": () => {
      const answer = answers[Math.min(asked, answers.length - 1)];
      asked += 1;
      return answer();
    },
  });
  globalThis.fetch = fetchStub;
  const element = mountRefundOnly("order-closed", { "poll-interval-ms": "10" });
  const seen = countEvents(element);
  try {
    await untilLocal(() => /Refund pending/.test(element.shadowRoot?.textContent ?? ""), {
      label: "the refund-pending screen",
    });
    await untilLocal(() => asked >= 4, { label: "polls during the outage", timeoutMs: 20_000 });
    assert.match(element.shadowRoot.textContent, /Refund pending/, "the last screen stays up");
    assert.doesNotMatch(element.shadowRoot.textContent, /Needs attention|unavailable/i);
    assert.equal(element.hasAttribute("hidden"), false);
    assert.ok(seen.error > 0, "the host hears of the outage");

    await untilLocal(() => /Refunded/.test(element.shadowRoot?.textContent ?? ""), {
      label: "the refunded screen",
      timeoutMs: 20_000,
    });
    const askedAtRefunded = asked;
    await flush(40);
    assert.equal(asked, askedAtRefunded, "the poll stops at refunded");
    assert.ok(fetchStub.calls.every((call) => call.path.endsWith("/swaps/status")));
    assert.equal(seen.settled, 0);
    assert.equal(seen.state, 0);
  } finally {
    element.remove();
  }
});

test("refund-only: polls every 15 seconds unless the host sets a pace", async (t) => {
  const intervals = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (callback, ms, ...rest) => {
    intervals.push(ms);
    return realSetInterval(callback, ms, ...rest);
  };
  t.after(() => {
    globalThis.setInterval = realSetInterval;
  });
  globalThis.fetch = createFetchStub({
    "/swaps/status": () => refundOnlySwap("refund_required"),
  });
  const element = mountRefundOnly("order-closed");
  try {
    await untilLocal(() => element.shadowRoot?.querySelector('input[name="refund_address"]'), {
      label: "the refund form",
    });
    assert.deepEqual(intervals, [15_000], "one timer: the status poll");
  } finally {
    element.remove();
  }
});

test("refund-only: a swap the provider takes out of the refund states leaves the page", async () => {
  let providerState = "refund_required";
  const fetchStub = createFetchStub({ "/swaps/status": () => refundOnlySwap(providerState) });
  globalThis.fetch = fetchStub;
  const element = mountRefundOnly("order-closed", { "poll-interval-ms": "10" });
  try {
    await untilLocal(() => element.shadowRoot?.querySelector('input[name="refund_address"]'), {
      label: "the refund form",
    });
    providerState = "attention";
    await untilLocal(() => showsNothing(element), { label: "the element to leave the page" });
    const asked = fetchStub.calls.length;
    await flush(40);
    assert.equal(fetchStub.calls.length, asked, "and it stops asking");
    assert.ok(element.shadowRoot.querySelector("[data-or-swap-back]") === null);
  } finally {
    element.remove();
  }
});

test("refund-only: the attribute picks the start, whenever it arrives and when it changes", async () => {
  // Set last, on a connected element, as a wrapper or DOM code does: the
  // prepare must not have gone out before it arrived.
  const fetchStub = createFetchStub({
    "/checkouts/prepare": (body) => prepareBody(body.reference, 21_000),
    "/swaps/status": () => refundOnlySwap("refund_required"),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = document.createElement("openreceive-checkout");
  document.body.appendChild(element);
  try {
    element.setAttribute("reference", "order-closed");
    element.setAttribute("prefix", "/openreceive");
    element.setAttribute("resume-payment-hash", REFUND_ONLY_HASH);
    element.setAttribute("refund-only", "");
    await untilLocal(() => element.shadowRoot?.querySelector('input[name="refund_address"]'), {
      label: "the refund form",
    });
    await flush(6);
    assert.equal(fetchStub.pathCount("/checkouts/prepare"), 0);
    assert.equal(fetchStub.pathCount("/swaps/status"), 1);

    // Removed: the element starts over as an ordinary checkout, and shows.
    element.removeAttribute("refund-only");
    element.removeAttribute("resume-payment-hash");
    await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'), {
      label: "the method list",
    });
    assert.equal(element.hasAttribute("hidden"), false);
    assert.equal(fetchStub.pathCount("/checkouts/prepare"), 1);
    assert.ok(element.shadowRoot.querySelector('input[name="refund_address"]') === null);

    // Set again: back to the refund screens, with one more status request.
    const statusBefore = fetchStub.pathCount("/swaps/status");
    element.setAttribute("resume-payment-hash", REFUND_ONLY_HASH);
    element.setAttribute("refund-only", "");
    assert.ok(showsNothing(element), "hidden again until the answer is in");
    await untilLocal(() => element.shadowRoot?.querySelector('input[name="refund_address"]'), {
      label: "the refund form again",
    });
    assert.equal(fetchStub.pathCount("/swaps/status"), statusBefore + 1);
    assert.equal(fetchStub.pathCount("/checkouts/prepare"), 1);
    assert.ok(element.shadowRoot.querySelector("[data-or-method]") === null);
  } finally {
    element.remove();
  }
});

test("refund-only: a status change is read out, and focus follows a payer who is in the form", async () => {
  let providerState = "refund_required";
  globalThis.fetch = createFetchStub({
    "/swaps/status": () => refundOnlySwap(providerState),
    "/swaps/refunds": (body) => {
      providerState = "refund_pending";
      return refundOnlySwap(providerState, { refund_address: body.refund_address });
    },
  });
  const element = mountRefundOnly("order-closed");
  try {
    const input = await untilLocal(
      () => element.shadowRoot?.querySelector('input[name="refund_address"]'),
      { label: "the refund form" },
    );
    const announcer = element.shadowRoot.querySelector('[part="announcer"]');
    assert.equal(announcer?.getAttribute("role"), "status");
    assert.equal(announcer?.getAttribute("aria-live"), "polite");
    assert.ok(element.shadowRoot.querySelector('[role="alert"]'), "the refund heading is an alert");
    // The page's own focus is not taken by a screen that arrives on its own.
    assert.ok(element.shadowRoot.activeElement === null);

    input.focus();
    input.value = SOL_REFUND_ADDRESS;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    const review = await untilLocal(
      () => element.shadowRoot?.querySelector('[data-or-swap-refund-confirm="true"]'),
      { label: "the refund review" },
    );
    const confirm = review.querySelector('button[type="submit"]');
    assert.ok(element.shadowRoot.activeElement === confirm, "focus moves to Confirm refund");

    review.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await untilLocal(() => /Refund pending/.test(element.shadowRoot?.textContent ?? ""), {
      label: "the refund-pending screen",
    });
    await untilLocal(
      () =>
        element.shadowRoot.querySelector('[part="announcer"]')?.textContent === "Refund pending",
      { label: "the announcement" },
    );
    const heading = element.shadowRoot.querySelector("[data-openreceive-step]");
    assert.ok(element.shadowRoot.activeElement === heading, "and then to the new heading");
  } finally {
    element.remove();
  }
});

test("refund-only: a new resume-payment-hash is a new attempt; the same order written back is not", async () => {
  const otherHash = "8".repeat(64);
  const fetchStub = createFetchStub({
    "/swaps/status": (body) =>
      body.payment_hash === otherHash
        ? refundOnlySwap("refund_pending", { payment_hash: otherHash })
        : refundOnlySwap("refund_required"),
  });
  globalThis.fetch = fetchStub;
  const element = mountRefundOnly("order-closed");
  try {
    await untilLocal(() => element.shadowRoot?.querySelector('input[name="refund_address"]'), {
      label: "the refund form",
    });
    // A wrapper that re-renders writes the same values again.
    element.setAttribute("reference", "order-closed");
    element.setAttribute("resume-payment-hash", REFUND_ONLY_HASH);
    element.setAttribute("refund-only", "");
    await flush(10);
    assert.equal(fetchStub.calls.length, 1, "the same values start nothing");

    element.setAttribute("resume-payment-hash", otherHash);
    assert.ok(showsNothing(element), "the old attempt's screen is gone at once");
    await untilLocal(() => /Refund pending/.test(element.shadowRoot?.textContent ?? ""), {
      label: "the other attempt's screen",
    });
    assert.deepEqual(
      fetchStub.calls.map((call) => call.body.payment_hash),
      [REFUND_ONLY_HASH, otherHash],
    );
    assert.ok(element.shadowRoot.querySelector('input[name="refund_address"]') === null);
  } finally {
    element.remove();
  }
});

test("refund-only: a mode changed while the element is off the page starts clean when it returns", async () => {
  const fetchStub = createFetchStub({
    "/checkouts/prepare": (body) => prepareBody(body.reference, 21_000),
    "/swaps/status": () => refundOnlySwap("refund_required"),
    "/payments/check": () => ({ status: "pending" }),
  });
  globalThis.fetch = fetchStub;
  const element = mountRefundOnly("order-closed");
  try {
    await untilLocal(() => element.shadowRoot?.querySelector('input[name="refund_address"]'), {
      label: "the refund form",
    });
    // Off the page and back, unchanged: the same screen at once, and the poll
    // restarts with one status read, as an ordinary checkout's does.
    element.remove();
    document.body.appendChild(element);
    assert.ok(element.shadowRoot.querySelector('input[name="refund_address"]') !== null);
    assert.equal(element.hasAttribute("hidden"), false);
    await flush(10);
    assert.equal(fetchStub.pathCount("/swaps/status"), 2);
    assert.equal(fetchStub.calls.length, 2);

    element.remove();
    element.removeAttribute("refund-only");
    element.removeAttribute("resume-payment-hash");
    document.body.appendChild(element);
    await untilLocal(() => element.shadowRoot?.querySelector('[data-or-method="bitcoin"]'), {
      label: "the method list",
    });
    assert.equal(element.hasAttribute("hidden"), false);
    assert.ok(element.shadowRoot.querySelector('input[name="refund_address"]') === null);
    assert.ok(element.shadowRoot.querySelector('[part="swap-panel"]') === null);
    assert.equal(fetchStub.pathCount("/checkouts/prepare"), 1);
  } finally {
    element.remove();
  }
});

test("refund-only: the refund screens name this page as the way back, with or without `resumable`", async () => {
  const { checkoutLabels } = await import("../packages/js/browser/src/headless.ts");
  globalThis.fetch = createFetchStub({
    "/swaps/status": () => refundOnlySwap("refund_required"),
  });
  // The mode is printed on the order's own page: that page is the address to
  // return to, and a host should not have to say so. Only a host that says
  // the page will NOT be there gets the "do not close this tab" wording.
  for (const [attributes, bookmark] of [
    [{}, true],
    [{ resumable: "true" }, true],
    [{ resumable: "" }, true],
    [{ resumable: "false" }, false],
    // `sync-url` does nothing in this mode, either way.
    [{ "sync-url": "false" }, true],
  ]) {
    const element = mountRefundOnly("order-closed", attributes);
    try {
      await untilLocal(() => element.shadowRoot?.querySelector('input[name="refund_address"]'), {
        label: "the refund form",
      });
      const text = element.shadowRoot.textContent;
      const said = JSON.stringify(attributes);
      assert.equal(text.includes(checkoutLabels.refundReturnWarning), bookmark, said);
      assert.equal(text.includes(checkoutLabels.refundNoReturnWarning), !bookmark, said);
      assert.equal(text.includes(checkoutLabels.refundReturnUrlLabel), bookmark, said);
    } finally {
      element.remove();
    }
  }
});

test("refund-only: an ordinary checkout still infers the way back from its own attributes", async () => {
  const { checkoutLabels } = await import("../packages/js/browser/src/headless.ts");
  // The same screen in an ordinary checkout, which may sit on any page: no
  // `resumable`, no route, so it has no address to promise.
  globalThis.fetch = createFetchStub({
    "/checkouts/prepare": () => prepareBody("order-open", 21_000),
    "/swaps/status": () => refundOnlySwap("refund_required"),
  });
  const element = mount({
    reference: "order-open",
    prefix: "/openreceive",
    "resume-payment-hash": REFUND_ONLY_HASH,
  });
  try {
    await untilLocal(() => element.shadowRoot?.querySelector('input[name="refund_address"]'), {
      label: "the refund form",
    });
    const text = element.shadowRoot.textContent;
    assert.ok(text.includes(checkoutLabels.refundNoReturnWarning));
    assert.ok(!text.includes(checkoutLabels.refundReturnWarning));
  } finally {
    element.remove();
  }
});

test("the refund form is a form of the checkout's own when the page wraps the checkout in a form", async () => {
  // What a browser does with `<form>` inside a form cannot be seen here: this
  // DOM keeps the tag either way (tests/real-browser-reopen.test.mjs is where
  // it is seen). This pins the rest: the element's forms and their controls
  // belong to the shadow root, and a submit in there never reaches the page's.
  globalThis.fetch = createFetchStub({
    "/swaps/status": () => refundOnlySwap("refund_required"),
  });
  const hostForm = document.createElement("form");
  hostForm.id = "adminForm";
  let hostSubmits = 0;
  hostForm.addEventListener("submit", (event) => {
    hostSubmits += 1;
    event.preventDefault();
  });
  document.body.appendChild(hostForm);
  const element = document.createElement("openreceive-checkout");
  for (const [name, value] of Object.entries({
    reference: "order-closed",
    prefix: "/openreceive",
    "resume-payment-hash": REFUND_ONLY_HASH,
    "refund-only": "",
  })) {
    element.setAttribute(name, value);
  }
  hostForm.appendChild(element);
  try {
    const input = await untilLocal(
      () => element.shadowRoot?.querySelector('input[name="refund_address"]'),
      { label: "the refund form" },
    );
    const form = element.shadowRoot.querySelector("form");
    assert.ok(form !== null, "the shadow root holds a form");
    assert.ok(form.contains(input), "with the address field in it");
    assert.ok(form.querySelector('button[type="submit"]') !== null, "and its button");
    input.value = SOL_REFUND_ADDRESS;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await untilLocal(() => /Confirm refund to/.test(element.shadowRoot.textContent), {
      label: "the review step",
    });
    assert.equal(hostSubmits, 0, "the page's form saw no submit");
  } finally {
    hostForm.remove();
  }
});
