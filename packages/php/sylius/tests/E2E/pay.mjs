// The customer's side of the end-to-end run, in Chromium against the shop at
// SHOP_URL: add a product to the cart, check out through Sylius's own steps
// (address, shipping, the "Bitcoin Lightning" payment method, place order),
// land on the pay page Sylius sends the customer to, and pay. The checkout
// element mints the invoice through POST /openreceive/checkouts; the
// testkit wallet (TESTKIT_URL) settles it; the page must reach Sylius's
// thank-you page, and the shop API must report the order paid. That paid
// order has no swap: opened again by its token link, its thank-you page
// carries no checkout element and loads no checkout script.
//
// MODE=swap pays the same order with USDT on Solana instead (run.sh's swap
// leg, tests/e2e-php-swap/swap-leg.mjs): the element creates the swap through
// POST /openreceive/swaps, the TEST swap provider completes it, the testkit
// settles the swap's invoice. MODE=refund: the test provider reports that
// swap's deposit underpaid and the customer asks for a refund in the element;
// the order must stay unpaid.
//
// MODE=late-refund: the customer starts the swap and leaves, the merchant
// cancels the order in the admin panel, and the test provider reports a late
// deposit. MODE=late-paid: the customer starts the swap, switches to Bitcoin
// and pays the order with a Lightning invoice; then the swap's deposit
// arrives late. In both, a new browser comes back with the order's token:
// by its pay link (/order/<token>/pay, which Sylius sends on to the thank-you
// page of an order with nothing left to pay) for the cancelled order, by the
// order's own page (/order/<token>) for the paid one. The page must carry
// that swap's refund screen and no checkout, the refund is asked in it, the
// only routes called are swaps/status and swaps/refunds, and the order stays
// as it was. Then the order's other page shows the same refund, pending. A
// browser Sylius never showed the order to, and another customer signed in,
// get no element, and swaps/status refuses them.
//
// Each mode writes result[-<mode>].json.

import { writeFileSync } from "node:fs";
import { chromium } from "playwright";

const shop = process.env.SHOP_URL;
const testkit = process.env.TESTKIT_URL;
const setup = JSON.parse(process.env.SHOP_SETUP);
const out = process.env.OUT_DIR ?? "/out";
const mode = process.env.MODE ?? "bitcoin";
const late = mode === "late-refund" || mode === "late-paid";
const label = mode === "bitcoin" ? "" : `${mode}-`;
const swapLeg = mode === "bitcoin" ? undefined : await import("./swap-leg.mjs");
// The default fixtures' administrator and one of their customers.
const admin = { username: "sylius", password: "sylius" };
const otherCustomer = { username: "shop@example.com", password: "sylius" };
const CHECKOUT = "openreceive-checkout:not([refund-only])";
const CHECKOUT_SCRIPT = 'script[src*="openreceive-checkout"]';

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
const order = async (token) => {
  const response = await fetch(`${shop}/api/v2/shop/orders/${token}`, {
    headers: { Accept: "application/json" },
  });
  return response.ok
    ? await response.json()
    : { number: null, paymentState: `unknown (shop API HTTP ${response.status})` };
};
/** Every request a page makes to the checkout's own routes, as "POST swaps/status 200". */
const routeCalls = (visited) => {
  const calls = [];
  visited.on("response", (response) => {
    const pathname = new URL(response.url()).pathname;
    const at = pathname.indexOf("/openreceive/");
    if (at === -1) return;
    calls.push(
      `${response.request().method()} ${pathname.slice(at + "/openreceive/".length)} ${response.status()}`,
    );
  });
  return calls;
};
const lightningInvoice = () =>
  page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/openreceive/checkouts" &&
      response.request().method() === "POST",
    { timeout: 60_000 },
  );
const settle = async (paymentHash) => {
  const settled = await fetch(`${testkit}/settle/${paymentHash}`, { method: "POST" });
  console.log(`testkit settle: HTTP ${settled.status}`);
  if (!settled.ok) throw new Error(`testkit settle failed: ${await settled.text()}`);
};

/**
 * A visitor Sylius never showed the order to: the thank-you page gives them
 * nothing of the order (Sylius sends them to the shop's front page), and the
 * swap's status route answers 403.
 */
async function refused(who, reference, paymentHash, signIn) {
  const context = await browser.newContext();
  const visitor = await context.newPage();
  if (signIn !== undefined) {
    await visitor.goto(`${shop}/en_US/login`);
    await visitor.locator('input[name="_username"]').fill(signIn.username);
    await visitor.locator('input[name="_password"]').fill(signIn.password);
    await visitor.locator('form button[type="submit"]').filter({ hasText: /login/i }).click();
    await visitor.waitForURL((url) => !url.pathname.endsWith("/login"));
    if ((await visitor.locator('a[href$="/logout"]').count()) === 0)
      throw new Error(`${who} is not signed in`);
  }
  await visitor.goto(`${shop}/en_US/order/thank-you`);
  const seen = {
    who,
    page: new URL(visitor.url()).pathname,
    elements: await visitor.locator("openreceive-checkout").count(),
    swapsStatus: await visitor.evaluate(
      async (body) =>
        (
          await fetch("/openreceive/swaps/status", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify(body),
          })
        ).status,
      { reference, payment_hash: paymentHash },
    ),
  };
  await context.close();
  if (seen.elements !== 0 || seen.swapsStatus !== 403)
    throw new Error(`${who} was not refused: ${JSON.stringify(seen)}`);
  console.log(`ok: ${who} gets no element, and swaps/status answers 403 (${seen.page})`);
  return seen;
}

/**
 * The two pages of an order that can no longer be paid, as a new browser
 * reaches them with the order's token: the thank-you page, where Sylius sends
 * the token's pay link, and the order's own page, which Sylius's emails and
 * buttons link to and where an old pay page link ends once the order is
 * cancelled.
 */
const closedPages = (token) => ({
  // The thank-you page shows once per visit, so its address is no way back; the order page's is.
  "thank-you": {
    url: `${shop}/en_US/order/${token}/pay`,
    path: "/order/thank-you",
    returns: false,
  },
  order: { url: `${shop}/en_US/order/${token}`, path: `/order/${token}`, returns: true },
});

/** What a page of a closed order shows: the swap's one refund screen, no checkout, and only the swap's own routes. */
async function refundScreenSeen(visited, calls, place, swap, refundRequests) {
  const screens = visited.locator("openreceive-checkout[refund-only]");
  const seen = {
    page: decodeURIComponent(new URL(visited.url()).pathname),
    refundScreens: await screens.count(),
    refundScreenHashes: await screens.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("resume-payment-hash")),
    ),
    checkouts: await visited.locator(CHECKOUT).count(),
    resumable: await screens.first().getAttribute("resumable"),
    saysBookmarkThisPage: await screens
      .first()
      .evaluate((element) =>
        (element.shadowRoot?.textContent ?? "").includes("Bookmark this page"),
      ),
    paidNotice: (await visited.content()).includes("Your Bitcoin payment arrived"),
    routes: [...calls],
  };
  console.log(
    `a new browser on ${seen.page.replace(/[^/]{40,}$/, "<token>")}: ${JSON.stringify({ ...seen, page: undefined })}`,
  );
  if (!seen.page.endsWith(place.path)) throw new Error(`${place.url} led to ${seen.page}`);
  if (seen.refundScreens !== 1 || seen.refundScreenHashes[0] !== swap.checkout.payment_hash)
    throw new Error(`not exactly the swap's refund screen: ${JSON.stringify(seen)}`);
  if (seen.checkouts !== 0) throw new Error("a closed order's page shows a payable checkout");
  if (seen.resumable !== String(place.returns) || seen.saysBookmarkThisPage !== place.returns)
    throw new Error(
      `the refund screen on ${place.path} is wrong about the page bringing it back: ${JSON.stringify(seen)}`,
    );
  const others = seen.routes.filter(
    (call) => call !== "POST swaps/status 200" && call !== "POST swaps/refunds 200",
  );
  if (others.length > 0) throw new Error(`the refund screen also called ${others.join(", ")}`);
  const refunds = seen.routes.filter((call) => call.startsWith("POST swaps/refunds")).length;
  if (refunds !== refundRequests)
    throw new Error(`${refunds} refund requests from this page, not ${refundRequests}`);
  return seen;
}

/**
 * The order's swap gets its deposit late, and the customer comes back in a
 * new browser to one page of the closed order (`on`), where the refund is
 * asked. Then another new browser opens the order's other page, which must
 * show the same refund, pending. Returns what both saw.
 */
async function lateRefundVisit(token, swap, on) {
  const pages = closedPages(token);
  const viewport = { width: 1280, height: 1000 };
  const context = await browser.newContext({ viewport });
  const returning = await context.newPage();
  const calls = routeCalls(returning);
  // The refund form as the customer finds it, while lateRefund fills it in.
  const form = returning
    .locator("openreceive-checkout[refund-only]")
    .getByPlaceholder(/refund address/)
    .waitFor({ state: "visible", timeout: 150_000 })
    .then(() => returning.screenshot({ path: `${out}/${label}refund-form.png`, fullPage: true }));
  form.catch(() => {});
  let refund;
  try {
    refund = await swapLeg.lateRefund(returning, pages[on].url, swap);
  } catch (error) {
    await returning.screenshot({ path: `${out}/${label}failed-late-refund.png`, fullPage: true });
    writeFileSync(`${out}/${label}failed.html`, await returning.content().catch(() => ""));
    throw new Error(`${error.message} (routes called: ${calls.join(", ") || "none"})`);
  }
  await form;
  await returning.screenshot({ path: `${out}/${label}refund-pending.png`, fullPage: true });
  const asked = await refundScreenSeen(returning, calls, pages[on], swap, 1);
  await context.close();

  const other = on === "order" ? "thank-you" : "order";
  const second = await (await browser.newContext({ viewport })).newPage();
  const secondCalls = routeCalls(second);
  await second.goto(pages[other].url, { waitUntil: "domcontentloaded" });
  await second
    .locator("openreceive-checkout[refund-only]")
    .getByText("Refund pending")
    .first()
    .waitFor({ state: "visible", timeout: 60_000 });
  await second.screenshot({ path: `${out}/${label}refund-pending-${other}.png`, fullPage: true });
  const shown = await refundScreenSeen(second, secondCalls, pages[other], swap, 0);
  await second.context().close();
  return { refund, refundAskedOn: on, [on]: asked, [other]: shown };
}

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

const created = lightningInvoice();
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
let closedPage;
if (swapLeg === undefined) {
  let createdResponse;
  await step("checkout minted", async () => {
    // The checkout offers its payment methods; the payer picks Bitcoin over Lightning.
    await page
      .locator(CHECKOUT)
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
  await page.locator(CHECKOUT).waitFor({ state: "visible" });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/pay-page.png`, fullPage: true });

  await settle(hash);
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
  } else if (late) {
    if (mode === "late-paid") {
      let paid;
      await step("paid with a new Lightning invoice instead", async () => {
        const minted = lightningInvoice();
        await page.locator(CHECKOUT).getByRole("button", { name: "Switch payment method" }).click();
        await page
          .locator(CHECKOUT)
          .getByRole("button", { name: /bitcoin/i })
          .first()
          .click();
        const response = await minted;
        paid = (await response.json()).checkout;
        if (response.status() !== 201 || paid.payment_hash === hash)
          throw new Error(`POST /openreceive/checkouts: HTTP ${response.status()}, no new invoice`);
        await settle(paid.payment_hash);
        await page.waitForURL(/\/order\/thank-you$/, { timeout: 120_000 });
      });
      swapResult.lightningPaymentHash = paid.payment_hash;
    } else {
      await step("the merchant cancels the order", async () => {
        const staff = await (await browser.newContext()).newPage();
        await staff.goto(`${shop}/admin/login`);
        await staff.locator('input[name="_username"]').fill(admin.username);
        await staff.locator('input[name="_password"]').fill(admin.password);
        await staff.locator('button[type="submit"]').click();
        await staff.waitForURL((url) => !url.pathname.endsWith("/login"));
        await staff.goto(`${shop}/admin/orders/${swap.reference}`);
        // Actions, then Cancel: the order page's own menu.
        const cancel = 'form[action$="/cancel"]';
        await staff.locator(`.dropdown:has(${cancel}) > button.dropdown-toggle`).click();
        await staff.locator(`${cancel} button[type="submit"]`).click();
        await staff.waitForLoadState("networkidle");
        await staff.screenshot({ path: `${out}/${label}cancelled-in-admin.png`, fullPage: true });
        await staff.context().close();
        const cancelled = await order(token);
        if (cancelled.state !== "cancelled")
          throw new Error(`the admin panel left order #${cancelled.number} ${cancelled.state}`);
      });
    }
    const before = await order(token);
    swapResult.stateBefore = `${before.state}/${before.paymentState}`;
    swapResult.refused = [
      await refused("a browser with no session", swap.reference, hash),
      await refused("another customer, signed in", swap.reference, hash, otherCustomer),
    ];
    const on = mode === "late-paid" ? "order" : "thank-you";
    Object.assign(swapResult, await lateRefundVisit(token, swap, on));
    if (swapResult["thank-you"].paidNotice !== (mode === "late-paid"))
      throw new Error("the thank-you page's paid notice does not match the order");
    console.log(
      `order #${before.number} (${swapResult.stateBefore}): the swap's refund is pending at the provider, asked from ${on === "order" ? "the order's own page" : "the thank-you page"}`,
    );
  } else {
    swapResult.providerOrderId = await swapLeg.completeAndSettle(swap);
    console.log(
      `test provider completed order ${swapResult.providerOrderId}; testkit settled the swap's invoice`,
    );
  }
}

let paidNotice = false;
if (mode !== "refund" && !late) {
  await step("thank-you page", async () => {
    await page.waitForURL(/\/order\/thank-you$/, { timeout: 120_000 });
  });
  await page.screenshot({ path: `${out}/${label}thank-you.png`, fullPage: true });
  paidNotice = (await page.content()).includes("Your Bitcoin payment arrived");
}
if (mode === "bitcoin") {
  // A paid order that never had a swap, opened again by its token link.
  const returning = await (await browser.newContext()).newPage();
  const calls = routeCalls(returning);
  await returning.goto(`${shop}/en_US/order/${token}/pay`, { waitUntil: "networkidle" });
  closedPage = {
    page: new URL(returning.url()).pathname,
    elements: await returning.locator("openreceive-checkout").count(),
    scripts: await returning.locator(CHECKOUT_SCRIPT).count(),
    paidNotice: (await returning.content()).includes("Your Bitcoin payment arrived"),
    routes: calls,
  };
  console.log(`the paid order's page, opened again: ${JSON.stringify(closedPage)}`);
  if (
    !closedPage.page.endsWith("/order/thank-you") ||
    !closedPage.paidNotice ||
    closedPage.elements !== 0 ||
    closedPage.scripts !== 0 ||
    calls.length !== 0
  )
    throw new Error("a paid order with no swap must show no checkout and load no checkout script");
}
await browser.close();

const placed = await order(token);
const result = {
  number: placed.number,
  token,
  state: placed.state,
  checkoutState: placed.checkoutState,
  paymentState: placed.paymentState,
  total: placed.total,
  currency: placed.currencyCode,
  paidNoticeOnThankYou: paidNotice,
  paymentHash: hash,
  mode,
  closedPage,
  ...swapResult,
};
writeFileSync(
  `${out}/result${mode === "bitcoin" ? "" : `-${mode}`}.json`,
  JSON.stringify(result, null, 2),
);
console.log(JSON.stringify(result));
const wanted = { refund: "awaiting_payment", "late-refund": "cancelled" }[mode] ?? "paid";
if (placed.number !== null && placed.paymentState !== wanted)
  throw new Error(`order #${placed.number} payment state is ${placed.paymentState}, not ${wanted}`);
if (late && `${placed.state}/${placed.paymentState}` !== swapResult.stateBefore)
  throw new Error(`the refund moved order #${placed.number} from ${swapResult.stateBefore}`);
