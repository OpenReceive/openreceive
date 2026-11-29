// The buyer's side of the starter shop's end-to-end run, in Chromium
// (Playwright): buy the sticker, land on the order's own page, and pay.
//
//   MODE=bitcoin (default)  pick Bitcoin: the element mints the invoice through
//                           POST /openreceive/checkouts and the TEST wallet settles it
//   MODE=swap               pick USDT on Solana: the element creates the swap
//                           through POST /openreceive/swaps; the TEST swap provider
//                           completes it and the TEST wallet settles its invoice
//   MODE=refund             the same swap, then the test provider reports the
//                           deposit underpaid and the buyer asks for a refund
//
// The order page must then say "Paid, thank you." (bitcoin, swap), or the
// checkout "Refund pending". Writes result-<mode>.json to OUT_DIR. SHOP_URL,
// TESTKIT_URL, FAKE_LSC_CA and OUT_DIR come from run.sh.
import { writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { completeAndSettle, recordRoutes, refund, startSwap } from "./swap-leg.mjs";

const shop = process.env.SHOP_URL;
const testkit = process.env.TESTKIT_URL ?? "http://127.0.0.1:17890";
const out = process.env.OUT_DIR ?? ".";
const mode = process.env.MODE ?? "bitcoin";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
const shot = (name) => page.screenshot({ path: `${out}/${mode}-${name}.png`, fullPage: true });
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
const routes = recordRoutes(page);
const result = { mode };
try {
  await page.goto(`${shop}/`);
  await page.getByRole("button", { name: /^Buy for/ }).click();
  await page.waitForURL(/\/orders\/[0-9a-f-]{36}$/);
  result.orderId = page.url().split("/").pop();
  const status = page.locator("#status");

  if (mode === "bitcoin") {
    const minted = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/openreceive/checkouts" &&
        response.request().method() === "POST",
      { timeout: 60_000 },
    );
    await page
      .locator("openreceive-checkout")
      .getByRole("button", { name: /bitcoin/i })
      .first()
      .click();
    const answer = await (await minted).json();
    result.paymentHash = answer.checkout?.payment_hash;
    if (!result.paymentHash) throw new Error(`no invoice: ${JSON.stringify(answer).slice(0, 300)}`);
    await shot("invoice");
    const settled = await fetch(`${testkit}/settle/${result.paymentHash}`, { method: "POST" });
    if (!settled.ok) throw new Error(`testkit settle: HTTP ${settled.status}`);
  } else {
    const swap = await startSwap(page);
    result.paymentHash = swap.checkout.payment_hash;
    result.depositAmount = `${swap.deposit_amount} USDT`;
    await shot("deposit");
    if (mode === "refund") {
      result.refund = await refund(page, swap);
      await shot("refund-pending");
    } else {
      result.providerOrderId = await completeAndSettle(swap);
    }
  }

  if (mode !== "refund") {
    await status.filter({ hasText: "Paid, thank you." }).waitFor({ timeout: 120_000 });
    await shot("paid");
  }
  result.status = (await status.textContent())?.trim();
} catch (error) {
  await shot("failure").catch(() => {});
  writeFileSync(`${out}/${mode}-failure.html`, await page.content().catch(() => ""));
  result.error = String(error?.stack ?? error);
} finally {
  await browser.close();
  result.routes = routes;
  result.errors = errors;
  writeFileSync(`${out}/result-${mode}.json`, `${JSON.stringify(result, null, 2)}\n`);
}
console.log(JSON.stringify(result));
if (result.error) process.exit(1);
