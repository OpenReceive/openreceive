// The amount caption under the QR is held to the QR's width, and the caption
// of an order priced in money ("19,174 sats / $12.00 USD") is wider than the
// QR. So it takes two lines on every platform, and the break has to fall
// between the two amounts. It used to fill the first line and leave "USD"
// alone on the second, which is how it was reported from Odoo at 1280 px.
//
// The lab's orders are priced in sats, so the test writes a money caption,
// made by the same formatter the checkout uses, into the caption the checkout
// drew. What is under test is the drawn caption's box and its wrapping.
import assert from "node:assert/strict";
import test from "node:test";
import { formatAmountCaption } from "../packages/js/browser/src/internal/checkout-format.ts";
import {
  checkoutTag,
  closeEngines,
  createLab,
  documentHtml,
  launchEngine,
  openTab,
  requestedEngines,
  STANDALONE_SCRIPT,
} from "./helpers/real-browser-lab.mjs";

test.after(closeEngines);

const REFERENCE = "order-amount-caption";

const CAPTIONS = [
  { amountLabel: "19,174 sats", fiatLabel: "$12.00", fiatCurrency: "USD" },
  { amountLabel: "131,260 sats", fiatLabel: "$87.00", fiatCurrency: "USD" },
  { amountLabel: "1,234,567 sats", fiatLabel: "$1,234.50", fiatCurrency: "USD" },
  { amountLabel: "26,321 sats", fiatLabel: "12.00 EUR", fiatCurrency: "EUR" },
];

/** The caption's text as the browser laid it out, one string per line. */
function drawnLines(text) {
  const root = document.querySelector("openreceive-checkout").shadowRoot;
  const caption = root.querySelector('[part="sats-detail"]');
  caption.textContent = text;
  const node = caption.firstChild;
  const lines = [];
  let top;
  for (let index = 0; index < text.length; index += 1) {
    const range = document.createRange();
    range.setStart(node, index);
    range.setEnd(node, index + 1);
    const box = range.getClientRects()[0];
    // A space the line broke at has no box of its own.
    if (box === undefined) continue;
    if (top === undefined || Math.abs(box.top - top) > 2) {
      lines.push("");
      top = box.top;
    }
    lines[lines.length - 1] += text[index];
  }
  const qr = root.querySelector('[part="qr"]').getBoundingClientRect();
  return {
    lines: lines.map((line) => line.trim()),
    captionWidth: caption.getBoundingClientRect().width,
    qrWidth: qr.width,
  };
}

for (const engine of requestedEngines()) {
  test(`${engine}: a money caption under the QR breaks between its two amounts`, async (t) => {
    const { browser, skip } = await launchEngine(engine);
    if (skip !== undefined) {
      t.skip(skip);
      return;
    }
    // A phone's width, and the width of Odoo's payment column at 1280 px.
    for (const width of [360, 730]) {
      const lab = await createLab();
      lab.stack.addOrder(REFERENCE, 2100);
      const tab = await openTab(browser, lab, { viewport: { width: 1280, height: 900 } });
      try {
        await tab.page.goto(
          lab.page(
            documentHtml({
              body: `<div style="width: ${width}px">${checkoutTag({ reference: REFERENCE })}<script type="module" src="${STANDALONE_SCRIPT}"></script></div>`,
            }),
          ),
        );
        const checkout = tab.page.locator("openreceive-checkout");
        await checkout
          .getByRole("button", { name: /Bitcoin/ })
          .first()
          .click();
        await checkout.locator('[part="sats-detail"]').waitFor({ timeout: 15_000 });
        for (const parts of CAPTIONS) {
          const text = formatAmountCaption(parts);
          const drawn = await tab.page.evaluate(drawnLines, text);
          assert.ok(
            drawn.captionWidth <= drawn.qrWidth + 1,
            `${width}px: the caption (${drawn.captionWidth}px) must stay as wide as the QR (${drawn.qrWidth}px) at most`,
          );
          // The slash may end the first line or start the second: the
          // browser evens the two lines out. What may not happen is a break
          // inside either amount.
          const fiat = text.slice(text.indexOf(" / ") + 3);
          const problem = `${width}px: "${text}" was drawn as ${JSON.stringify(drawn.lines)}`;
          assert.equal(
            drawn.lines.length,
            2,
            `${problem}; a caption wider than the QR takes two lines`,
          );
          assert.ok(
            drawn.lines[0].startsWith(parts.amountLabel),
            `${problem}; the sats amount must stay whole on the first line`,
          );
          assert.ok(
            drawn.lines[1].endsWith(fiat),
            `${problem}; the money amount and its currency code must share the second line`,
          );
          assert.equal(drawn.lines.join(" "), text, `${problem}; no text may be lost`);
        }
        assert.deepEqual(tab.seen.complaints, [], "nothing may reach the console");
      } finally {
        await tab.close();
        await lab.close();
      }
    }
  });
}
