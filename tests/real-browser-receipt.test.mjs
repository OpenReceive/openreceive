// The receipt panel on a shop's own order page, in a real browser.
//
// `createTransactionDetailsElement` is the elements package's answer for a
// receipt page outside the checkout. Every rule in the shipped stylesheet is
// scoped under `[data-openreceive-root]`, and the element used to come back
// without it: mounted on its own it was an unstyled <details> until the shop
// wrapped it. It is its own style root now, with a resolved theme, as the
// checkout's root is. Only a browser computes the styles that proves it.

import assert from "node:assert/strict";
import test from "node:test";
import {
  closeEngines,
  createLab,
  documentHtml,
  launchEngine,
  openTab,
  requestedEngines,
  STANDALONE_SCRIPT,
} from "./helpers/real-browser-lab.mjs";

process.env.LOG_LEVEL ??= "error";
test.after(closeEngines);

/** What a shop reads from its settled `openreceive_payments` row. */
const PAID = {
  reference: "order-receipt",
  payment_hash: "ab".repeat(32),
  settled_at: 1_764_547_200,
};

/** Mount one receipt with `options` straight into <body>; read back what it looks like. */
async function mountReceipt(browser, options, contextOptions = {}) {
  const lab = await createLab();
  const tab = await openTab(browser, lab, {
    viewport: { width: 600, height: 600 },
    ...contextOptions,
  });
  try {
    await tab.page.goto(
      lab.page(
        documentHtml({
          head: `<link rel="stylesheet" href="/lab/standalone/openreceive-checkout.css">`,
          body: `<h1>Order paid</h1>
<script type="module">
import { createTransactionDetailsElement } from "${STANDALONE_SCRIPT}";
const receipt = createTransactionDetailsElement(${JSON.stringify(PAID)}, ${JSON.stringify(options)});
receipt.id = "receipt";
document.body.append(receipt);
window.__mounted = true;
</script>`,
        }),
      ),
    );
    await tab.page.waitForFunction(() => window.__mounted === true, null, { timeout: 10_000 });
    const seen = await tab.page.evaluate(() => {
      const receipt = document.getElementById("receipt");
      const summary = receipt.querySelector("summary");
      return {
        root: receipt.hasAttribute("data-openreceive-root"),
        theme: receipt.getAttribute("data-theme"),
        background: getComputedStyle(receipt).backgroundColor,
        radius: getComputedStyle(receipt).borderTopLeftRadius,
        summaryWeight: getComputedStyle(summary).fontWeight,
        pageBackground: getComputedStyle(document.body).backgroundColor,
      };
    });
    assert.deepEqual(tab.seen.complaints, []);
    return seen;
  } finally {
    await tab.close();
    await lab.close();
  }
}

/** Relative luminance-ish: the mean of the channels of an rgb()/oklch() computed colour, 0 to 255. */
function brightness(color) {
  const rgb = color.match(/rgba?\(([^)]+)\)/);
  if (rgb !== null) {
    const [r, g, b] = rgb[1].split(/[\s,/]+/).map(Number);
    return (r + g + b) / 3;
  }
  const oklch = color.match(/oklch\(([\d.]+)(%?)/);
  if (oklch !== null) return Number(oklch[1]) * (oklch[2] === "%" ? 2.55 : 255);
  throw new Error(`unreadable colour ${color}`);
}

const TRANSPARENT = /^(transparent|rgba\(0, 0, 0, 0\))$/;

for (const engine of requestedEngines()) {
  test(`${engine}: a receipt mounted on its own is styled, in the theme asked for`, async (t) => {
    const { browser, skip } = await launchEngine(engine);
    if (skip !== undefined) return t.skip(skip);

    const light = await mountReceipt(browser, { theme: "light" });
    assert.equal(light.root, true, "the receipt is its own style root");
    assert.equal(light.theme, "light");
    assert.doesNotMatch(light.background, TRANSPARENT, "the panel has its background");
    assert.notEqual(light.radius, "0px", "and its rounded box");
    assert.ok(Number(light.summaryWeight) >= 700, "the summary line is bold");
    assert.ok(brightness(light.background) > 128, `light means light (${light.background})`);

    const dark = await mountReceipt(browser, { theme: "dark" });
    assert.equal(dark.theme, "dark");
    assert.ok(brightness(dark.background) < 128, `dark means dark (${dark.background})`);
    // The scoped sheet stays inert outside the receipt.
    assert.match(dark.pageBackground, TRANSPARENT, "the shop's page is not restyled");
  });

  test(`${engine}: with no theme the receipt follows the payer's system`, async (t) => {
    const { browser, skip } = await launchEngine(engine);
    if (skip !== undefined) return t.skip(skip);
    assert.equal((await mountReceipt(browser, {}, { colorScheme: "dark" })).theme, "dark");
    assert.equal((await mountReceipt(browser, {}, { colorScheme: "light" })).theme, "light");
  });
}
