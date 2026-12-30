import { execFileSync } from "node:child_process";
import type { Page } from "@playwright/test";
import { expect, test } from "../e2e/page-checks.ts";

function wp(code: string): string {
  return execFileSync(
    "docker",
    ["exec", "-u", "www-data", "openreceive-wp-test-wordpress-1", "wp", "eval", code],
    { encoding: "utf8" },
  ).trim();
}

let original: { content: string; permalinks: string };
test.beforeAll(() => {
  original = JSON.parse(
    wp(
      'echo json_encode(["content" => get_post(wc_get_page_id("checkout"))->post_content, "permalinks" => get_option("permalink_structure")]);',
    ),
  );
});
test.afterAll(() => {
  const state = Buffer.from(JSON.stringify(original)).toString("base64");
  wp(
    `$s=json_decode(base64_decode("${state}"), true); wp_update_post(["ID"=>wc_get_page_id("checkout"), "post_content"=>$s["content"]]); update_option("permalink_structure", $s["permalinks"]); flush_rewrite_rules();`,
  );
});

function useCheckoutPage(content: string, permalinks: string): string {
  const encoded = Buffer.from(content).toString("base64");
  return wp(
    `wp_update_post(["ID"=>wc_get_page_id("checkout"), "post_content"=>base64_decode("${encoded}")]); update_option("permalink_structure", "${permalinks}"); flush_rewrite_rules(); echo wc_get_checkout_url();`,
  );
}

// Adds the $5.00 Safety Orange to the cart and fills the guest checkout form.
async function fillGuestCheckout(page: Page, checkoutUrl: string): Promise<void> {
  await page.goto("/");
  await page.getByRole("link", { name: "Safety Orange", exact: true }).first().click();
  await page.getByRole("button", { name: "Add to cart", exact: true }).click();
  await page.goto(checkoutUrl);
  await page.getByLabel("Email address", { exact: false }).first().fill("guest@example.test");
  await page.getByLabel("First name", { exact: false }).first().fill("Demo");
  await page.getByLabel("Last name", { exact: false }).first().fill("Payer");
  const address = page.getByLabel("Address", { exact: true }).first();
  if (await address.isVisible()) await address.fill("1 Demo Street");
  const street = page.getByRole("textbox", { name: /Street address/ }).first();
  if (await street.isVisible()) await street.fill("1 Demo Street");
  const city = page.getByLabel(/City|Town/).first();
  if (await city.isVisible()) await city.fill("Los Angeles");
  const postcode = page.getByLabel(/ZIP Code|Postal code|Postcode/).first();
  if (await postcode.isVisible()) await postcode.fill("90001");
}

for (const mode of [
  "blocks",
  "classic",
  "plain-permalinks",
  "swap-refund",
  "swap-refund-closed",
] as const) {
  const swapMode = mode === "swap-refund" || mode === "swap-refund-closed";
  test(`guest ${mode} checkout`, async ({ page, browser }, testInfo) => {
    const checkoutUrl = useCheckoutPage(
      mode === "classic" ? "[woocommerce_checkout]" : original.content,
      mode === "plain-permalinks" ? "" : "/%postname%/",
    );
    await fillGuestCheckout(page, checkoutUrl);
    // The order page prints <openreceive-checkout> with its attributes before
    // the module script defines it, so the element is upgraded: it must still
    // prepare once, with nothing aborted (#137).
    const orderPagePrepares: string[] = [];
    const abortedPrepares: string[] = [];
    page.on("request", (request) => {
      if (
        request.url().includes("/checkouts/prepare") &&
        request.frame().url().includes("order-pay")
      )
        orderPagePrepares.push(request.url());
    });
    page.on("requestfailed", (request) => {
      if (request.url().includes("/checkouts/prepare"))
        abortedPrepares.push(`${request.url()} ${request.failure()?.errorText ?? ""}`);
    });
    const invoiceResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/openreceive/v1/${swapMode ? "swaps" : "checkouts"}`) &&
        response.status() === 201,
    );
    await page.getByRole("button", { name: /Place order/i }).click();
    await expect(page).toHaveURL(/order-pay/);
    const checkout = page.locator("openreceive-checkout");
    await expect(checkout).toBeVisible();
    await expect(checkout.getByRole("button", { name: /Bitcoin/ }).first()).toBeVisible();
    expect(abortedPrepares).toEqual([]);
    expect(orderPagePrepares).toHaveLength(1);
    if (swapMode) {
      // WooCommerce's own "Total" sits above the checkout. It is there on the
      // method picker and gone on the deposit screen: a swap screen shows one
      // amount, the one to send.
      const orderTotal = page.locator("ul.order_details li.total");
      await expect(orderTotal).toBeVisible();
      await checkout.getByRole("button", { name: /USDT/ }).click();
      await checkout
        .getByRole("group", { name: /Choose USDT network/ })
        .getByRole("button", { name: "Tron" })
        .first()
        .click();
      await checkout.getByRole("button", { name: "Continue" }).first().click();
      const { swap } = await (await invoiceResponse).json();
      expect(swap.checkout.payment_hash).toMatch(/^[0-9a-f]{64}$/);
      await expect(checkout.getByText(/Pay [\d.]+ USDT to this address/)).toBeVisible();
      await expect(orderTotal).toBeHidden();
      const returnUrl = page.url();
      await page.request.post("/?rest_route=/openreceive/testkit/swap-step", {
        data: { pay_in_asset: "USDT_TRON", state: "refund_required" },
      });
      // The shop cancels the order: its pay page takes no payment any more,
      // and the payer is still owed the refund.
      const closed = mode === "swap-refund-closed";
      const orderId = /order-pay\/(\d+)/.exec(returnUrl)?.[1] ?? "";
      if (closed) {
        expect(orderId).toMatch(/^\d+$/);
        wp(`wc_get_order(${orderId})->update_status("cancelled");`);
      }
      // A fresh browser has neither the checkout session nor the signed cookie.
      // Possession of WooCommerce's order-pay key must restore authorized recovery.
      const returning = await browser.newContext();
      try {
        const recovery = await returning.newPage();
        if (closed) {
          // Without the order's key the page prints no checkout at all.
          await recovery.goto(returnUrl.replace(/key=[^&#]+/, "key=wc_order_not_this_one"));
          await expect(recovery.locator("openreceive-checkout")).toHaveCount(0);
        }
        await recovery.goto(returnUrl);
        await expect(
          recovery.locator(closed ? "openreceive-checkout[refund-only]" : "openreceive-checkout"),
        ).toHaveAttribute("resume-payment-hash", swap.checkout.payment_hash);
        // A closed order shows the refund and nothing to pay with.
        if (closed)
          await expect(recovery.locator("openreceive-checkout:not([refund-only])")).toHaveCount(0);
        await expect(recovery.getByText("Refund needed")).toBeVisible();
        await recovery.getByPlaceholder("Tron refund address").fill(swap.deposit_address);
        await recovery.getByRole("button", { name: "Review refund address" }).click();
        await recovery.getByRole("button", { name: "Confirm refund" }).click();
        // The screen-reader announcer repeats the status, so match the step's heading.
        await expect(recovery.locator('[data-openreceive-step^="swap-refund_pending"]')).toHaveText(
          "Refund pending",
        );
        if (closed) expect(wp(`echo wc_get_order(${orderId})->get_status();`)).toBe("cancelled");
      } finally {
        await returning.close();
      }
      return;
    }
    await checkout
      .getByRole("button", { name: /Bitcoin/ })
      .first()
      .click();
    const {
      checkout: { payment_hash: hash },
    } = await (await invoiceResponse).json();
    const swapStatusCalls: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/swaps/status")) swapStatusCalls.push(request.url());
    });
    const resumedResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/openreceive/v1/checkouts") && response.status() === 201,
    );
    await page.reload();
    await expect(checkout).toHaveAttribute("resume-payment-rail", "lightning");
    const resumed = await (await resumedResponse).json();
    expect(resumed.checkout.payment_hash).toBe(hash);
    await expect(checkout.getByRole("button", { name: /Copy invoice/i })).toBeVisible();
    expect(swapStatusCalls).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath("checkout.png"), fullPage: true });
    const settled = await page.request.post("/?rest_route=/openreceive/testkit/settle", {
      data: { payment_hash: hash },
    });
    expect(settled.ok()).toBeTruthy();
    await expect(page).toHaveURL(/order-received/, { timeout: 60_000 });
    await expect(page.getByText(/Thank you. Your order has been received./)).toBeVisible();
  });
}

// A shop whose currency is the Australian dollar (WooCommerce prints it as
// $5.00, its AUD symbol): the order is in AUD and the invoice is priced at
// the BTC/AUD rate (80000.00 in testkit mode), so it is 6,250 sats. Read as
// US dollars it would be 10,000.
test("guest checkout in an AUD shop", async ({ page }) => {
  const currency = wp('echo get_option("woocommerce_currency");');
  wp('update_option("woocommerce_currency", "AUD");');
  try {
    await fillGuestCheckout(page, useCheckoutPage(original.content, "/%postname%/"));
    const invoiceResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/openreceive/v1/checkouts") && response.status() === 201,
    );
    await page.getByRole("button", { name: /Place order/i }).click();
    await expect(page).toHaveURL(/order-pay/);
    const checkout = page.locator("openreceive-checkout");
    await checkout
      .getByRole("button", { name: /Bitcoin/ })
      .first()
      .click();
    const { checkout: invoice } = await (await invoiceResponse).json();
    expect(invoice.fiat_quote.fiat).toEqual({ currency: "AUD", value: "5.00" });
    expect(invoice.fiat_quote.btc_fiat_price).toBe("80000.00");
    expect(invoice.amount_msats).toBe(6_250_000);
    await expect(checkout.getByRole("button", { name: /Copy invoice/i })).toBeVisible();
    const settled = await page.request.post("/?rest_route=/openreceive/testkit/settle", {
      data: { payment_hash: invoice.payment_hash },
    });
    expect(settled.ok()).toBeTruthy();
    await expect(page).toHaveURL(/order-received/, { timeout: 60_000 });
    await expect(page.getByText(/Thank you. Your order has been received./)).toBeVisible();
  } finally {
    wp(`update_option("woocommerce_currency", "${currency}");`);
  }
});
