// The swap leg the PHP platform end-to-end runs share (Symfony, Sylius,
// Magento, Shopware): on a page that shows the platform's
// <openreceive-checkout>, the payer picks USDT on Solana the way a buyer
// does, so the element itself calls the checkout's JSON routes (prepare,
// POST …/swaps/quote, POST …/swaps). Then the TEST swap provider (the trial
// wallet stack's fake-lsc, a FixedFloat-compatible fake that pays nothing)
// moves that one order, by its id, to completed or to refund_required, and the
// TEST wallet (the trials' testkit) settles the swap's Lightning invoice.
//
// Only test services are ever reached: the fake provider's control port at
// FAKE_LSC_URL (default https://127.0.0.1:17888, behind the trial CA in
// FAKE_LSC_CA) and the testkit at TESTKIT_URL (default http://127.0.0.1:17890).
// tests/e2e-php-swap/prepare.sh writes the CA and the provider code.
import { readFileSync } from "node:fs";
import { request } from "node:https";

export const SWAP_COIN = "USDT";
export const SWAP_NETWORK = "Solana";
export const SWAP_ASSET = "USDT_SOL";

/**
 * The order's checkout. A page may also carry refund screens of the order's
 * earlier swaps (`refund-only` elements, written above the checkout): they are
 * not where a payer pays.
 */
const CHECKOUT = "openreceive-checkout:not([refund-only])";

const fakeLscUrl = process.env.FAKE_LSC_URL ?? "https://127.0.0.1:17888";
const testkitUrl = process.env.TESTKIT_URL ?? "http://127.0.0.1:17890";

/** A fake-lsc control call over its TLS, trusting only the trial CA. */
function fakeLsc(pathname, body) {
  const ca = readFileSync(process.env.FAKE_LSC_CA ?? "/swap/ca.crt", "utf8");
  return new Promise((resolve, reject) => {
    const call = request(
      `${fakeLscUrl}${pathname}`,
      {
        ca,
        timeout: 10_000,
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? {} : { "content-type": "application/json" },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () => {
          if (response.statusCode !== 200) {
            reject(new Error(`fake-lsc ${pathname}: HTTP ${response.statusCode} ${text}`));
            return;
          }
          resolve(JSON.parse(text));
        });
      },
    );
    call.on("timeout", () => call.destroy(new Error("timed out")));
    call.on("error", (error) => reject(new Error(`fake-lsc ${pathname}: ${error.message}`)));
    call.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** The fake provider's order for this invoice: by its id, so no other run's orders move. */
async function providerOrder(bolt11) {
  const { orders } = await fakeLsc("/__testkit/orders");
  const order = orders.find((item) => item.bolt11 === bolt11);
  if (order === undefined) throw new Error("the test swap provider holds no order for the invoice");
  return order;
}

/**
 * Record the checkout's JSON route calls on the page from now on: path and
 * answer, so a run can show which routes the element used.
 */
export function recordRoutes(page) {
  const calls = [];
  page.on("response", async (response) => {
    const url = new URL(response.url());
    const route = url.pathname.match(
      /\/(checkouts(?:\/prepare)?|payments\/check|swaps(?:\/[a-z]+)?)$/,
    );
    if (route === null || response.request().method() !== "POST") return;
    let state;
    try {
      const body = await response.json();
      state = body.swap?.provider_state ?? body.provider_state ?? body.status ?? body.state;
    } catch {
      state = undefined;
    }
    calls.push({ route: route[1], status: response.status(), state });
  });
  return calls;
}

/**
 * The payer picks USDT, then Solana, then Continue. Returns the swap the
 * element's POST …/swaps answered (201), with its shadow invoice.
 */
export async function startSwap(page) {
  const checkout = page.locator(CHECKOUT).first();
  await checkout.waitFor({ state: "visible", timeout: 60_000 });
  const created = page.waitForResponse(
    (response) =>
      /\/swaps\/?$/.test(new URL(response.url()).pathname) &&
      response.request().method() === "POST",
    { timeout: 60_000 },
  );
  const coin = checkout
    .getByRole("button", { name: new RegExp(`^${SWAP_COIN}`) })
    .filter({ visible: true })
    .first();
  await coin.waitFor({ state: "visible", timeout: 60_000 });
  if (!(await coin.isEnabled())) {
    throw new Error(`the ${SWAP_COIN} tile is disabled: ${(await coin.textContent())?.trim()}`);
  }
  await coin.click();
  await checkout
    .getByRole("group", { name: new RegExp(`Choose ${SWAP_COIN} network`, "i") })
    .filter({ visible: true })
    .first()
    .getByRole("button", { name: new RegExp(`^${SWAP_NETWORK}`) })
    .first()
    .click();
  await checkout
    .getByRole("button", { name: /^Continue$/ })
    .filter({ visible: true })
    .first()
    .click();
  const response = await created;
  const body = await response.json();
  if (response.status() !== 201) {
    throw new Error(
      `POST …/swaps: HTTP ${response.status()} ${JSON.stringify(body).slice(0, 400)}`,
    );
  }
  const swap = body.swap;
  if (
    swap?.pay_in_asset !== SWAP_ASSET ||
    !/^[0-9a-f]{64}$/.test(swap?.checkout?.payment_hash ?? "")
  ) {
    throw new Error(`not a ${SWAP_ASSET} swap: ${JSON.stringify(body).slice(0, 400)}`);
  }
  // The deposit screen names one amount: what to send, in USDT.
  await checkout
    .getByText(new RegExp(`Pay [\\d.]+ ${SWAP_COIN} to this address`))
    .first()
    .waitFor({ state: "visible", timeout: 30_000 });
  // …and the host page shows no money figure beside it (checkout-ux.md, "One amount to send").
  await page.waitForTimeout(500);
  const beside = await amountsBesideCheckout(page);
  if (beside.length > 0) {
    throw new Error(`the page shows ${beside.join(", ")} beside the swap's deposit screen`);
  }
  return swap;
}

/** Non-zero money figures visible on the page outside the checkout element ("$25.00", "25.00 USD", "€12,50"). */
export function amountsBesideCheckout(page) {
  return page.evaluate(() => {
    const money = /(?:[$€£]\s?\d[\d,.]*\d|\d[\d,.]*\d\s?(?:USD|EUR|GBP|[$€£]))/g;
    const found = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (parent === null || parent.closest("openreceive-checkout, script, style, template"))
        continue;
      if (parent.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false)
        continue;
      // An empty mini-cart's "$0.00" in a shop header is not this order's total.
      for (const match of node.textContent.matchAll(money)) {
        if (/[1-9]/.test(match[0])) found.push(match[0]);
      }
    }
    return found;
  });
}

/**
 * The test provider completes the swap (it pays nothing), then the test
 * wallet settles the swap's own Lightning invoice, as a real provider's
 * payout would. Returns the provider order id.
 */
export async function completeAndSettle(swap) {
  const order = await providerOrder(swap.checkout.bolt11);
  await fakeLsc("/__testkit/script", { selector: order.id, states: ["completed"] });
  const settled = await fetch(`${testkitUrl}/settle/${swap.checkout.payment_hash}`, {
    method: "POST",
  });
  if (!settled.ok)
    throw new Error(`testkit settle: HTTP ${settled.status} ${await settled.text()}`);
  return order.id;
}

/**
 * The test provider reports the deposit as needing a refund (underpaid); the
 * payer enters a Solana refund address in the element, reviews it and
 * confirms, and the element's POST …/swaps/refunds must answer
 * refund_pending. Returns that answer.
 */
export async function refund(page, swap) {
  const order = await providerOrder(swap.checkout.bolt11);
  await fakeLsc("/__testkit/force-refund-required", { selector: order.id, reason: "underpaid" });
  return askRefund(page, page.locator(CHECKOUT).first(), swap, order);
}

/**
 * A deposit that arrives after the payer left: the test provider reports the
 * swap as needing a refund (late_deposit), and only then the payer opens the
 * order's page again, at `url`, in a browser that may be a new one. The page
 * must carry that swap's refund screen (a `refund-only` element with the
 * swap's payment hash) whatever became of the order, and the payer is
 * refunded in it as in {@link refund}. Returns the same answer.
 */
export async function lateRefund(page, url, swap) {
  const order = await providerOrder(swap.checkout.bolt11);
  await fakeLsc("/__testkit/force-refund-required", { selector: order.id, reason: "late_deposit" });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const screen = page.locator(
    `openreceive-checkout[refund-only][resume-payment-hash="${swap.checkout.payment_hash}"]`,
  );
  await screen.waitFor({ state: "attached", timeout: 60_000 });
  return askRefund(page, screen, swap, order);
}

/** The payer's part of a refund, in the element given: the address, its review, the confirmation. */
async function askRefund(page, checkout, swap, order) {
  const address = checkout.getByPlaceholder(`${SWAP_NETWORK} refund address`);
  // The element learns of it from its own …/swaps/status polling.
  await address.waitFor({ state: "visible", timeout: 90_000 });
  // The test provider's own Solana deposit address: checksum-valid by construction.
  await address.fill(swap.deposit_address);
  await checkout.getByRole("button", { name: "Review refund address" }).click();
  const refunded = page.waitForResponse(
    (response) =>
      /\/swaps\/refunds\/?$/.test(new URL(response.url()).pathname) &&
      response.request().method() === "POST",
    { timeout: 60_000 },
  );
  await checkout.getByRole("button", { name: "Confirm refund" }).click();
  const response = await refunded;
  const body = await response.json();
  if (response.status() !== 200 || body.provider_state !== "refund_pending") {
    throw new Error(
      `POST …/swaps/refunds: HTTP ${response.status()} ${JSON.stringify(body).slice(0, 400)}`,
    );
  }
  await checkout.getByText("Refund pending").first().waitFor({ state: "visible", timeout: 30_000 });
  return { providerOrderId: order.id, state: body.provider_state, reason: body.refund_reason };
}
