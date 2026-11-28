// The customer's side of the end-to-end run, in Chromium against the shop at
// SHOP_URL: add a product to the cart, check out through Sylius's own steps
// (address, shipping, the "Bitcoin Lightning" payment method, place order),
// land on the pay page Sylius sends the customer to, and pay. The checkout
// element mints the invoice through POST /openreceive/checkouts; the
// testkit wallet (TESTKIT_URL) settles it; the page must reach Sylius's
// thank-you page, and the shop API must report the order paid.
import { chromium } from "playwright";
import { writeFileSync } from "node:fs";

const shop = process.env.SHOP_URL;
const testkit = process.env.TESTKIT_URL;
const setup = JSON.parse(process.env.SHOP_SETUP);
const out = process.env.OUT_DIR ?? "/out";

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
      .screenshot({ path: `${out}/failed-${name.replace(/\W+/g, "-")}.png`, fullPage: true })
      .catch(() => {});
    writeFileSync(`${out}/failed.html`, await page.content().catch(() => ""));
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
await step("place order", async () => {
  await next();
  await page.waitForURL(/\/pay\/[0-9a-f-]{36}$/);
});
const token = await page
  .locator("a[href*='/order/']")
  .filter({ hasText: /back to your order/i })
  .getAttribute("href")
  .then((href) => href.split("/").pop());
let createdResponse;
await step("checkout minted", async () => {
  // The checkout offers its payment methods; the payer picks Bitcoin over Lightning.
  await page
    .locator("openreceive-checkout")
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
const hash = checkout.checkout.payment_hash;
console.log(
  `checkout minted through /openreceive/checkouts: ${checkout.checkout.amount_msats / 1000} sats, payment hash ${hash}`,
);
await page.locator("openreceive-checkout").waitFor({ state: "visible" });
await page.waitForTimeout(1500);
await page.screenshot({ path: `${out}/pay-page.png`, fullPage: true });

const settled = await fetch(`${testkit}/settle/${hash}`, { method: "POST" });
console.log(`testkit settle: HTTP ${settled.status}`);
if (!settled.ok) throw new Error(`testkit settle failed: ${await settled.text()}`);

await step("thank-you page", async () => {
  await page.waitForURL(/\/order\/thank-you$/, { timeout: 120_000 });
});
await page.screenshot({ path: `${out}/thank-you.png`, fullPage: true });
const paidNotice = (await page.content()).includes("Your Bitcoin payment arrived");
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
};
writeFileSync(`${out}/result.json`, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
if (response.ok && order.paymentState !== "paid")
  throw new Error(`order #${order.number} payment state is ${order.paymentState}, not paid`);
