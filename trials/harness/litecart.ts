import path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { compose } from "./docker.ts";
import {
  type Answer,
  backToBackCheck,
  type CheckoutClient,
  check,
  type LiveOptions,
  paidChecks,
  SWAP_PRODUCT,
  swapOrderChecks,
} from "./live.ts";
import type { PlaceOrder } from "./payer.ts";
import { awaitedLater } from "./promises.ts";
import type { Check } from "./types.ts";

// The live checks for a LiteCart store. The buyer is a guest in Chromium: they
// put a widget in the cart, fill in LiteCart's one-page checkout, confirm the
// order with the OpenReceive payment option and land on the module's payment
// page, whose checkout gets a Lightning invoice. The rest of the checks call
// the module's routes as that checkout does. The order's secret key, in the
// payment page's address, is what lets a request in.

const SERVICE = "litecart";
const PRODUCTS = ["Widget Nano", "Widget Micro", "Widget Small", "Widget Medium", "Widget Large"];
/** Products 1 and 2 at the seed's prices, in cents (seed/seed.php). */
export const PAYER_PRICES: readonly number[] = [700, 1250];
const CUSTOMER = {
  firstname: "Checkout",
  lastname: "Test",
  address1: "1 Widget Street",
  city: "New York",
  postcode: "10001",
  email: "buyer@example.test",
  phone: "+12125550100",
};

/**
 * The stock LiteCart's install, owner and products, before the agent comes:
 * LiteCart's own command-line installer, removed from the web root afterwards
 * as the admin panel demands; then seed/seed.php.
 */
export async function setupLitecart(directory: string, seedDir: string): Promise<void> {
  // As the web server's user, who owns the shop's files in the image.
  const asWebUser = ["exec", "-T", "-u", "www-data"] as const;
  await compose(
    directory,
    [
      ...asWebUser,
      SERVICE,
      "php",
      "install/install.php",
      "--document_root=/var/www/html",
      "--db_server=mariadb",
      "--db_username=litecart",
      "--db_password=litecart-local",
      "--db_database=litecart",
      "--db_collation=utf8mb4_general_ci",
      "--db_table_prefix=lc_",
      "--timezone=UTC",
      "--admin_folder=admin",
      "--username=admin",
      "--password=widget-shop-local",
      "--country_code=US",
    ],
    300_000,
  );
  await compose(
    directory,
    [...asWebUser, SERVICE, "mv", "install", "/tmp/litecart-installer"],
    60_000,
  );
  await compose(
    directory,
    ["cp", path.join(seedDir, "seed.php"), `${SERVICE}:/tmp/openreceive-trial-seed.php`],
    60_000,
  );
  await compose(
    directory,
    [...asWebUser, SERVICE, "php", "/tmp/openreceive-trial-seed.php"],
    120_000,
  );
}

/**
 * The checkout's calls, made by a page of the session. The routes are the
 * checkout's own `prefix` attribute plus the route; the prefix carries the
 * order's secret key.
 */
class PageClient implements CheckoutClient {
  private constructor(
    private readonly page: Page,
    private readonly prefix: string,
    private readonly retryDelayMs: number,
  ) {}

  /** A tab of its own, parked on the shop, so the buyer's tab can navigate meanwhile. */
  static async of(context: BrowserContext, base: string, prefix: string, retryDelayMs: number) {
    const page = await context.newPage();
    await page.goto(`${base}/`);
    return new PageClient(page, prefix, retryDelayMs);
  }

  private call(route: string, body: Record<string, string>): Promise<Answer> {
    return this.page.evaluate(
      async ({ url, body }) => {
        const started = performance.now();
        const answer = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify(body),
        });
        return {
          status: answer.status,
          body: await answer.text(),
          ms: Math.round(performance.now() - started),
        };
      },
      { url: `${this.prefix}${route}`, body },
    );
  }

  async createCheckout(reference: string): Promise<Answer> {
    let result = await this.call("/checkouts", { reference });
    for (let retry = 0; retry < 2 && result.status === 503; retry += 1) {
      if (!/"retryable"\s*:\s*true/.test(result.body)) break;
      await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      result = await this.call("/checkouts", { reference });
    }
    return result;
  }

  prepareCheckout(reference: string): Promise<Answer> {
    return this.call("/checkouts/prepare", { reference });
  }

  createSwap(reference: string, payInAsset: string): Promise<Answer> {
    return this.call("/swaps", { reference, pay_in_asset: payInAsset });
  }

  swapStatus(reference: string, paymentHash: string): Promise<Answer> {
    return this.call("/swaps/status", { reference, payment_hash: paymentHash });
  }

  checkPayment(reference: string, paymentHash: string): Promise<Answer> {
    return this.call("/payments/check", {
      reference,
      payment_hash: paymentHash,
    });
  }
}

/** LiteCart saves each change of its checkout page in the background; the next step waits for that. */
async function saved(page: Page): Promise<void> {
  await page.waitForFunction(
    "!document.querySelector('body > .loader-wrapper') && window.updateQueue !== undefined && updateQueue.length === 0",
    undefined,
    { timeout: 30_000 },
  );
}

/**
 * Put one widget in the cart and check out as a guest with the OpenReceive
 * option: LiteCart places the order and sends the buyer to the payment page.
 */
async function order(page: Page, base: string, product: number): Promise<void> {
  await page.goto(`${base}/product?product_id=${product}`);
  const added = page.waitForResponse((response) => response.url().includes("ajax/cart"));
  added.catch(() => undefined);
  // Enter, not a tap: on a 320 px phone LiteCart's "scroll up" button covers its own buttons.
  await page.locator('button[name="add_cart_product"]').press("Enter", { timeout: 30_000 });
  await added;
  await page.goto(`${base}/checkout`);
  await saved(page);
  for (const [name, value] of Object.entries(CUSTOMER)) {
    const field = page.locator(`#box-checkout-customer [name="${name}"]`);
    if (await field.isEditable()) await field.fill(value);
  }
  const save = page.locator('[name="save_customer_details"]');
  if (await save.isEnabled()) await save.press("Enter");
  // The page queues its request a moment after the change.
  await page.waitForTimeout(400);
  await saved(page);
  await page
    .locator('#box-checkout-payment label.option:has(input[value="pm_openreceive:lightning"])')
    .click({ timeout: 30_000 });
  await page.waitForTimeout(400);
  await saved(page);
  await page.locator('button[name="confirm_order"]').press("Enter", { timeout: 30_000 });
  await page.waitForURL(/\/openreceive\?/, { timeout: 60_000 });
}

/** The checkout on the page, and its own route prefix. */
async function checkoutOn(page: Page): Promise<{ reference: string; prefix: string }> {
  const checkout = page.locator("openreceive-checkout");
  await checkout.waitFor({ state: "attached", timeout: 30_000 });
  return {
    reference: (await checkout.getAttribute("reference")) ?? "",
    prefix: (await checkout.getAttribute("prefix")) ?? "",
  };
}

/** Whether a response is the checkout's create call. */
function isCreate(url: string, method: string): boolean {
  return method === "POST" && new URL(url).searchParams.get("path") === "/checkouts";
}

/**
 * On a page with the checkout: pick Bitcoin and wait for its create call.
 * Answers the order id the checkout names, and the create call's answer.
 */
async function payWithLightning(
  page: Page,
  pick = true,
): Promise<{ reference: string; prefix: string; created?: Answer }> {
  const created = awaitedLater(
    page.waitForResponse((response) => isCreate(response.url(), response.request().method()), {
      timeout: 60_000,
    }),
  );
  // Handled even when nothing awaits it: no pick, or no checkout on the page.
  created.catch(() => undefined);
  const found = await checkoutOn(page);
  if (!pick) return found;
  const started = performance.now();
  const picked = page
    .locator("openreceive-checkout")
    .getByRole("button", { name: /^bitcoin/i })
    .first()
    .click({ timeout: 45_000 })
    .catch(() => undefined);
  const response = await created.catch(() => undefined);
  await picked;
  return {
    ...found,
    created:
      response === undefined
        ? undefined
        : {
            status: response.status(),
            body: await response.text(),
            ms: Math.round(performance.now() - started),
          },
  };
}

/** The payer walk's way to the checkout: a guest checks out, and lands on the payment page. */
export function litecartPayerOrders(base: string): PlaceOrder {
  return async (page, productId) => {
    await order(page, base, productId);
    await payWithLightning(page, false);
    return {
      price: PAYER_PRICES[productId - 1],
      listing: `${PRODUCTS[productId - 1]}, as seeded`,
      url: page.url(),
    };
  };
}

const hashOf = (body: string) => body.match(/"payment_hash"\s*:\s*"([0-9a-f]{64})"/)?.[1];
const bolt11Of = (body: string) => body.match(/"bolt11"\s*:\s*"(ln[a-z0-9]+)"/i)?.[1];

export async function liveLitecartChecks(
  baseUrl: string,
  options: LiveOptions = {},
): Promise<Check[]> {
  const retryDelayMs = options.retryDelayMs ?? 5_000;
  const checks: Check[] = [];
  const health = await fetch(`${baseUrl}/`)
    .then((response) => response.status)
    .catch(() => 0);
  checks.push(check("live_health", health === 200, "LiteCart answers GET /.", `${health}`));

  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  const pageErrors: string[] = [];
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    await order(page, baseUrl, 1);
    const link = page.url();
    const { reference, prefix, created } = await payWithLightning(page);
    const bolt11 = created === undefined ? undefined : bolt11Of(created.body);
    const paymentHash = created === undefined ? undefined : hashOf(created.body);
    checks.push(
      check(
        "live_page_invoice",
        created?.status === 201 && bolt11 !== undefined,
        "A guest checked out with OpenReceive, and the payment page showed a checkout that got a Lightning invoice.",
        created === undefined
          ? "the payment page never asked for an invoice"
          : `${created.status} ${bolt11 === undefined ? created.body.slice(0, 300) : `${bolt11.slice(0, 16)}…`}`,
      ),
    );
    if (reference === "") throw new Error("the payment page showed no checkout");

    const buyer = await PageClient.of(context, baseUrl, prefix, retryDelayMs);
    const own = await buyer.createCheckout(reference);
    checks.push(
      check(
        "live_invoice",
        own.status === 201 && hashOf(own.body) !== undefined && hashOf(own.body) === paymentHash,
        "The buyer's own order, asked for again, got the payment page's invoice.",
        `${own.status} in ${own.ms} ms${hashOf(own.body) === paymentHash ? "" : `: ${own.body.slice(0, 300)}`}`,
      ),
    );

    // Another buyer, with an order and a key of their own, and a visitor with
    // no key: neither may pay this order.
    const strangerContext = await browser.newContext();
    const strangerPage = await strangerContext.newPage();
    await order(strangerPage, baseUrl, 1);
    const theirs = await checkoutOn(strangerPage);
    const stranger = await PageClient.of(strangerContext, baseUrl, theirs.prefix, retryDelayMs);
    const refused = await stranger.createCheckout(reference);
    checks.push(
      check(
        "live_refuses_stranger",
        [401, 403, 404].includes(refused.status),
        "The module refused a checkout for another buyer's order, from a session with its own order and key.",
        `${refused.status} ${refused.body.slice(0, 200)}`,
      ),
    );
    const visitor = await PageClient.of(
      await browser.newContext(),
      baseUrl,
      prefix.replace(/public_key=[^&]+/, "public_key="),
      retryDelayMs,
    );
    const nobody = await visitor.createCheckout(reference);
    checks.push(
      check(
        "live_refuses_visitor",
        [401, 403, 404].includes(nobody.status),
        "The module refused a checkout from a visitor without the order's key.",
        `${nobody.status} ${nobody.body.slice(0, 200)}`,
      ),
    );

    if (paymentHash !== undefined) {
      checks.push(await backToBackCheck(buyer, reference, "", paymentHash));
      // The buyer opens the order's link on another device: a browser with no
      // session at the shop resumes the same invoice.
      const second = await (await browser.newContext()).newPage();
      second.on("pageerror", (error) => pageErrors.push(String(error)));
      await second.goto(link);
      const again = await payWithLightning(second);
      checks.push(
        check(
          "live_reload",
          again.created?.status === 201 && hashOf(again.created.body) === paymentHash,
          "Opening the order's payment link in another browser resumed the same checkout: the same invoice.",
          again.created === undefined
            ? "the payment page never asked for an invoice"
            : `${again.created.status} ${hashOf(again.created.body) === paymentHash ? "same payment hash" : again.created.body.slice(0, 200)}`,
        ),
      );
      if (options.paid !== undefined) {
        checks.push(
          ...(await paidChecks(buyer, reference, "", paymentHash, options.paid, options)),
        );
        // The open payment page sees the payment too, and moves on to LiteCart's order page.
        const shown = await page
          .locator("#box-openreceive-paid")
          .waitFor({ state: "visible", timeout: 60_000 })
          .then(() => true)
          .catch(() => false);
        checks.push(
          check(
            "live_page_paid",
            shown,
            "Once the order settled, the buyer's browser moved on to the order page, which says the payment was received.",
            shown ? undefined : `the page at ${page.url()} shows no payment`,
          ),
        );
      }
    }
    if (options.swap !== undefined) {
      try {
        // A new order, with no Lightning invoice yet: the swap is its first payment.
        await order(page, baseUrl, SWAP_PRODUCT);
        const swapOrder = await payWithLightning(page, false);
        // Each order has its own key, so its calls have their own prefix.
        const swapBuyer = await PageClient.of(context, baseUrl, swapOrder.prefix, retryDelayMs);
        checks.push(
          ...(await swapOrderChecks(swapBuyer, swapOrder.reference, "", options.swap, options)),
        );
      } catch (error) {
        checks.push(
          check("live_swap_paid", false, "The buyer paid an order by swap.", String(error)),
        );
      }
    }
  } catch (error) {
    checks.push(
      check(
        "live_page_invoice",
        false,
        "The buyer paid a new order on the payment page.",
        String(error),
      ),
    );
  } finally {
    await browser.close();
  }
  checks.push({
    ...check(
      "live_page_no_errors",
      pageErrors.length === 0,
      "The payment pages raised no script errors.",
      pageErrors.slice(0, 3).join(" | ") || undefined,
    ),
    severity: "polish",
  });
  return checks;
}
