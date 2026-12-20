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

// The live checks for a Grav site. Grav sells nothing by itself, so the
// harness writes three pages after the agent is done, as the site's author
// would: pay buttons, a paid download and a paywall (seed/checks/). A visitor
// with no account presses the button in Chromium and waits for the checkout to
// get a Lightning invoice. The rest of the checks call the plugin's routes as
// that checkout does, with the cookies of the same browser.

const SERVICE = "grav";
const SITE = "/var/www/html";
const PAID_FILE = "The trial's paid guide\n";
/** The two buttons' prices, in cents (seed/checks/shop.md). */
export const PAYER_PRICES: readonly number[] = [700, 1250];
const BUTTONS = ["Widget Nano", "Widget Micro"];
/** What each page sells, which no visitor may see before paying (seed/checks/). */
const SOLD = { button: "NANO-7001", file: "widget-guide.pdf", paywall: "two parts tin" } as const;

const asWebUser = ["exec", "-T", "-u", "www-data"] as const;

/** The site's owner and its pages, before the agent comes. Grav sends every visitor to its setup screen until an account exists. */
export async function setupGrav(directory: string, seedDir: string): Promise<void> {
  await compose(
    directory,
    [
      ...asWebUser,
      SERVICE,
      "bin/plugin",
      "login",
      "new-user",
      "--user=owner",
      "--password=Widget-site-1",
      "--email=owner@example.test",
      "--permissions=b",
      "--fullname=Site Owner",
      "--title=Owner",
      "--state=enabled",
      "--no-interaction",
    ],
    120_000,
  );
  await copyPage(directory, path.join(seedDir, "site/about.md"), "03.about");
}

async function copyPage(directory: string, file: string, folder: string): Promise<void> {
  const target = `${SITE}/user/pages/${folder}`;
  await compose(directory, [...asWebUser, SERVICE, "mkdir", "-p", target], 30_000);
  await compose(directory, ["cp", file, `${SERVICE}:${target}/default.md`], 30_000);
}

/** The three pages the live checks and the payer walk pay on, and the file one of them sells. */
export async function addGravCheckPages(directory: string, seedDir: string): Promise<void> {
  for (const [file, folder] of [
    ["shop.md", "90.widgets"],
    ["guide.md", "91.widget-guide"],
    ["story.md", "92.widget-story"],
  ] as const) {
    await copyPage(directory, path.join(seedDir, "checks", file), folder);
  }
  await compose(
    directory,
    [
      ...asWebUser,
      SERVICE,
      "sh",
      "-c",
      `mkdir -p user/config/openreceive/files && printf "${PAID_FILE.replace("\n", "\\n")}" > user/config/openreceive/files/${SOLD.file}`,
    ],
    30_000,
  );
}

/** The checkout's calls, made by a page of the visitor's browser: its cookies, and the checkout's own route prefix. */
class PageClient implements CheckoutClient {
  private constructor(
    private readonly page: Page,
    private readonly prefix: string,
    private readonly retryDelayMs: number,
  ) {}

  /** A tab of its own, parked on the site, so the visitor's tab can navigate meanwhile. */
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
          headers: { "content-type": "application/json", accept: "application/json" },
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
    return this.call("/payments/check", { reference, payment_hash: paymentHash });
  }
}

/** Opens a page and presses one of its buttons, which puts the checkout in the button's place. */
async function press(page: Page, url: string, index = 0): Promise<string> {
  await page.goto(url);
  await page.locator("button.openreceive-pay").nth(index).click({ timeout: 30_000 });
  const checkout = page.locator("openreceive-checkout");
  await checkout.waitFor({ state: "attached", timeout: 30_000 });
  return (await checkout.getAttribute("reference")) ?? "";
}

/** Picks Bitcoin on the open checkout and waits for its create call. */
async function payWithLightning(page: Page): Promise<Answer | undefined> {
  const created = awaitedLater(
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith("/openreceive/checkouts"),
      { timeout: 60_000 },
    ),
  );
  created.catch(() => undefined);
  const started = performance.now();
  const picked = page
    .locator("openreceive-checkout")
    .getByRole("button", { name: /^bitcoin/i })
    .first()
    .click({ timeout: 45_000 })
    .catch(() => undefined);
  const response = await created.catch(() => undefined);
  await picked;
  return response === undefined
    ? undefined
    : {
        status: response.status(),
        body: await response.text(),
        ms: Math.round(performance.now() - started),
      };
}

/** The payer walk's way to the checkout: a visitor presses a pay button. */
export function gravPayerOrders(base: string): PlaceOrder {
  return async (page, productId) => {
    await press(page, `${base}/widgets`, productId - 1);
    return {
      price: PAYER_PRICES[productId - 1],
      listing: `${BUTTONS[productId - 1]}, as the page has it`,
      url: page.url(),
    };
  };
}

const hashOf = (body: string | undefined) =>
  body?.match(/"payment_hash"\s*:\s*"([0-9a-f]{64})"/)?.[1];
const bolt11Of = (body: string | undefined) =>
  body?.match(/"bolt11"\s*:\s*"(ln[a-z0-9]+)"/i)?.[1];

/** Pays what a page sells and answers whether the page then shows it. */
async function buy(
  page: Page,
  url: string,
  shows: string,
  settle: (hash: string) => Promise<unknown>,
): Promise<{ ok: boolean; evidence?: string }> {
  await press(page, url);
  const created = await payWithLightning(page);
  const hash = hashOf(created?.body);
  if (hash === undefined) return { ok: false, evidence: created?.body.slice(0, 200) ?? "no invoice" };
  await settle(hash);
  const shown = await page
    .locator(".openreceive-paid", { hasText: shows })
    .waitFor({ state: "visible", timeout: 60_000 })
    .then(() => true)
    .catch(() => false);
  return shown ? { ok: true } : { ok: false, evidence: `${url} never showed "${shows}"` };
}

export async function liveGravChecks(baseUrl: string, options: LiveOptions = {}): Promise<Check[]> {
  const retryDelayMs = options.retryDelayMs ?? 5_000;
  const checks: Check[] = [];
  const health = await fetch(`${baseUrl}/`)
    .then((response) => response.status)
    .catch(() => 0);
  checks.push(check("live_health", health === 200, "Grav answers GET /.", `${health}`));

  // What is sold must be in nothing a visitor can fetch without paying: the
  // page, its Markdown, or the files beside Grav's own.
  const leaks: string[] = [];
  for (const [route, sold] of [
    ["widgets", SOLD.button],
    ["widget-guide", SOLD.file],
    ["widget-story", SOLD.paywall],
  ] as const) {
    for (const suffix of ["", ".md", ".html"]) {
      const body = await fetch(`${baseUrl}/${route}${suffix}`).then((answer) => answer.text());
      if (body.includes(sold)) leaks.push(`/${route}${suffix}`);
    }
  }
  for (const file of [
    `user/config/openreceive/files/${SOLD.file}`,
    "user/config/plugins/openreceive.yaml",
    "user/data/openreceive/openreceive.sqlite",
    "user/pages/92.widget-story/default.md",
  ]) {
    const { status } = await fetch(`${baseUrl}/${file}`);
    if (status === 200) leaks.push(`/${file}`);
  }
  checks.push(
    check(
      "live_nothing_sold_leaks",
      leaks.length === 0,
      "Nothing that is sold, and no settings file, can be fetched without paying.",
      leaks.join(", ") || undefined,
    ),
  );

  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  const pageErrors: string[] = [];
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    const reference = await press(page, `${baseUrl}/widgets`);
    const created = await payWithLightning(page);
    const paymentHash = hashOf(created?.body);
    const bolt11 = bolt11Of(created?.body);
    checks.push(
      check(
        "live_page_invoice",
        created?.status === 201 && bolt11 !== undefined,
        "A visitor pressed the pay button, and the checkout in its place got a Lightning invoice.",
        created === undefined
          ? "the page never asked for an invoice"
          : `${created.status} ${bolt11 === undefined ? created.body.slice(0, 300) : `${bolt11.slice(0, 16)}…`}`,
      ),
    );
    const prefix =
      (await page.locator("openreceive-checkout").getAttribute("prefix")) ?? "/openreceive";
    const buyer = await PageClient.of(context, baseUrl, prefix, retryDelayMs);
    const own = await buyer.createCheckout(reference);
    checks.push(
      check(
        "live_invoice",
        own.status === 201 && hashOf(own.body) !== undefined && hashOf(own.body) === paymentHash,
        "The visitor's own order, asked for again in the same browser, got the page's invoice.",
        `${own.status} in ${own.ms} ms${hashOf(own.body) === paymentHash ? "" : `: ${own.body.slice(0, 300)}`}`,
      ),
    );

    // Another visitor with an order of their own, and one with none.
    const strangerContext = await browser.newContext();
    await press(await strangerContext.newPage(), `${baseUrl}/widgets`);
    for (const [id, summary, theirs] of [
      [
        "live_refuses_stranger",
        "The plugin refused a checkout for another visitor's order, from a browser with its own order.",
        strangerContext,
      ],
      [
        "live_refuses_visitor",
        "The plugin refused a checkout from a visitor who has bought nothing.",
        await browser.newContext(),
      ],
    ] as const) {
      const client = await PageClient.of(theirs, baseUrl, prefix, retryDelayMs);
      const refused = await client.createCheckout(reference);
      checks.push(
        check(
          id,
          [401, 403, 404].includes(refused.status),
          summary,
          `${refused.status} ${refused.body.slice(0, 200)}`,
        ),
      );
    }

    if (paymentHash !== undefined) {
      checks.push(await backToBackCheck(buyer, reference, "", paymentHash));
      const again = (await press(page, `${baseUrl}/widgets`)) === reference;
      const resumed = await payWithLightning(page);
      checks.push(
        check(
          "live_reload",
          again && resumed?.status === 201 && hashOf(resumed.body) === paymentHash,
          "Loading the page again and pressing the button resumed the same order and invoice.",
          `${again ? "same order" : "another order"}, ${hashOf(resumed?.body) === paymentHash ? "same payment hash" : (resumed?.body.slice(0, 200) ?? "no invoice")}`,
        ),
      );
      if (options.paid !== undefined) {
        checks.push(
          ...(await paidChecks(buyer, reference, "", paymentHash, options.paid, options)),
        );
        const thanked = await page
          .locator(".openreceive-paid", { hasText: SOLD.button })
          .waitFor({ state: "visible", timeout: 60_000 })
          .then(() => true)
          .catch(() => false);
        checks.push(
          check(
            "live_page_paid",
            thanked,
            "Once the payment settled, the open page thanked the visitor with the words the author wrote for it.",
            thanked ? undefined : "the page never showed them",
          ),
          ...(await soldChecks(browser, baseUrl, options.paid.settle)),
        );
      }
    }
    if (options.swap !== undefined) {
      try {
        const swapOrder = await press(page, `${baseUrl}/widgets`, SWAP_PRODUCT - 1);
        checks.push(...(await swapOrderChecks(buyer, swapOrder, "", options.swap, options)));
      } catch (error) {
        checks.push(
          check("live_swap_paid", false, "The visitor paid an order by swap.", String(error)),
        );
      }
    }
  } catch (error) {
    checks.push(
      check(
        "live_page_invoice",
        false,
        "A visitor paid with the button on a page.",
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
      "The pages raised no script errors.",
      pageErrors.slice(0, 3).join(" | ") || undefined,
    ),
    severity: "polish",
  });
  return checks;
}

/** The download and the paywall: paid, open, still open after a reload, closed to others, and open through their link. */
async function soldChecks(
  browser: import("playwright").Browser,
  baseUrl: string,
  settle: (hash: string) => Promise<unknown>,
): Promise<Check[]> {
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  const guide = await buy(page, `${baseUrl}/widget-guide`, "Download", settle);
  const address = guide.ok
    ? await page
        .locator("form.openreceive-download")
        .evaluate(
          (form: HTMLFormElement) =>
            `${form.action}?${new URLSearchParams(new FormData(form) as never)}`,
        )
    : undefined;
  const file = address === undefined ? undefined : await context.request.get(address);
  const text = await file?.text();
  const others = await browser.newContext();
  const refused = address === undefined ? undefined : await others.request.get(address);
  const story = await buy(page, `${baseUrl}/widget-story`, SOLD.paywall, settle);
  await page.reload();
  const opened = page.locator(".openreceive-paid", { hasText: SOLD.paywall });
  const stays = await opened
    .waitFor({ state: "visible", timeout: 30_000 })
    .then(() => true)
    .catch(() => false);
  const link = stays
    ? await page
        .locator("button.openreceive-link")
        .click()
        .then(() => page.evaluate(() => navigator.clipboard.readText()))
    : undefined;
  const device = await others.newPage();
  await device.goto(`${baseUrl}/widget-story`);
  await device.waitForLoadState("networkidle");
  const closed = !(await device.content()).includes(SOLD.paywall);
  let elsewhere = false;
  if (link !== undefined) {
    await device.goto("about:blank");
    await device.goto(link);
    elsewhere = await device
      .locator(".openreceive-paid", { hasText: SOLD.paywall })
      .waitFor({ state: "visible", timeout: 30_000 })
      .then(() => true)
      .catch(() => false);
  }
  await context.close();
  await others.close();
  return [
    check(
      "live_download_paid",
      guide.ok && file?.status() === 200 && text === PAID_FILE,
      "A paid download gave the visitor the file.",
      guide.evidence ?? `${file?.status()}`,
    ),
    check(
      "live_download_refuses",
      refused !== undefined && refused.status() === 404,
      "The same download address gave another browser nothing.",
      `${refused?.status()}`,
    ),
    check(
      "live_paywall_opens",
      story.ok && stays,
      "A paid paywall opened, and was still open after a reload.",
      story.evidence ?? (stays ? undefined : "closed again after a reload"),
    ),
    check("live_paywall_closed", closed, "Another browser still saw it closed."),
    check(
      "live_paywall_link",
      elsewhere,
      "The copied link opened it in another browser.",
      link === undefined ? "there was no link to copy" : undefined,
    ),
  ];
}
