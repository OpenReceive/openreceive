// A payer comes back: the order's state on the server, met by a browser that
// remembers nothing.
//
// The suite's lifecycle tests keep one page open from the first click to the
// receipt, against a fake wallet that answers instantly. Users found the bugs
// in what is left: the order was paid and the tab closed (issue 122), the
// second visit is on another device, and two requests overlap because a real
// wallet takes time to answer (issue 137's second half). So every case here
// opens a fresh browser context on an order that already has history, and the
// wallet answers late, as one behind a relay does.

import assert from "node:assert/strict";
import test from "node:test";
import {
  checkoutTag,
  closeEngines,
  createLab,
  documentHtml,
  launchEngine,
  openTab,
  requestedEngines,
  STANDALONE_SCRIPT,
} from "./helpers/real-browser-lab.mjs";
import { KNOWN_OPEN, whileOpen } from "./helpers/known-issues.mjs";
import { wrapperBundle } from "./helpers/real-browser-bundles.mjs";

process.env.LOG_LEVEL ??= "error";
test.after(closeEngines);

const REFERENCE = "order-returning";
const TILE = '[data-or-method="bitcoin"]';
const PAID = /Payment (complete|received)/;
/** A wallet behind a relay: slow enough that a second request arrives while the first waits. */
const WALLET_LATENCY_MS = 150;

const open = (id) => (KNOWN_OPEN[id] === undefined ? undefined : id);

/** Count the checkout's `openreceive-settled` events; it does not bubble, so capture. */
function countSettled() {
  window.settledEvents = 0;
  document.addEventListener(
    "openreceive-settled",
    () => {
      window.settledEvents += 1;
    },
    true,
  );
}

/** The two ways a returning payer's page usually gets its tag. */
const PAGES = [
  {
    name: "tag in the HTML, as the store plugins and guides print it",
    upgradesWithPrefix: true,
    html: (attributes) =>
      documentHtml({
        body: `${checkoutTag(attributes)}\n<script type="module" src="${STANDALONE_SCRIPT}"></script>`,
      }),
  },
  {
    name: "tag created by script once the element is defined",
    upgradesWithPrefix: false,
    html: (attributes) =>
      documentHtml({
        body: `<main id="slot"></main><script type="module">
import "${STANDALONE_SCRIPT}";
const checkout = document.createElement("openreceive-checkout");
for (const [name, value] of Object.entries(${JSON.stringify(attributes)})) checkout.setAttribute(name, value);
document.getElementById("slot").appendChild(checkout);
</script>`,
      }),
  },
];

async function visit(browser, lab, html) {
  const tab = await openTab(browser, lab);
  await tab.context.addInitScript(countSettled);
  await tab.page.goto(lab.page(html));
  return tab;
}

async function labWithOrder() {
  const lab = await createLab({ prefix: "/pay", walletLatencyMs: WALLET_LATENCY_MS });
  lab.stack.addOrder(REFERENCE, 2100);
  return lab;
}

const attributes = (lab) => ({ reference: REFERENCE, prefix: lab.prefix, resumable: "true" });

/** No request the page made may have been refused, lost or complained about. */
function assertCleanVisit(tab, label) {
  assert.deepEqual(tab.seen.refused, [], `${label}: no request may be refused`);
  assert.deepEqual(tab.seen.complaints, [], `${label}: nothing may reach the console`);
}

/**
 * Issue 122, and issue 137's symptom: paid on an earlier visit, reopened where
 * nothing is remembered. The payer must land on the receipt.
 */
async function paidOrderReopened(t, browser, page) {
  const lab = await labWithOrder();
  try {
    const { checkout } = await lab.stack.postJson("/checkouts", { reference: REFERENCE });
    lab.stack.wallet.settleInvoice({ payment_hash: checkout.payment_hash });

    const tab = await visit(browser, lab, page.html(attributes(lab)));
    try {
      const element = tab.page.locator("openreceive-checkout");
      // With two prepares the first claims the wallet scan and the second,
      // answered while that scan waits on the wallet, says unpaid. Which answer
      // the page ends on depends on whether the browser sent the request it
      // aborted (Chromium does; WebKit and Firefox do not): a race, so `sometimes`.
      await whileOpen(
        t,
        page.upgradesWithPrefix ? open("issue-137") : undefined,
        async () => {
          await assert.doesNotReject(
            element.getByText(PAID).first().waitFor({ state: "visible", timeout: 5_000 }),
            "the payer already paid: the receipt must show",
          );
          assert.equal(await element.locator(TILE).count(), 0, "a paid order offers no way to pay");
          assert.equal(await element.getByRole("alert").count(), 0, "no error on the page");
          assert.equal(
            await tab.page.evaluate(() => window.settledEvents),
            1,
            "settled fires once",
          );
        },
        { sometimes: true },
      );
      assert.equal(lab.servedTo("/checkouts").length, 0, "the page must not try to mint");
      assert.equal(lab.stack.wallet.listInvoices().length, 1, "nothing new was minted");
      assert.equal(lab.stack.settlements.length, 1, "the shop was told once that it was paid");
      assertCleanVisit(tab, "the return visit");
    } finally {
      await tab.close();
    }
  } finally {
    await lab.close();
  }
}

/**
 * The invoice is open and unpaid; the payer opens the order again elsewhere
 * (phone after desktop). They must get the SAME invoice: a second one would let
 * them pay twice, and the first would stay open in the wallet. Paying it must
 * reach both places, and the shop once.
 */
async function unpaidOrderOpenedTwice(browser, page) {
  const lab = await labWithOrder();
  const tabs = [];
  try {
    for (const place of ["first", "second"]) {
      const tab = await visit(browser, lab, page.html(attributes(lab)));
      tabs.push(tab);
      const element = tab.page.locator("openreceive-checkout");
      await element.locator(TILE).click();
      await element
        .getByRole("button", { name: /Copy invoice/i })
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      assert.equal(
        lab.stack.wallet.listInvoices().length,
        1,
        `after the ${place} place opened the order the wallet must hold one invoice`,
      );
    }
    const minted = lab
      .servedTo("/checkouts")
      .filter((entry) => entry.status === 201 || entry.status === 200)
      .map((entry) => entry.body.checkout.payment_hash);
    assert.equal(minted.length, 2, "each place asked for the invoice");
    assert.equal(new Set(minted).size, 1, "both places were handed the same invoice");

    lab.stack.wallet.settleInvoice({ payment_hash: minted[0] });
    await Promise.all(
      tabs.map((tab) =>
        tab.page
          .locator("openreceive-checkout")
          .getByText(PAID)
          .first()
          .waitFor({ state: "visible", timeout: 20_000 }),
      ),
    );
    for (const [index, tab] of tabs.entries()) {
      assert.equal(
        await tab.page.evaluate(() => window.settledEvents),
        1,
        `place ${index + 1}: settled fires once`,
      );
      assertCleanVisit(tab, `place ${index + 1}`);
    }
    assert.equal(lab.stack.settlements.length, 1, "the shop was told once that it was paid");
  } finally {
    for (const tab of tabs) await tab.close();
    await lab.close();
  }
}

/**
 * The wallet reports the open invoice failed while its clock still runs: it can
 * never be paid. The page used to stop asking and keep the QR code and the
 * countdown up, with nothing to press. It must take the invoice away and leave
 * one action, and that action must end in an invoice that can be paid.
 */
async function failedInvoiceStartsOver(browser, page) {
  const lab = await labWithOrder();
  try {
    const tab = await visit(browser, lab, page.html(attributes(lab)));
    try {
      const element = tab.page.locator("openreceive-checkout");
      const copy = element.getByRole("button", { name: /Copy invoice/i }).first();
      await element.locator(TILE).click();
      await copy.waitFor({ state: "visible", timeout: 15_000 });
      const [failed] = lab.stack.wallet.listInvoices();
      assert.ok(
        failed.expires_at > Math.floor(Date.now() / 1000) + 60,
        "the invoice's own clock is still running",
      );
      // The payer is working in the checkout: the keyboard is on its button.
      await copy.focus();
      lab.stack.wallet.failInvoice({ payment_hash: failed.payment_hash });

      const startOver = element.getByRole("button", { name: "Start over" });
      await startOver.waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(
        await element.locator('[part="status"] strong').textContent(),
        "Invoice no longer valid",
      );
      // Read out too, a moment after the screen changed.
      await element
        .locator('[part="announcer"]', { hasText: "Invoice no longer valid" })
        .waitFor({ state: "attached", timeout: 5_000 });
      for (const part of ["qr", "copy", "countdown", "spinner", "wizard"]) {
        assert.equal(
          await element.locator(`[part="${part}"]`).count(),
          0,
          `a dead invoice shows no ${part}`,
        );
      }
      assert.equal(await element.getByText(/Waiting for payment/).count(), 0);
      assert.equal(
        await startOver.evaluate((button) => button.getRootNode().activeElement === button),
        true,
        "focus lands on the one action left",
      );
      assert.equal(lab.stack.wallet.listInvoices().length, 1, "nothing is minted until asked");

      await startOver.click();
      await element.locator(TILE).click();
      await copy.waitFor({ state: "visible", timeout: 15_000 });
      const invoices = lab.stack.wallet.listInvoices();
      assert.equal(invoices.length, 2, "Start over ends in a new invoice");
      const fresh = invoices.at(-1);
      assert.notEqual(fresh.payment_hash, failed.payment_hash);
      assert.equal(
        await element.getAttribute("payment-hash"),
        fresh.payment_hash,
        "the page holds the new invoice, not the failed one",
      );

      lab.stack.wallet.settleInvoice({ payment_hash: fresh.payment_hash });
      await element.getByText(PAID).first().waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await tab.page.evaluate(() => window.settledEvents), 1, "settled fires once");
      assert.equal(lab.stack.settlements.length, 1, "the shop was told once that it was paid");
      assertCleanVisit(tab, "the visit");
    } finally {
      await tab.close();
    }
  } finally {
    await lab.close();
  }
}

// ------------------------------------------------------- refunds on a closed order
//
// The order is closed, and one of its swap attempts owes the payer a refund:
// they started a swap, paid by Lightning instead, and the coins for the swap
// arrived late. The shop's page for a closed order prints a `refund-only`
// checkout for that attempt. An ordinary checkout cannot serve it: prepare
// answers a paid order with its receipt.

const TRON_REFUND_ADDRESS = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

/** A shop that, like a real one, quotes no price for an order that is paid. */
async function labWithClosedOrders() {
  return createLab({
    prefix: "/pay",
    walletLatencyMs: WALLET_LATENCY_MS,
    nullPriceOncePaid: true,
  });
}

/** Start a USDT swap for the order on the server, as an earlier visit did. */
async function startedSwap(lab, reference) {
  const { swap } = await lab.stack.postJson("/swaps", { reference, pay_in_asset: "USDT_TRON" });
  return { paymentHash: swap.payment_hash, providerOrderId: swap.provider_order_id };
}

/** Pay the order by Lightning and wait until the shop was told. */
async function payByLightning(lab, reference) {
  const { checkout } = await lab.stack.postJson("/checkouts", { reference });
  lab.stack.wallet.settleInvoice({ payment_hash: checkout.payment_hash });
  const deadline = Date.now() + 30_000;
  while (lab.stack.settlements.length === 0) {
    assert.ok(Date.now() < deadline, "the shop never learned of the payment");
    await lab.stack.postJson("/payments/check", { reference, payment_hash: checkout.payment_hash });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const refundOnlyAttributes = (lab, reference, paymentHash, page) => ({
  "refund-only": "",
  // Printed by a server that wants no flash; the element takes it off itself.
  ...(page.upgradesWithPrefix ? { hidden: "" } : {}),
  reference,
  prefix: lab.prefix,
  resumable: "true",
  "resume-payment-hash": paymentHash,
});

/** Every `fetch` the page made, as "METHOD route" with the prefix cut off. */
async function pageRequests(tab, lab) {
  return (await tab.fetches()).map(
    (call) => `${call.method} ${call.path.slice(lab.prefix.length)}`,
  );
}

/**
 * A paid order whose older swap attempt must be refunded, opened where nothing
 * is remembered. The refund form shows with nothing else around it, the payer
 * sends the refund, and the order is not touched.
 */
async function closedOrderRefund(browser, page) {
  const lab = await labWithClosedOrders();
  const provider = lab.stack.swapProvider;
  try {
    lab.stack.addOrder(REFERENCE, 2100);
    const swap = await startedSwap(lab, REFERENCE);
    await payByLightning(lab, REFERENCE);
    // The deposit for the swap arrived after all: the provider must return it.
    provider.forceRefundRequired({ providerOrderId: swap.providerOrderId });
    const refundsBefore = lab.servedTo("/swaps/refunds").length;

    const tab = await visit(
      browser,
      lab,
      page.html(refundOnlyAttributes(lab, REFERENCE, swap.paymentHash, page)),
    );
    try {
      const element = tab.page.locator("openreceive-checkout");
      await element
        .getByText("Refund needed")
        .first()
        .waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await element.getAttribute("hidden"), null, "the element shows itself");
      assert.deepEqual(
        await pageRequests(tab, lab),
        ["POST /swaps/status"],
        "one request opens it",
      );
      for (const [selector, what] of [
        [TILE, "method tile"],
        ["[data-or-method]", "payment method"],
        ["[data-or-swap-back]", "way back to Lightning"],
        ["[data-or-breadcrumb]", "breadcrumb"],
        ['[part="start-over"]', "Start over"],
        ['[part="qr"]', "QR code"],
        ['[part="sats-detail"]', "amount"],
      ]) {
        assert.equal(
          await element.locator(selector).count(),
          0,
          `a refund-only page has no ${what}`,
        );
      }
      assert.equal(await element.getByText(PAID).count(), 0, "and not the order's receipt");

      await element.getByPlaceholder("Tron refund address").fill(TRON_REFUND_ADDRESS);
      await element.getByRole("button", { name: "Review refund address" }).click();
      await element
        .getByText(`Confirm refund to ${TRON_REFUND_ADDRESS}.`)
        .waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(provider.refundCalls.length, 0, "a review sends nothing to the provider");
      await element.getByRole("button", { name: "Confirm refund" }).click();
      // Well inside the 15 seconds between two polls: the confirm brings it.
      await element
        .getByText("Refund pending")
        .first()
        .waitFor({ state: "visible", timeout: 8_000 });
      assert.equal(
        await element.getByRole("button", { name: /Review refund address|Confirm refund/ }).count(),
        0,
        "no second refund can be sent",
      );
      assert.deepEqual(
        provider.refundCalls,
        [{ providerOrderId: swap.providerOrderId, refundAddress: TRON_REFUND_ADDRESS }],
        "the provider was asked once, for the address the payer confirmed",
      );
      assert.equal(lab.servedTo("/swaps/refunds").length - refundsBefore, 1);

      const routes = new Set(await pageRequests(tab, lab));
      assert.deepEqual(
        [...routes].sort(),
        ["POST /swaps/refunds", "POST /swaps/status"],
        "the page asked the swap routes and no other",
      );
      assert.equal(await tab.page.evaluate(() => window.settledEvents), 0, "settled never fires");
      assert.equal(lab.stack.settlements.length, 1, "the order was paid once, before this visit");
      assert.equal(lab.stack.wallet.listInvoices().length, 2, "and no invoice was minted for it");
      assertCleanVisit(tab, "the refund visit");
    } finally {
      await tab.close();
    }
  } finally {
    await lab.close();
  }
}

/**
 * A closed order whose swap was never used: the payer asked for a deposit
 * address and sent nothing, and it expired. There is no refund, so the page
 * must look as if the element were not on it.
 */
async function closedOrderNothingOwed(browser, page) {
  const lab = await labWithClosedOrders();
  const provider = lab.stack.swapProvider;
  const reference = "order-unused-swap";
  try {
    lab.stack.addOrder(reference, 2100);
    const swap = await startedSwap(lab, reference);
    await payByLightning(lab, reference);
    provider.script({ providerOrderId: swap.providerOrderId }, ["expired"]);

    const tab = await visit(
      browser,
      lab,
      page.html(refundOnlyAttributes(lab, reference, swap.paymentHash, page)),
    );
    try {
      const element = tab.page.locator("openreceive-checkout");
      await element.waitFor({ state: "attached", timeout: 20_000 });
      const deadline = Date.now() + 20_000;
      while ((await tab.fetches("/swaps/status")).every((call) => call.outcome === "pending")) {
        assert.ok(Date.now() < deadline, "the page never asked for the swap's status");
        await tab.page.waitForTimeout(50);
      }
      // Long enough for a screen, an error panel or a second request to show up.
      await tab.page.waitForTimeout(500);
      assert.equal(await element.getAttribute("hidden"), "", "the element hides itself");
      assert.equal(await element.isVisible(), false);
      assert.equal(await element.boundingBox(), null, "and takes no room on the page");
      assert.equal(
        await element.evaluate((node) => node.shadowRoot?.childElementCount ?? 0),
        0,
        "with nothing inside it",
      );
      assert.equal(
        // biome-ignore lint/performance/useDomNodeTextContent: what the payer sees is the rendered text.
        (await tab.page.locator("body").innerText()).trim(),
        "",
        "the page shows nothing",
      );
      assert.deepEqual(
        await pageRequests(tab, lab),
        ["POST /swaps/status"],
        "one request, no retry",
      );
      assert.equal(provider.refundCalls.length, 0);
      assert.equal(await tab.page.evaluate(() => window.settledEvents), 0, "settled never fires");
      assert.equal(lab.stack.settlements.length, 1, "the order is as it was");
      assertCleanVisit(tab, "the visit");
    } finally {
      await tab.close();
    }
  } finally {
    await lab.close();
  }
}

// ------------------------------------------------ the checkout inside a page's form
//
// Some shops print the payment block inside a form of their own: HikaShop's
// order page wraps everything in `<form id="adminForm">`. A browser that parses
// HTML for a place inside a form drops every `<form>` tag in it, so the refund
// form lost its `<form>`, its button had nothing to submit, and "Review refund
// address" did nothing (Chromium and WebKit). The payer's coins were at the
// swap provider with no way to ask for them back.

/**
 * A shop page whose own form wraps the checkout. `hostSubmits` counts that
 * form being submitted; `hostHeard` counts every submit event that reached it,
 * the checkout's own included.
 */
function pageWithHostForm(checkout, script) {
  return documentHtml({
    body: `<form id="adminForm" method="post" action="/lab/host-form-submitted">
<input type="hidden" name="task" value="order">
<div class="payment">${checkout}</div>
<button type="submit" id="host-save">Save</button>
</form>
<script>
window.hostSubmits = 0;
window.hostHeard = 0;
document.getElementById("adminForm").addEventListener("submit", (event) => {
  window.hostHeard += 1;
  if (event.target === event.currentTarget) window.hostSubmits += 1;
});
</script>
${script}`,
  });
}

/** The surfaces a refund form is drawn by, each inside the shop's form. */
const HOST_FORM_SURFACES = {
  element: {
    scope: "openreceive-checkout",
    html: (attributes) =>
      pageWithHostForm(
        checkoutTag(attributes),
        `<script type="module" src="${STANDALONE_SCRIPT}"></script>`,
      ),
  },
  // Vue stands for the wrappers that mount the element (Svelte and Angular
  // mount the same one).
  Vue: { scope: "openreceive-checkout", bundle: "vue" },
  // React draws its own forms in the page's DOM, with no HTML string for a
  // parser to cut: a form nested in the shop's form. The browsers keep such a
  // form's submit events from the form around it.
  React: { scope: "#app", bundle: "react" },
};

async function hostFormPage(lab, surface, props) {
  if (surface.bundle === undefined) {
    return surface.html({
      ...(props.refundOnly ? { "refund-only": "" } : {}),
      reference: props.reference,
      prefix: props.prefix,
      ...(props.resumable ? { resumable: "true" } : {}),
      "resume-payment-hash": props.resumePaymentHash,
    });
  }
  const script = lab.asset(`${surface.bundle}.js`, await wrapperBundle(surface.bundle));
  return pageWithHostForm(
    '<div id="app"></div>',
    `<script type="module">
import "${script}";
await window.mountCheckout(${JSON.stringify(props)}, { strict: false });
</script>`,
  );
}

/**
 * The refund form inside a host form: it is a form, Enter in its field and its
 * buttons work, the refund goes out, and the shop's own form is never
 * submitted. `refundOnly` is the closed-order page; otherwise an open order's
 * checkout reopened on the swap that must be refunded.
 */
async function refundInsideHostForm(browser, { refundOnly, surface }) {
  const lab = refundOnly ? await labWithClosedOrders() : await labWithOrder();
  const provider = lab.stack.swapProvider;
  try {
    if (refundOnly) lab.stack.addOrder(REFERENCE, 2100);
    const swap = await startedSwap(lab, REFERENCE);
    if (refundOnly) await payByLightning(lab, REFERENCE);
    provider.forceRefundRequired({ providerOrderId: swap.providerOrderId });

    const tab = await visit(
      browser,
      lab,
      await hostFormPage(lab, surface, {
        reference: REFERENCE,
        prefix: lab.prefix,
        resumePaymentHash: swap.paymentHash,
        // A refund-only checkout is on the order's own page: it says nothing
        // about `resumable` and still tells the payer to bookmark the page.
        ...(refundOnly ? { refundOnly: true } : { resumable: true }),
      }),
    );
    try {
      const url = tab.page.url();
      const checkout = tab.page.locator(surface.scope);
      await checkout
        .getByText("Refund needed")
        .first()
        .waitFor({ state: "visible", timeout: 20_000 });
      const field = checkout.getByPlaceholder("Tron refund address");
      const ownForm = (control) =>
        control.form !== null && control.form !== document.getElementById("adminForm");
      assert.equal(
        await field.evaluate(ownForm),
        true,
        "the refund field sits in a form of the checkout's own",
      );
      assert.equal(
        await checkout.getByRole("button", { name: "Review refund address" }).evaluate(ownForm),
        true,
        "and so does its button",
      );
      await checkout
        .getByText("Bookmark this page, or copy its URL.", { exact: false })
        .first()
        .waitFor({ state: "visible", timeout: 5_000 });

      // The keyboard's way to send a form, then the button's.
      await field.fill(TRON_REFUND_ADDRESS);
      await field.press("Enter");
      await checkout
        .getByText(`Confirm refund to ${TRON_REFUND_ADDRESS}.`)
        .waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(provider.refundCalls.length, 0, "a review sends nothing to the provider");
      await checkout.getByRole("button", { name: "Confirm refund" }).click();
      await checkout
        .getByText("Refund pending")
        .first()
        .waitFor({ state: "visible", timeout: 20_000 });
      assert.deepEqual(
        provider.refundCalls,
        [{ providerOrderId: swap.providerOrderId, refundAddress: TRON_REFUND_ADDRESS }],
        "the provider was asked once, for the address the payer confirmed",
      );

      const host = await tab.page.evaluate(() => ({
        submits: window.hostSubmits,
        heard: window.hostHeard,
      }));
      assert.equal(host.submits, 0, "the shop's form was never submitted");
      assert.equal(tab.page.url(), url, "and the page went nowhere");
      assert.equal(host.heard, 0, "no submit of the checkout's reached the shop's form");
      assertCleanVisit(tab, "the visit");
    } finally {
      await tab.close();
    }
  } finally {
    await lab.close();
  }
}

for (const engine of requestedEngines()) {
  test(`${engine}: a returning payer meets the order as the server has it`, {
    concurrency: 4,
    timeout: 240_000,
  }, async (t) => {
    const { browser, skip } = await launchEngine(engine);
    if (skip !== undefined) {
      t.skip(skip);
      return;
    }
    const cases = [];
    for (const page of PAGES) {
      cases.push(
        t.test(`a paid order reopened on another device shows its receipt (${page.name})`, (st) =>
          paidOrderReopened(st, browser, page),
        ),
        t.test(
          `an unpaid order opened in a second place gets the same invoice, and both show paid (${page.name})`,
          () => unpaidOrderOpenedTwice(browser, page),
        ),
        t.test(
          `an invoice the wallet reported failed ends in Start over and a fresh invoice (${page.name})`,
          () => failedInvoiceStartsOver(browser, page),
        ),
        t.test(
          `a paid order whose older swap must be refunded shows the refund form, and the refund goes out (${page.name})`,
          () => closedOrderRefund(browser, page),
        ),
        t.test(`a closed order whose swap was never used shows nothing (${page.name})`, () =>
          closedOrderNothingOwed(browser, page),
        ),
      );
    }
    for (const [name, surface] of Object.entries(HOST_FORM_SURFACES)) {
      cases.push(
        t.test(`an open order's refund form works inside the shop page's own form (${name})`, () =>
          refundInsideHostForm(browser, { refundOnly: false, surface }),
        ),
        t.test(`a closed order's refund form works inside the shop page's own form (${name})`, () =>
          refundInsideHostForm(browser, { refundOnly: true, surface }),
        ),
      );
    }
    await Promise.all(cases);
  });
}
