// The customer's side of the end-to-end run, in Chromium against the shop at
// SHOP_URL: add a product to the cart, check out through Sylius's own steps
// (address, shipping, the "Bitcoin Lightning" payment method, place order),
// land on the pay page Sylius sends the customer to, and pay. The checkout
// element mints the invoice through POST /openreceive/checkouts; the
// testkit wallet (TESTKIT_URL) settles it; the page must reach Sylius's
// thank-you page, and the shop API must report the order paid.
//
// MODE=swap pays the same order with USDT on Solana instead (run.sh's swap
// leg, tests/e2e-php-swap/swap-leg.mjs): the element creates the swap through
// POST /openreceive/swaps, the TEST swap provider completes it, the testkit
// settles the swap's invoice. MODE=refund: the test provider reports that
// swap's deposit underpaid and the customer asks for a refund in the element;
// the order must stay unpaid. Each mode writes result[-<mode>].json.

import { writeFileSync } from "node:fs";
import { chromium } from "playwright";

const shop = process.env.SHOP_URL;
const testkit = process.env.TESTKIT_URL;
const setup = JSON.parse(process.env.SHOP_SETUP);
const out = process.env.OUT_DIR ?? "/out";
const mode = process.env.MODE ?? "bitcoin";
const label = mode === "bitcoin" ? "" : `${mode}-`;
const swapLeg = mode === "bitcoin" ? undefined : await import("./swap-leg.mjs");

const browser = await chromium.launch();
const page = await browser.newPage();
page.setDefaultTimeout(30_000);
page.on("console", (message) => {
  // The demo fixtures' product images are not generated: their 404s are noise.
  if (message.type() === "error" && !message.text().includes("404"))
    console.log(`browser console: ${message.text()}`);
});
const step = async (name, fn) => {
  try {
    await fn();
    console.log(`ok: ${name} (${new URL(page.url()).pathname})`);
  } catch (error) {
    await page
      .screenshot({
        path: `${out}/${label}failed-${name.replace(/\W+/g, "-")}.png`,
        fullPage: true,
      })
      .catch(() => {});
    writeFileSync(`${out}/${label}failed.html`, await page.content().catch(() => ""));
    throw error;
  }
};
const next = () =>
  page
    .locator('form button[type="submit"]')
    .filter({ hasText: /next|place order|complete/i })
    .last()
    .click();

await step("add to cart", async () => {
  await page.goto(`${shop}/en_US/products/${setup.product}`);
  await page.getByRole("button", { name: /add to cart/i }).click();
  await page.waitForURL(/\/cart\/?$/);
});

await step("address", async () => {
  await page.goto(`${shop}/en_US/checkout/address`);
  await page.locator('input[name$="[customer][email]"]').fill("info@openreceive.org");
  const billing = (field) => page.locator(`[name$="[billingAddress][${field}]"]`);
  await billing("firstName").fill("OpenReceive");
  await billing("lastName").fill("Checkout Test");
  await billing("countryCode").selectOption("US");
  await billing("street").fill("1 Test Street");
  await billing("city").fill("New York");
  await billing("postcode").fill("10001");
  await next();
  await page.waitForURL(/\/checkout\/select-shipping$/);
});

await step("shipping", async () => {
  await page.locator('input[type="radio"][name*="[shipments]"]').first().check();
  await next();
  await page.waitForURL(/\/checkout\/select-payment$/);
});

await step("payment method", async () => {
  await page.locator(`input[type="radio"][name*="[payments]"][value="${setup.payment}"]`).check();
  await next();
  await page.waitForURL(/\/checkout\/complete$/);
});

const created = page.waitForResponse(
  (response) =>
    new URL(response.url()).pathname === "/openreceive/checkouts" &&
    response.request().method() === "POST",
  { timeout: 60_000 },
);
// A swap mints no Lightning checkout: its wait times out unwatched.
created.catch(() => {});
await step("place order", async () => {
  await next();
  await page.waitForURL(/\/pay\/[0-9a-f-]{36}$/);
});
const token = await page
  .locator("a[href*='/order/']")
  .filter({ hasText: /back to your order/i })
  .getAttribute("href")
  .then((href) => href.split("/").pop());
let hash;
let swapResult;
if (swapLeg === undefined) {
  let createdResponse;
  await step("checkout minted", async () => {
    // The checkout offers its payment methods; the payer picks Bitcoin over Lightning.
    await page
      .locator("openreceive-checkout:not([refund-only])")
      .getByRole("button", { name: /bitcoin/i })
      .first()
      .click();
    createdResponse = await created;
  });
  const checkout = await createdResponse.json();
  if (createdResponse.status() !== 201)
    throw new Error(
      `POST /openreceive/checkouts: HTTP ${createdResponse.status()} ${JSON.stringify(checkout)}`,
    );
  hash = checkout.checkout.payment_hash;
  console.log(
    `checkout minted through /openreceive/checkouts: ${checkout.checkout.amount_msats / 1000} sats, payment hash ${hash}`,
  );
  await page.locator("openreceive-checkout:not([refund-only])").waitFor({ state: "visible" });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/pay-page.png`, fullPage: true });

  const settled = await fetch(`${testkit}/settle/${hash}`, { method: "POST" });
  console.log(`testkit settle: HTTP ${settled.status}`);
  if (!settled.ok) throw new Error(`testkit settle failed: ${await settled.text()}`);
} else {
  let swap;
  await step("swap created", async () => {
    swap = await swapLeg.startSwap(page);
  });
  hash = swap.checkout.payment_hash;
  swapResult = { depositAmount: `${swap.deposit_amount} USDT` };
  console.log(
    `swap created through /openreceive/swaps: ${swapResult.depositAmount}, payment hash ${hash}`,
  );
  await page.screenshot({ path: `${out}/${label}deposit.png`, fullPage: true });
  if (mode === "refund") {
    await step("refund requested", async () => {
      swapResult.refund = await swapLeg.refund(page, swap);
    });
    await page.screenshot({ path: `${out}/${label}refund-pending.png`, fullPage: true });
  } else {
    swapResult.providerOrderId = await swapLeg.completeAndSettle(swap);
    console.log(
      `test provider completed order ${swapResult.providerOrderId}; testkit settled the swap's invoice`,
    );
  }
}

let paidNotice = false;
if (mode !== "refund") {
  await step("thank-you page", async () => {
    await page.waitForURL(/\/order\/thank-you$/, { timeout: 120_000 });
  });
  await page.screenshot({ path: `${out}/${label}thank-you.png`, fullPage: true });
  paidNotice = (await page.content()).includes("Your Bitcoin payment arrived");
}
await browser.close();

const response = await fetch(`${shop}/api/v2/shop/orders/${token}`, {
  headers: { Accept: "application/json" },
});
const order = response.ok
  ? await response.json()
  : { number: null, paymentState: `unknown (shop API HTTP ${response.status})` };
const result = {
  number: order.number,
  token,
  state: order.state,
  checkoutState: order.checkoutState,
  paymentState: order.paymentState,
  total: order.total,
  currency: order.currencyCode,
  paidNoticeOnThankYou: paidNotice,
  paymentHash: hash,
  mode,
  ...swapResult,
};
writeFileSync(
  `${out}/result${mode === "bitcoin" ? "" : `-${mode}`}.json`,
  JSON.stringify(result, null, 2),
);
console.log(JSON.stringify(result));
const wanted = mode === "refund" ? "awaiting_payment" : "paid";
if (response.ok && order.paymentState !== wanted)
  throw new Error(`order #${order.number} payment state is ${order.paymentState}, not ${wanted}`);
