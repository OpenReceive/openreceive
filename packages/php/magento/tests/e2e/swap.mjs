// The swap leg of run.sh in a real browser (OPENRECEIVE_E2E_SWAP=1): open an
// order's pay page (PAY_URL), pick USDT on Solana in the checkout, which
// creates the swap through POST /openreceive/swaps
// (tests/e2e-php-swap/swap-leg.mjs). MODE=swap: the TEST swap provider
// completes it, the TEST wallet settles the swap's invoice, and the page must
// say the payment arrived. MODE=refund: the test provider reports the deposit
// underpaid and the customer asks for a refund in the checkout. MODE=leave:
// the customer starts the swap and closes the tab; the line printed carries
// the swap for the next run. MODE=late-refund: that swap (SWAP, as MODE=leave
// printed it) gets its deposit after run.sh canceled the order; the customer
// opens the pay page again in this new browser and is refunded in the swap's
// refund screen. Prints one JSON line.
//
// Needs the repository's Playwright (npm ci at the root) and its Chromium.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(
  process.env.PLAYWRIGHT_FROM ?? path.resolve(here, "../../../../../package.json"),
)("playwright");
const { completeAndSettle, lateRefund, recordRoutes, refund, startSwap } = await import(
  path.resolve(here, "../../../../../tests/e2e-php-swap/swap-leg.mjs")
);
const mode = process.env.MODE ?? "swap";
const out = process.env.OUT_DIR;

const browser = await chromium.launch();
const result = { mode };
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const routes = recordRoutes(page);
  const shot = (name) =>
    out ? page.screenshot({ path: path.join(out, `${mode}-${name}.png`), fullPage: true }) : null;
  try {
    if (mode === "late-refund") {
      const swap = JSON.parse(process.env.SWAP);
      result.paymentHash = swap.checkout.payment_hash;
      result.refund = await lateRefund(page, process.env.PAY_URL, swap);
      await shot("refund-pending");
    } else {
      await page.goto(process.env.PAY_URL, { waitUntil: "networkidle" });
      const swap = await startSwap(page);
      result.paymentHash = swap.checkout.payment_hash;
      result.depositAmount = `${swap.deposit_amount} USDT`;
      await shot("deposit");
      if (mode === "refund") {
        result.refund = await refund(page, swap);
        await shot("refund-pending");
      } else if (mode === "leave") {
        // What the refund needs of the swap: its invoice, and an address valid on its network.
        result.swap = {
          checkout: { bolt11: swap.checkout.bolt11, payment_hash: swap.checkout.payment_hash },
          deposit_address: swap.deposit_address,
        };
      } else {
        result.providerOrderId = await completeAndSettle(swap);
        await page.waitForSelector("text=Payment received", { timeout: 120_000 });
        await shot("paid");
      }
    }
  } catch (error) {
    await shot("failure")?.catch(() => {});
    result.error = String(error?.stack ?? error);
  }
  result.routes = routes;
  result.errors = errors;
} finally {
  await browser.close();
}
console.log(JSON.stringify(result));
if (result.error || result.errors.length > 0) process.exitCode = 1;
