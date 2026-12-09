import { execFileSync } from "node:child_process";
import { expect, test } from "../e2e/page-checks.ts";

function wp(code: string): string {
  return execFileSync(
    "docker",
    ["exec", "-u", "www-data", "openreceive-wp-test-wordpress-1", "wp", "eval", code],
    { encoding: "utf8" },
  ).trim();
}

// The same shop runs Easy Digital Downloads beside WooCommerce. A guest buys
// the seeded download: EDD's checkout records a pending order, its purchase
// confirmation page shows the checkout, and once the test wallet settles the
// invoice, the page reloads to the completed receipt.
test("guest Easy Digital Downloads purchase", async ({ page }, testInfo) => {
  const [download, checkoutUrl] = wp(
    'echo get_permalink(get_page_by_path("safety-orange-download", OBJECT, "download")), "\\n", edd_get_checkout_uri();',
  ).split("\n");
  await page.goto(download);
  const added = page.waitForResponse((response) => response.url().includes("admin-ajax.php"));
  await page.locator(".edd-add-to-cart").first().click();
  await added;
  await page.goto(checkoutUrl);
  await page.locator("#edd-email").fill("guest@example.test");
  await page.locator("#edd-first").fill("Demo");
  const invoiceResponse = page.waitForResponse(
    (response) => response.url().endsWith("/openreceive/v1/checkouts") && response.status() === 201,
  );
  await page.locator("#edd-purchase-button").click();
  const checkout = page.locator("openreceive-checkout");
  await expect(checkout).toBeVisible();
  await expect(checkout).toHaveAttribute("reference", /^edd-\d+$/);
  await checkout
    .getByRole("button", { name: /Bitcoin/ })
    .first()
    .click();
  const {
    checkout: { payment_hash: hash },
  } = await (await invoiceResponse).json();
  await page.screenshot({ path: testInfo.outputPath("edd-checkout.png"), fullPage: true });
  const settled = await page.request.post("/?rest_route=/openreceive/testkit/settle", {
    data: { payment_hash: hash },
  });
  expect(settled.ok()).toBeTruthy();
  await expect(checkout).toHaveCount(0, { timeout: 60_000 });
  await expect(page.getByText("Completed")).toBeVisible();
});

// Easy Digital Downloads lets a customer resume a pending order from their
// purchase history ("Complete Purchase") and rebuilds that same order from the
// cart they then check out. The first invoice stays payable in the wallet for
// what the order cost before. A signed-in customer checks out the 7.00 download,
// resumes the order, adds a 500.00 download and checks out again, then pays the
// first invoice: it pays the 7.00 order it was made for, and the 507.00 cart is
// a new order that stays unpaid.
test("a resumed order with a bigger cart is not paid by its first invoice", async ({ page }) => {
  const login = `e2e-resume-${Date.now()}`;
  const password = `pw-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const [cheap, expensive, checkoutUrl, historyUrl] = wp(
    `wp_create_user("${login}", "${password}", "${login}@example.test");` +
      '$id = wp_insert_post(["post_type" => "download", "post_status" => "publish", "post_title" => "E2E Expensive Download", "post_name" => "' +
      `${login}-download` +
      '"]); update_post_meta($id, "edd_price", "500.00");' +
      'echo get_permalink(get_page_by_path("safety-orange-download", OBJECT, "download")), "\n", get_permalink($id), "\n", edd_get_checkout_uri(), "\n", get_permalink(edd_get_option("purchase_history_page"));',
  ).split("\n");
  const addToCart = async (download: string) => {
    await page.goto(download);
    const added = page.waitForResponse((response) => response.url().includes("admin-ajax.php"));
    await page.locator(".edd-add-to-cart").first().click();
    await added;
  };
  // Checks out the cart, then asks the checkout for its Lightning invoice.
  const invoiceFor = async (): Promise<{ reference: string; hash: string; msats: number }> => {
    await page.goto(checkoutUrl);
    await page.locator("#edd-first").fill("Demo");
    const created = page.waitForResponse(
      (response) =>
        response.url().endsWith("/openreceive/v1/checkouts") && response.status() === 201,
    );
    await page.locator("#edd-purchase-button").click();
    const checkout = page.locator("openreceive-checkout");
    await expect(checkout).toBeVisible();
    const reference = (await checkout.getAttribute("reference")) ?? "";
    await checkout
      .getByRole("button", { name: /Bitcoin/ })
      .first()
      .click();
    const body = await (await created).json();
    return { reference, hash: body.checkout.payment_hash, msats: body.checkout.amount_msats };
  };
  const order = (reference: string): { status: string; total: number; items: number } =>
    JSON.parse(
      wp(
        `$o = edd_get_order(${Number(reference.replace("edd-", ""))}); echo json_encode(["status" => $o->status, "total" => (float) $o->total, "items" => count($o->get_items())]);`,
      ),
    );
  try {
    await page.goto("/wp-login.php");
    await page.locator("#user_login").fill(login);
    await page.locator("#user_pass").fill(password);
    await page.locator("#wp-submit").click();
    await page.waitForURL((url) => !url.pathname.includes("wp-login.php"));

    await addToCart(cheap);
    const first = await invoiceFor();
    // 7.00 USD at the test wallet's 50,000.00 USD per BTC.
    expect(first.msats).toBe(14_000_000);

    await page.goto(historyUrl);
    await page.getByRole("link", { name: "Complete Purchase" }).first().click();
    await page.waitForURL(/payment-mode=openreceive/);
    await addToCart(expensive);
    const second = await invoiceFor();
    expect(second.reference, "the bigger cart is a new order").not.toBe(first.reference);
    expect(second.hash).not.toBe(first.hash);
    expect(second.msats, "its invoice is for 507.00 USD").toBe(1_014_000_000);
    expect(order(first.reference)).toEqual({ status: "pending", total: 7, items: 1 });

    const settled = await page.request.post("/?rest_route=/openreceive/testkit/settle", {
      data: { payment_hash: first.hash },
    });
    expect(settled.ok()).toBeTruthy();
    // The open checkout's polling finds the payment.
    await expect.poll(() => order(first.reference).status, { timeout: 60_000 }).toBe("complete");
    expect(order(first.reference)).toEqual({ status: "complete", total: 7, items: 1 });
    expect(order(second.reference)).toEqual({ status: "pending", total: 507, items: 2 });
  } finally {
    wp(
      'require_once ABSPATH . "wp-admin/includes/user.php";' +
        `$u = get_user_by("login", "${login}"); if ($u) { wp_delete_user($u->ID); }` +
        `$p = get_page_by_path("${login}-download", OBJECT, "download"); if ($p) { wp_delete_post($p->ID, true); }`,
    );
  }
});

// Easy Digital Downloads prints "Settings updated." after every Save unless a
// settings error already holds that notice's id. In wp-admin, a failed Save
// must read as one answer.
test("a failed Save says only that it failed", async ({ page }) => {
  const refuse = "/var/www/html/wp-content/mu-plugins/openreceive-test-refuse-save.php";
  const container = "openreceive-wp-test-wordpress-1";
  execFileSync("docker", [
    "exec",
    container,
    "sh",
    "-c",
    `mkdir -p "$(dirname ${refuse})" && printf '%s' "<?php add_filter('pre_update_option_woocommerce_openreceive_settings', static function () { throw new RuntimeException('forced by the test'); });" > ${refuse}`,
  ]);
  try {
    await page.goto("/wp-login.php");
    await page.locator("#user_login").fill("demo");
    await page.locator("#user_pass").fill("openreceive-local-demo");
    await page.locator("#wp-submit").click();
    await page.waitForURL(/wp-admin/);
    await page.goto(
      "/wp-admin/edit.php?post_type=download&page=edd-settings&tab=gateways&section=openreceive",
    );
    await page.locator('input[name="openreceive[title]"]').fill("Bitcoin");
    await page.locator('#submit, input[type="submit"][name="submit"]').first().click();
    await expect(page.getByText(/settings were not saved/i).first()).toBeVisible();
    await expect(page.getByText("Settings updated.")).toHaveCount(0);
  } finally {
    execFileSync("docker", ["exec", container, "rm", "-f", refuse]);
  }
});
