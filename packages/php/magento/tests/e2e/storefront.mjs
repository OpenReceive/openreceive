// The Luma storefront in a real browser, for run.sh: add the product to the
// cart, check out as a guest with "Bitcoin Lightning", land on the pay page,
// pick Bitcoin (the checkout mints the invoice), let the TEST wallet settle
// it, and wait for the page to say the payment arrived. Prints one JSON line.
//
// Needs the repository's Playwright (npm ci at the root) and its Chromium.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// PLAYWRIGHT_FROM names another checkout's package.json whose node_modules has it.
const { chromium } = createRequire(
  process.env.PLAYWRIGHT_FROM ?? path.resolve(here, "../../../../../package.json"),
)("playwright");
const base = process.env.MAGENTO_URL ?? "http://127.0.0.1:18580";
const wallet = process.env.OPENRECEIVE_TESTKIT_URL ?? "http://127.0.0.1:17890";
const sql = (query) =>
  execFileSync(
    "docker",
    [
      "compose",
      "-f",
      path.join(here, "compose.yml"),
      "exec",
      "-T",
      "mariadb",
      "mariadb",
      "-umagento",
      "-pmagento-local",
      "-N",
      "magento",
      "-e",
      query,
    ],
    { encoding: "utf8" },
  ).trim();

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  await page.goto(`${base}/openreceive-test-product.html`, { waitUntil: "networkidle" });
  await page.click("#product-addtocart-button");
  await page.waitForSelector(".counter-number:text('1')", { timeout: 60_000 });
  await page.goto(`${base}/checkout/`, { waitUntil: "networkidle" });
  await page.waitForSelector("#customer-email", { timeout: 120_000 });
  await page.fill("#customer-email", "info@openreceive.org");
  await page.fill('[name="shippingAddress.firstname"] input', "OpenReceive");
  await page.fill('[name="shippingAddress.lastname"] input', "Checkout Test");
  await page.fill('[name="shippingAddress.street.0"] input', "1 Test Street");
  await page.fill('[name="shippingAddress.city"] input', "New York");
  await page.selectOption('[name="shippingAddress.region_id"] select', { label: "New York" });
  await page.fill('[name="shippingAddress.postcode"] input', "10001");
  await page.fill('[name="shippingAddress.telephone"] input', "5555550100");
  await page.waitForSelector('input[value="flatrate_flatrate"]', { timeout: 60_000 });
  await page.check('input[value="flatrate_flatrate"]');
  await page.click("button.continue");
  await page.waitForSelector("#openreceive", { timeout: 120_000 });
  const title = (await page.textContent('label[for="openreceive"]'))?.trim();
  await page.check("#openreceive");
  await page.click(".payment-method._active button.checkout");

  await page.waitForURL(/\/openreceive\/pay\?order=\d+&token=[0-9a-f]{64}$/, { timeout: 120_000 });
  const order = new URL(page.url()).searchParams.get("order");
  const placed = sql(`SELECT state FROM sales_order WHERE entity_id = ${order}`);
  await page.getByText("Bitcoin", { exact: true }).click();
  let hash = "";
  for (let i = 0; i < 60 && hash === ""; i++) {
    await page.waitForTimeout(1_000);
    hash = sql(
      `SELECT payment_hash FROM openreceive_payments WHERE reference = '${order}' ORDER BY id DESC LIMIT 1`,
    );
  }
  if (hash === "") throw new Error("the pay page minted no invoice");
  execFileSync("curl", ["-fsS", "-o", "/dev/null", "-X", "POST", `${wallet}/settle/${hash}`]);
  await page.waitForSelector("text=Payment received", { timeout: 120_000 });
  const paid = sql(
    `SELECT CONCAT(increment_id, ' ', state, '/', status) FROM sales_order WHERE entity_id = ${order}`,
  );
  const invoice = sql(
    `SELECT increment_id FROM sales_invoice WHERE order_id = ${order} AND transaction_id = '${hash}'`,
  );
  console.log(JSON.stringify({ title, placed, hash, paid, invoice, errors }));
  if (
    placed !== "pending_payment" ||
    !paid.endsWith("processing/processing") ||
    invoice === "" ||
    errors.length > 0
  ) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}
