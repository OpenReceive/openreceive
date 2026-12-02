// The panel a coin tile opens comes into view, in a real browser.
//
// Seen on video on 2026-12-01 (0.6.6): on a 1280x800 window, tapping USDT on a
// $5 order opened "Choose USDT network" under the coin tiles, below the fold,
// and nothing scrolled. A payer who does not scroll saw nothing happen.
// happy-dom has no layout and no scrolling, so only a browser can say where
// the chooser landed.
//
// The rules: the chooser is scrolled into view when the payer cannot see all
// of it, and only then; inside a shop's scrolling dialog the dialog scrolls,
// not the window; smooth, unless the payer asked for reduced motion; and the
// keyboard stays on the tile the payer pressed. The element and React's own
// renderer are both held to them: Vue, Svelte and Angular wrap the element.

import assert from "node:assert/strict";
import test from "node:test";
import { wrapperBundle } from "./helpers/real-browser-bundles.mjs";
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

process.env.LOG_LEVEL ??= "error";
test.after(closeEngines);

const REFERENCE = "order-reveal";
/** About $5 at the time of writing. */
const FIVE_DOLLARS_IN_SATS = 5_000;
/** A shop's header and product summary above the checkout, as on the video. */
const SHOP_HEADER_PX = 420;
const CHOOSER = "Choose USDT network";

/** Runs in the page before its scripts: every scrollIntoView, with its options. */
function recordReveals() {
  window.__reveals = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function scrollIntoView(arg) {
    window.__reveals.push({ id: this.id, arg: typeof arg === "object" ? { ...arg } : arg });
    return original.call(this, arg);
  };
}

const SURFACES = [
  {
    name: "the element",
    scope: "openreceive-checkout",
    async markup() {
      return `${checkoutTag({ reference: REFERENCE })}<script type="module" src="${STANDALONE_SCRIPT}"></script>`;
    },
    /** The tile the keyboard is on, by its picker key. */
    focused: () => {
      const active = document.querySelector("openreceive-checkout").shadowRoot.activeElement;
      return active?.getAttribute("data-or-picker-select") ?? active?.tagName ?? null;
    },
  },
  {
    name: "React's checkout",
    scope: "#app",
    async head(lab) {
      const styles = lab.asset(
        "openreceive.css",
        await (await fetch(`${lab.origin}/lab/standalone/openreceive-checkout.css`)).text(),
        "text/css",
      );
      return `<link rel="stylesheet" href="${styles}">`;
    },
    async markup(lab) {
      const script = lab.asset("react.js", await wrapperBundle("react"));
      return `<div id="app"></div><script type="module">
import "${script}";
window.mountCheckout(${JSON.stringify({ reference: REFERENCE, defaultTheme: "light" })}, { strict: false });
</script>`;
    },
    focused: () =>
      document.activeElement?.getAttribute("data-or-picker-select") ??
      document.activeElement?.getAttribute("aria-controls") ??
      document.activeElement?.tagName ??
      null,
  },
];

/**
 * One shop page. `wrap(checkout)` places the checkout on it; the default is a
 * shop header above a 440px column.
 */
async function visit(browser, surface, { viewport, reducedMotion, wrap } = {}) {
  const lab = await createLab();
  lab.stack.addOrder(REFERENCE, FIVE_DOLLARS_IN_SATS);
  const tab = await openTab(browser, lab, {
    viewport,
    ...(reducedMotion === undefined ? {} : { reducedMotion }),
  });
  await tab.context.addInitScript(recordReveals);
  const checkout = await surface.markup(lab);
  await tab.page.goto(
    lab.page(
      documentHtml({
        head: `<style>body { margin: 0; font-family: sans-serif; }</style>${(await surface.head?.(lab)) ?? ""}`,
        body:
          wrap?.(checkout) ??
          `<header style="height: ${SHOP_HEADER_PX}px; background: #eee">Shop</header>
<main style="width: 440px; margin: 0 auto 1200px">${checkout}</main>`,
      }),
    ),
  );
  const scope = tab.page.locator(surface.scope);
  const tile = scope.getByRole("button", { name: /^USDT/ });
  await tile.waitFor({ state: "visible", timeout: 15_000 });
  // The chooser is drawn twice (under the tile, under the grid) and CSS shows
  // one; its outer group comes first.
  const chooser = scope.getByRole("group", { name: CHOOSER }).filter({ visible: true }).first();
  return {
    lab,
    tab,
    page: tab.page,
    tile,
    chooser,
    reveals: () => tab.page.evaluate(() => window.__reveals),
    windowScroll: () => tab.page.evaluate(() => window.scrollY),
    focused: () => tab.page.evaluate(surface.focused),
    async close() {
      await tab.close();
      await lab.close();
    },
  };
}

/** The chooser's box against the screen and, when given, a scrolling box around it. */
async function placement(visit, frameSelector) {
  return visit.chooser.evaluate((panel, selector) => {
    const rect = panel.getBoundingClientRect();
    const frame =
      selector === undefined
        ? { top: 0, bottom: window.innerHeight }
        : document.querySelector(selector).getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      frameTop: frame.top,
      frameBottom: frame.bottom,
      inView: rect.top >= frame.top - 1 && rect.bottom <= frame.bottom + 1,
    };
  }, frameSelector);
}

/** Wait until the chooser is in view and the scroll has come to rest. */
async function settledInView(visit, frameSelector) {
  const deadline = Date.now() + 5_000;
  let last;
  while (Date.now() < deadline) {
    const now = await placement(visit, frameSelector);
    if (now.inView && last !== undefined && Math.abs(now.top - last.top) < 0.5) return now;
    last = now;
    await visit.page.waitForTimeout(100);
  }
  return last;
}

for (const engine of requestedEngines()) {
  for (const surface of SURFACES) {
    test(`${engine}, ${surface.name}: at 1280x800 the USDT chooser below the fold scrolls into view`, async (t) => {
      const { browser, skip } = await launchEngine(engine);
      if (skip !== undefined) return t.skip(skip);
      const page = await visit(browser, surface, { viewport: { width: 1280, height: 800 } });
      try {
        const tileBox = await page.tile.boundingBox();
        assert.ok(tileBox.y + tileBox.height <= 800, "the payer can see the USDT tile");
        await page.tile.click();
        await page.chooser.waitFor({ state: "visible", timeout: 10_000 });
        const where = await settledInView(page);
        assert.ok(where.inView, `the chooser is on screen (${JSON.stringify(where)})`);
        const scrolled = await page.windowScroll();
        assert.ok(scrolled > 0, "the window scrolled to it");
        // Where it opened: below the fold of the unscrolled page.
        assert.ok(where.bottom + scrolled > 800, "it had opened below the fold");
        // No further than it needed: the tiles' row is not pushed far off the top.
        assert.ok(where.bottom >= 800 - 40, "scrolled only as far as the chooser needs");
        const reveals = await page.reveals();
        assert.equal(reveals.length, 1, "one scroll");
        assert.deepEqual(reveals[0].arg, {
          block: "nearest",
          inline: "nearest",
          behavior: "smooth",
        });
        assert.match(String(await page.focused()), /USDT/i, "the keyboard stays on the USDT tile");
        assert.deepEqual(page.tab.seen.complaints, []);
      } finally {
        await page.close();
      }
    });

    test(`${engine}, ${surface.name}: a chooser already on screen does not move the page`, async (t) => {
      const { browser, skip } = await launchEngine(engine);
      if (skip !== undefined) return t.skip(skip);
      const page = await visit(browser, surface, { viewport: { width: 1280, height: 2000 } });
      try {
        await page.tile.click();
        await page.chooser.waitFor({ state: "visible", timeout: 10_000 });
        // Past the frame and any opening transition the reveal waits for.
        await page.page.waitForTimeout(800);
        assert.equal((await placement(page)).inView, true);
        assert.equal(await page.windowScroll(), 0, "the page did not scroll");
        assert.deepEqual(await page.reveals(), [], "nothing asked it to");
      } finally {
        await page.close();
      }
    });

    test(`${engine}, ${surface.name}: with reduced motion the chooser jumps into view`, async (t) => {
      const { browser, skip } = await launchEngine(engine);
      if (skip !== undefined) return t.skip(skip);
      const page = await visit(browser, surface, {
        viewport: { width: 1280, height: 800 },
        reducedMotion: "reduce",
      });
      try {
        await page.tile.click();
        await page.chooser.waitFor({ state: "visible", timeout: 10_000 });
        const where = await settledInView(page);
        assert.ok(where.inView, `the chooser is on screen (${JSON.stringify(where)})`);
        const reveals = await page.reveals();
        assert.equal(reveals.length, 1);
        assert.equal(reveals[0].arg.behavior, "auto", "no smooth scroll");
      } finally {
        await page.close();
      }
    });

    test(`${engine}, ${surface.name}: inside a shop's scrolling dialog the dialog scrolls, not the window`, async (t) => {
      const { browser, skip } = await launchEngine(engine);
      if (skip !== undefined) return t.skip(skip);
      const page = await visit(browser, surface, {
        viewport: { width: 1280, height: 800 },
        // Paymenter's payment dialog: fixed to the screen, scrolling inside.
        wrap: (checkout) => `<p style="height: 2000px">Invoice page</p>
<div style="position: fixed; inset: 0; display: grid; place-items: center; background: rgb(0 0 0 / 0.4)">
  <div id="dialog" role="dialog" style="width: 480px; max-height: 520px; overflow: auto; background: white">
    <p style="height: 260px; margin: 0">Pay invoice #42</p>
    ${checkout}
  </div>
</div>`,
      });
      try {
        await page.tile.click();
        await page.chooser.waitFor({ state: "visible", timeout: 10_000 });
        const where = await settledInView(page, "#dialog");
        assert.ok(
          where.inView,
          `the chooser is inside the dialog's view (${JSON.stringify(where)})`,
        );
        assert.ok(
          (await page.page.evaluate(() => document.getElementById("dialog").scrollTop)) > 0,
          "the dialog scrolled",
        );
        assert.equal(await page.windowScroll(), 0, "the page behind it did not");
      } finally {
        await page.close();
      }
    });

    test(`${engine}, ${surface.name}: on a phone-width column the chooser under its tile comes into view`, async (t) => {
      const { browser, skip } = await launchEngine(engine);
      if (skip !== undefined) return t.skip(skip);
      // A 280px column: the tiles stack and the chooser opens under its own
      // tile, where React grows it open with a transition.
      const page = await visit(browser, surface, {
        viewport: { width: 320, height: 640 },
        wrap: (checkout) => `<header style="height: 260px; background: #eee">Shop</header>
<main style="width: 280px; margin: 0 auto 1200px">${checkout}</main>`,
      });
      try {
        // The payer has scrolled the USDT tile to the bottom of the screen.
        await page.tile.evaluate((tile) => {
          window.scrollBy(0, tile.getBoundingClientRect().bottom - (window.innerHeight - 24));
        });
        const tileBox = await page.tile.boundingBox();
        assert.ok(tileBox.y + tileBox.height <= 640, "the payer can see the USDT tile");
        const before = await page.windowScroll();
        await page.tile.click();
        await page.chooser.waitFor({ state: "visible", timeout: 10_000 });
        const where = await settledInView(page);
        assert.ok(where.inView, `the chooser is on screen (${JSON.stringify(where)})`);
        assert.ok((await page.windowScroll()) > before, "the window scrolled to it");
      } finally {
        await page.close();
      }
    });
  }
}
