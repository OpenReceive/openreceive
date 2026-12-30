// The customer's side of the end-to-end run, in Chromium (Playwright): a
// guest buys a product through Shopware's own storefront checkout with
// "Bitcoin Lightning", lands on the order's pay page, the checkout element
// mints the invoice through POST /openreceive/checkouts, the TEST wallet
// settles it, the page shows the payment received and the customer
// continues through Shopware's finalize step to the finish page. The order
// transaction must then be `paid` (read through Shopware's Admin API).
//
// MODE=leave stops once the invoice is minted: the customer closes the tab
// without paying, for the backstop checks in run.sh.
//
// MODE=swap pays with USDT on Solana instead (run.sh's swap leg,
// tests/e2e-php-swap/swap-leg.mjs): the element creates the swap through
// POST /openreceive/swaps, the TEST swap provider completes it, the testkit
// settles the swap's invoice, and the customer continues to the finish page.
// MODE=refund: the test provider reports that swap's deposit underpaid and
// the customer asks for a refund in the element.
// MODE=late-refund: the customer starts the swap and leaves, the merchant
// cancels the order (Admin API), the test provider reports a late deposit,
// and the customer opens the pay page again in a new browser: the swap's
// refund screen must be there, and the refund is asked in it.
//
// SHOP_URL, TESTKIT_URL, OUT_DIR (and FAKE_LSC_CA for a swap) come from
// run.sh; ADMIN_PASSWORD is the e2e shop's own throwaway admin password.
import { writeFileSync } from "node:fs";
import { chromium } from "playwright";

const shop = process.env.SHOP_URL;
const testkit = process.env.TESTKIT_URL;
const out = process.env.OUT_DIR ?? ".";
const mode = process.env.MODE ?? "pay";
const leave = mode === "leave";
const lateRefund = mode === "late-refund";
const swapping = mode === "swap" || mode === "refund" || lateRefund;
const label = mode === "pay" ? "" : `${mode}-`;
const swapLeg = swapping ? await import("./swap-leg.mjs") : undefined;
const customer = {
  firstName: "OpenReceive",
  lastName: "Checkout Test",
  email: "info@openreceive.org",
  street: "1 Test Street",
  zipcode: "10001",
  city: "New York",
};

async function admin(path, { method = "GET", body } = {}) {
  admin.token ??= (
    await json(`${shop}/api/oauth/token`, {
      method: "POST",
      body: {
        grant_type: "password",
        client_id: "administration",
        scopes: "write",
        username: "admin",
        password: process.env.ADMIN_PASSWORD ?? "shopware",
      },
    })
  ).access_token;
  return json(`${shop}/api${path}`, {
    method,
    body,
    headers: { Authorization: `Bearer ${admin.token}` },
  });
}

async function json(url, { method = "GET", body, headers = {} } = {}) {
  const response = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${text.slice(0, 400)}`);
  return text === "" ? {} : JSON.parse(text);
}

function first(search) {
  const row = search.data?.[0];
  if (!row) throw new Error("nothing found");
  return row;
}

// The product the guest buys, visible in the storefront sales channel.
const salesChannel = first(
  await admin("/search/sales-channel", {
    method: "POST",
    body: {
      filter: [{ type: "equals", field: "typeId", value: "8a243080f92e4c719546314b577cf82b" }],
    },
  }),
);
const tax = first(await admin("/search/tax", { method: "POST", body: { limit: 1 } }));
const method = first(
  await admin("/search/payment-method", {
    method: "POST",
    body: {
      filter: [{ type: "equals", field: "technicalName", value: "payment_openreceive_lightning" }],
    },
  }),
);
const productId = crypto.randomUUID().replaceAll("-", "");
await admin("/product", {
  method: "POST",
  body: {
    id: productId,
    productNumber: `OR-E2E-${Date.now()}`,
    name: "OpenReceive test product",
    stock: 100,
    taxId: tax.id,
    active: true,
    price: [
      { currencyId: "b7d2554b0ce847cd82f3ac9bd1c0dfca", gross: 23.99, net: 20.16, linked: false },
    ],
    visibilities: [{ salesChannelId: salesChannel.id, visibility: 30 }],
  },
});

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
const shot = (name) => page.screenshot({ path: `${out}/${label}${name}.png`, fullPage: true });
const result = { productId };
try {
  // Shopware's own checkout: cart, guest registration, confirm with the method.
  await page.goto(`${shop}/detail/${productId}`);
  await page.locator("button.btn-buy").first().click();
  await page.waitForResponse((response) => response.url().includes("/checkout/line-item/add"));
  await page.goto(`${shop}/checkout/register`);
  const cookies = page.getByRole("button", { name: "Only technically required" });
  if (await cookies.count()) await cookies.click();
  // A guest: "Create a customer account" stays unticked.
  const form = page.locator("form.register-form").first();
  // Shopware 6.7 names the person in the billing address, 6.6 beside it.
  const field = (name) =>
    form.locator(`[name='billingAddress[${name}]'], [name='${name}']`).first();
  await field("firstName").fill(customer.firstName);
  await field("lastName").fill(customer.lastName);
  await form.locator("[name='email']").fill(customer.email);
  await field("street").fill(customer.street);
  await field("zipcode").fill(customer.zipcode);
  await field("city").fill(customer.city);
  const country = field("countryId");
  const usa = country.locator("option", { hasText: /^(USA|United States)/ });
  if (await usa.count()) {
    await country.selectOption(await usa.first().getAttribute("value"));
  } else if (!(await country.inputValue())) {
    // Shopware 6.6 preselects no country: take the sales channel's first.
    await country.selectOption({ index: 1 });
  }
  await shot("1-register");
  await form.locator("button[type='submit']").last().click();
  await page.waitForURL(/\/checkout\/confirm/);

  const radio = page.locator(`input[name='paymentMethodId'][value='${method.id}']`);
  if (!(await radio.isChecked())) {
    await radio.check({ force: true });
    await page.waitForLoadState("networkidle");
  }
  await page.locator("#tos").check({ force: true });
  await shot("2-confirm");
  await page.locator("#confirmFormSubmit").click();

  // The order's pay page; the customer picks Bitcoin, and the checkout
  // element mints the invoice.
  await page.waitForURL(/\/openreceive\/pay\//, { timeout: 60_000 });
  result.payPage = page
    .url()
    .split("?")[0]
    .replace(/[^/]+$/, "<deep-link code>");
  result.carriesReturnUrl = new URL(page.url()).searchParams.has("return");
  if (swapping) {
    const swap = await swapLeg.startSwap(page);
    result.paymentHash = swap.checkout.payment_hash;
    result.orderId = swap.reference;
    result.depositAmount = `${swap.deposit_amount} USDT`;
    await shot("3-deposit");
    if (mode === "refund") {
      result.refund = await swapLeg.refund(page, swap);
      await shot("4-refund-pending");
    } else if (lateRefund) {
      const placed = first(
        await admin("/search/order", {
          method: "POST",
          body: { ids: [swap.reference], associations: { transactions: {} } },
        }),
      );
      await admin(`/_action/order/${placed.id}/state/cancel`, { method: "POST", body: {} });
      await admin(`/_action/order_transaction/${placed.transactions[0].id}/state/cancel`, {
        method: "POST",
        body: {},
      });
      // The pay page's own address, with its deep-link code, in a browser with no session.
      const returning = await (
        await browser.newContext({ viewport: { width: 1280, height: 1000 } })
      ).newPage();
      result.refund = await swapLeg.lateRefund(returning, page.url(), swap);
      await returning.screenshot({ path: `${out}/${label}4-refund-pending.png`, fullPage: true });
    } else {
      result.providerOrderId = await swapLeg.completeAndSettle(swap);
    }
  } else {
    const minted = page.waitForResponse(
      (response) =>
        response.url().endsWith("/openreceive/checkouts") && response.request().method() === "POST",
      { timeout: 60_000 },
    );
    await page
      .locator("openreceive-checkout:not([refund-only])")
      .getByRole("button", { name: /bitcoin/i })
      .first()
      .click();
    const answer = await (await minted).json();
    result.paymentHash = answer.checkout?.payment_hash;
    result.orderId = answer.checkout?.reference;
    if (!result.paymentHash) throw new Error(`no invoice: ${JSON.stringify(answer).slice(0, 300)}`);
    await page.waitForTimeout(1500);
    await shot("3-pay-page");
  }

  if (!leave && mode !== "refund" && !lateRefund) {
    if (!swapping) {
      // Only the test wallet ever pays.
      const settled = await fetch(`${testkit}/settle/${result.paymentHash}`, { method: "POST" });
      if (!settled.ok) throw new Error(`testkit settle: ${settled.status} ${await settled.text()}`);
    }
    // "Payment received" stays for two seconds, then the pay page sends the
    // customer on to Shopware's own page for a finished order, with no
    // button to press.
    await page.waitForURL(/\/checkout\/finish|\/account\/order/, { timeout: 90_000 });
    result.continuedTo = new URL(page.url()).pathname;
    await shot("4-finish");
  }

  const order = first(
    await admin("/search/order", {
      method: "POST",
      body: {
        ids: [result.orderId],
        associations: {
          transactions: { associations: { stateMachineState: {}, paymentMethod: {} } },
          stateMachineState: {},
        },
      },
    }),
  );
  result.orderNumber = order.orderNumber;
  result.orderState = order.stateMachineState?.technicalName;
  result.transactions = order.transactions.map((transaction) => ({
    method: transaction.paymentMethod?.technicalName,
    state: transaction.stateMachineState?.technicalName,
    paymentHash: transaction.customFields?.openreceive_payment_hash ?? null,
  }));
} catch (error) {
  await shot("failure").catch(() => {});
  writeFileSync(`${out}/${label}failure.html`, await page.content().catch(() => ""));
  result.error = String(error?.stack ?? error);
} finally {
  await browser.close();
  writeFileSync(`${out}/${label}result.json`, `${JSON.stringify(result, null, 2)}\n`);
}
console.log(JSON.stringify(result, null, 2));
if (result.error) process.exit(1);
