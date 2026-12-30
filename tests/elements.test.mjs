import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  checkoutElementStyles,
  checkoutLabels,
  formatMsats,
  OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES,
} from "@openreceive/browser/headless";
import {
  defineElements,
  OPENRECEIVE_THEME_TOGGLE_ELEMENT_TAG_NAME,
  renderCheckoutHtml,
  renderThemeToggleHtml,
} from "@openreceive/elements";
import { renderCheckoutCreatingHtml } from "../packages/js/elements/src/render-checkout.ts";
import { renderPaymentWizardHtml } from "../packages/js/elements/src/render-wizard.ts";

test("elements render display-safe checkout HTML", () => {
  const html = renderCheckoutHtml({
    wizard: { selectedMethod: "bitcoin" },
    invoice_id: "or_inv_test",
    invoice: "lnbc-test",
    payment_hash: "a".repeat(64),
    amount_msats: 200000,
    fiat_quote: {
      fiat: {
        currency: "USD",
        value: "0.05",
      },
    },
    transaction_state: "pending",
    workflow_state: "invoice_created",
    expires_at: Math.floor(Date.now() / 1000) + 600,
    theme: "dark",
  });

  assert.doesNotMatch(html, /lightning:lnbc-test/);
  assert.match(html, /data-theme="dark"/);
  assert.match(html, /Bitcoin Lightning invoice/);
  assert.match(html, /Waiting for payment/);
  // Fiat amount lives under the QR caption (not a duplicate meta badge while pending).
  assert.match(html, /\$0\.05/);
  assert.match(html, /Invoice expires in/);
  assert.match(html, /200 sats/);
  // Pending status is conveyed by WaitingState; avoid a redundant "pending" badge.
  assert.doesNotMatch(html, /part="state"/);
  assert.doesNotMatch(html, /aaaaaaaa\.\.\.aaaaaaaa/);
  assert.doesNotMatch(html, /<textarea/);
  // The BOLT11 never appears: without a host-configured decoder there is no
  // Decode link, and the invoice is not visible text either.
  assert.doesNotMatch(html, /lnbc-test/);
  assert.match(html, />Copy invoice</);
  assert.doesNotMatch(html, />Decode</);
  assert.doesNotMatch(html, />Open Wallet</);
  assert.match(html, /data-openreceive-wizard/);
  assert.match(html, /Bitcoin/);
  assert.doesNotMatch(html, />Crypto</);
  assert.doesNotMatch(html, /Credit Card/);
  assert.doesNotMatch(html, /Bank Transfer/);
});

test("a settled checkout reads Paid to the payer; data-state keeps the engine's word", () => {
  const html = renderCheckoutHtml({
    status: "settled",
    invoice_id: "or_inv_paid",
    invoice: "lnbc-paid",
    payment_hash: "c".repeat(64),
    amount_msats: 200000,
    fiat_quote: { fiat: { currency: "USD", value: "0.05" } },
    transaction_state: "settled",
    workflow_state: "paid",
    settled_at: Math.floor(Date.now() / 1000) - 5,
    expires_at: Math.floor(Date.now() / 1000) + 600,
  });

  assert.match(html, /<span part="state"[^>]*data-state="settled"[^>]*>Paid<\/span>/);
});

test("elements derive waiting display from browser checkout state", () => {
  const expiredHtml = renderCheckoutHtml({
    invoice_id: "or_inv_expired",
    invoice: "lnbc-expired",
    payment_hash: "b".repeat(64),
    transaction_state: "pending",
    workflow_state: "invoice_created",
    expires_at: Math.floor(Date.now() / 1000) - 1,
  });

  assert.match(expiredHtml, /Invoice expired/);
  assert.match(expiredHtml, /Start over/);
  assert.doesNotMatch(expiredHtml, /Invoice expires in/);
  assert.doesNotMatch(expiredHtml, /data-openreceive-qr/);
  assert.doesNotMatch(expiredHtml, /<textarea/);
  assert.doesNotMatch(expiredHtml, /lnbc-expired/);
  assert.doesNotMatch(expiredHtml, /data-openreceive-wizard/);
  assert.doesNotMatch(expiredHtml, /<span part="spinner"/);
});

test("elements render payment wizard route choices and providers from browser state", () => {
  const firstStep = renderPaymentWizardHtml();
  assert.match(firstStep, /Bitcoin/);
  assert.doesNotMatch(firstStep, />Crypto</);
  assert.doesNotMatch(firstStep, /Credit Card/);
  assert.doesNotMatch(firstStep, /Bank Transfer/);
  // The Bitcoin tile's icon is compiled-in SVG drawn inline, not a file URL.
  assert.match(firstStep, /<svg[^>]*role="img" aria-label="Bitcoin"/);
  assert.doesNotMatch(firstStep, /assets\/icons\//);
  assert.doesNotMatch(firstStep, /change payment method/);

  const loadingStep = renderPaymentWizardHtml({
    currenciesLoading: true,
  });
  assert.match(loadingStep, /Bitcoin/);
  assert.match(loadingStep, /Loading currencies/);
  assert.doesNotMatch(loadingStep, />Crypto</);

  const belowMin = renderPaymentWizardHtml({
    amountMsats: 3_000_000,
    fiat: { currency: "USD", value: "2.00" },
    swapOptions: [
      {
        pay_in_asset: "ETH_ETH",
        label: "ETH",
        network_label: "Ethereum",
        provider: "fixedfloat",
        available: false,
        unavailable_reason: "amount_too_small",
        minimum_invoice_amount_msats: 25_425_000,
      },
    ],
  });
  assert.match(belowMin, /Bitcoin/);
  assert.match(belowMin, /ETH/);
  assert.match(belowMin, /Minimum amount \$16\.95/);
  assert.doesNotMatch(belowMin, /Minimum payment/);
  assert.match(
    belowMin,
    /aria-disabled="true"[\s\S]*?<\/button>\s*<span class="[^"]*text-base-content\/70[^"]*">Minimum amount/,
  );

  const startingSol = renderPaymentWizardHtml({
    startingSwapAsset: "SOL_SOL",
    swapOptions: [
      {
        pay_in_asset: "SOL_SOL",
        label: "SOL",
        network_label: "Solana",
        provider: "fixedfloat",
        available: true,
      },
    ],
  });
  assert.match(startingSol, /aria-busy="true"/);
  assert.match(startingSol, /part="spinner"/);
  assert.match(startingSol, /disabled aria-disabled="true"/);
  assert.match(startingSol, />SOL</);

  const startingUsdtContinue = renderPaymentWizardHtml({
    selectedPickerKey: "swap:USDT",
    selectedSwapAssetByGroup: { USDT: "USDT_SOL" },
    startingSwapAsset: "USDT_SOL",
    swapOptions: [
      {
        pay_in_asset: "USDT_TRON",
        label: "USDT",
        network_label: "Tron",
        provider: "fixedfloat",
        available: true,
      },
      {
        pay_in_asset: "USDT_SOL",
        label: "USDT",
        network_label: "Solana",
        provider: "fixedfloat",
        available: true,
      },
      {
        pay_in_asset: "USDT_ETH",
        label: "USDT",
        network_label: "Ethereum",
        provider: "fixedfloat",
        available: true,
      },
    ],
  });
  assert.match(startingUsdtContinue, /part="method-confirm"/);
  assert.match(startingUsdtContinue, /Preparing payment/);
  assert.match(startingUsdtContinue, /part="spinner"/);
  assert.match(
    startingUsdtContinue,
    /part="method-confirm"[^>]*disabled aria-disabled="true"[^>]*aria-busy="true"/,
  );

  const usdtNetworksBelowMin = renderPaymentWizardHtml({
    amountMsats: 3_000_000,
    fiat: { currency: "USD", value: "2.00" },
    selectedPickerKey: "swap:USDT",
    swapOptions: [
      {
        pay_in_asset: "USDT_TRON",
        label: "USDT",
        network_label: "Tron",
        provider: "fixedfloat",
        available: false,
        unavailable_reason: "amount_too_small",
        minimum_invoice_amount_msats: 25_425_000,
      },
      {
        pay_in_asset: "USDT_SOL",
        label: "USDT",
        network_label: "Solana",
        provider: "fixedfloat",
        available: true,
        minimum_invoice_amount_msats: 2_800_000,
      },
      {
        pay_in_asset: "USDT_ETH",
        label: "USDT",
        network_label: "Ethereum",
        provider: "fixedfloat",
        available: false,
        unavailable_reason: "amount_too_small",
        minimum_invoice_amount_msats: 25_425_000,
      },
    ],
  });
  assert.match(usdtNetworksBelowMin, /Choose USDT network/);
  assert.match(usdtNetworksBelowMin, />Tron</);
  assert.match(usdtNetworksBelowMin, />Solana</);
  assert.match(usdtNetworksBelowMin, />Ethereum</);
  // Limit notes sit under greyed network tiles — not concatenated into the button label.
  assert.doesNotMatch(usdtNetworksBelowMin, /Tron · Minimum/);
  assert.doesNotMatch(usdtNetworksBelowMin, /Ethereum · Minimum/);
  assert.match(
    usdtNetworksBelowMin,
    /aria-disabled="true"[\s\S]*?>Tron<\/span>[\s\S]*?<\/button>\s*<span class="[^"]*text-base-content\/70[^"]*">Minimum amount/,
  );
  assert.match(
    usdtNetworksBelowMin,
    /aria-disabled="true"[\s\S]*?>Ethereum<\/span>[\s\S]*?<\/button>\s*<span class="[^"]*text-base-content\/70[^"]*">Minimum amount/,
  );

  const bitcoinStep = renderPaymentWizardHtml({
    selectedMethod: "bitcoin",
  });
  assert.match(bitcoinStep, /data-or-breadcrumb="method"/);
  assert.match(bitcoinStep, />Switch payment method<\/span>/);
  assert.match(bitcoinStep, />Bitcoin<\/span>/);
  assert.doesNotMatch(bitcoinStep, /data-or-breadcrumb="route"/);
  assert.doesNotMatch(bitcoinStep, /data-or-route="btc-lightning"/);
  assert.doesNotMatch(bitcoinStep, /part="route-picker"/);
  assert.doesNotMatch(bitcoinStep, /Choose Bitcoin Lightning/);
  assert.match(bitcoinStep, /Bitcoin Lightning/);
  assert.match(bitcoinStep, /browser wallet/);
  assert.match(bitcoinStep, /mobile wallet/);
  assert.match(bitcoinStep, /How To Pay/);
  assert.doesNotMatch(bitcoinStep, /part="country-select"/);
  assert.doesNotMatch(bitcoinStep, /Credit \/ debit card/);

  const tutorial = renderPaymentWizardHtml({
    selectedMethod: "bitcoin",
    activeTutorialProviderId: "strike",
    activeTutorialCopied: true,
    lightningInvoice: "lnbc1elementtutorial",
  });
  assert.match(tutorial, /Pay a Lightning invoice with Strike/);
  assert.match(
    tutorial,
    /part="tutorial-header-logo" alt="" src="data:image\/webp;base64,[A-Za-z0-9+/=]+"/,
  );
  // Once copied, the whole route shows at once: every wallet step with its frame.
  assert.equal(tutorial.match(/part="tutorial-step"/g)?.length, 4);
  assert.equal(tutorial.match(/part="tutorial-frame"/g)?.length, 4);
  assert.doesNotMatch(tutorial, /part="tutorial-frame"[^>]*"\s+hidden/);
  assert.doesNotMatch(tutorial, /opacity-40/);
  assert.match(tutorial, /<span part="tutorial-copy-label">✓ Invoice copied<\/span>/);
  assert.doesNotMatch(tutorial, /part="tutorial-copy"\s+class="[^"]*btn-lg/);
  assert.match(tutorial, /Choose Bitcoin wallet/);
  assert.doesNotMatch(tutorial, /part="tutorial-next"/);
  assert.doesNotMatch(tutorial, />Next<\/button>/);
  assert.match(tutorial, /part="tutorial-done"/);
  assert.doesNotMatch(tutorial, />Back<\/button>/);
  assert.doesNotMatch(tutorial, /Step \d of \d/);
  assert.doesNotMatch(tutorial, /assets\/pay_tutorials\/strike-1\.webp/);
  assert.doesNotMatch(tutorial, /href="lightning:/);

  // Step 1: Copy invoice leads the dialog, with the wallet steps greyed out
  // beneath it and no screenshot yet.
  const copyStepTutorial = renderPaymentWizardHtml({
    selectedMethod: "bitcoin",
    activeTutorialProviderId: "strike",
    lightningInvoice: "lnbc1elementtutorial",
  });
  assert.match(copyStepTutorial, /<span part="tutorial-copy-label">Copy invoice<\/span>/);
  assert.ok(
    copyStepTutorial.indexOf('part="tutorial-copy"') <
      copyStepTutorial.indexOf('part="tutorial-step"'),
    "Copy invoice sits above the wallet steps",
  );
  assert.match(copyStepTutorial, /part="tutorial-copy"\s+class="[^"]*btn-lg/);
  assert.equal(copyStepTutorial.match(/part="tutorial-step" class="[^"]*opacity-40/g)?.length, 4);
  assert.doesNotMatch(copyStepTutorial, /part="tutorial-frame"/);
  assert.doesNotMatch(copyStepTutorial, /part="tutorial-done"/);

  // The browser refused the copy: the steps open and step 1 is the invoice itself.
  const refusedTutorial = renderPaymentWizardHtml({
    selectedMethod: "bitcoin",
    activeTutorialProviderId: "strike",
    activeTutorialCopyRefused: true,
    lightningInvoice: "lnbc1elementtutorial",
  });
  assert.doesNotMatch(refusedTutorial, /part="tutorial-copy"/);
  assert.match(refusedTutorial, /Press and hold to copy/);
  assert.match(
    refusedTutorial,
    /part="tutorial-invoice"[^>]*readonly[^>]*value="lnbc1elementtutorial"/s,
  );
  assert.equal(refusedTutorial.match(/part="tutorial-frame"/g)?.length, 4);
  assert.doesNotMatch(refusedTutorial, /opacity-40/);
  assert.match(refusedTutorial, /part="tutorial-done"/);

  // A swap-route provider can open with no invoice to copy, so no copy step.
  const noInvoiceTutorial = renderPaymentWizardHtml({
    selectedMethod: "bitcoin",
    activeTutorialProviderId: "strike",
  });
  assert.doesNotMatch(noInvoiceTutorial, /part="tutorial-copy/);
  assert.equal(noInvoiceTutorial.match(/part="tutorial-step"/g)?.length, 4);
  assert.equal(noInvoiceTutorial.match(/part="tutorial-frame"/g)?.length, 4);
  assert.doesNotMatch(noInvoiceTutorial, /opacity-40/);
  assert.match(noInvoiceTutorial, /part="tutorial-done"/);
});

// Price first, as markup. A coin tile only selects: it carries the picker's
// select attribute and never the swap-start one, whatever the coin. The open
// tile's review step is the amount line and Continue, and Continue is the one
// control that carries an asset to start. (The click behaviour is pinned in
// tests/element-lifecycle.test.mjs; this is the HTML it is wired to.)
test("elements draw the review step: a tile selects, the amount shows, Continue starts", () => {
  const coin = (pay_in_asset, label, network_label) => ({
    pay_in_asset,
    label,
    network_label,
    provider: "fixedfloat",
    available: true,
  });
  const swapOptions = [
    coin("USDT_TRON", "USDT", "Tron"),
    coin("USDT_ETH", "USDT", "Ethereum"),
    coin("SOL_SOL", "SOL", "Solana"),
    coin("ETH_ETH", "ETH", "Ethereum"),
  ];
  const tileOf = (html, label) =>
    html.match(
      new RegExp(`<button\\s+part="method"[^>]*data-or-picker-select="swap:${label}"`),
    )?.[0];
  const estimates = (html) =>
    [...html.matchAll(/<p part="method-estimate"[^>]*>([\s\S]*?)<\/p>/g)].map((match) =>
      match[1].trim(),
    );

  const grid = renderPaymentWizardHtml({ swapOptions });
  for (const label of ["USDT", "SOL", "ETH"]) {
    assert.ok(tileOf(grid, label), `${label} is a select-only tile`);
    assert.match(tileOf(grid, label), /aria-pressed="false"/);
  }
  assert.doesNotMatch(grid, /data-or-swap-start/, "nothing on the grid starts a swap");
  assert.doesNotMatch(grid, /part="method-confirm"/, "no Continue until a coin is open");

  // A one-network coin, open, before its quote has answered.
  const solWaiting = renderPaymentWizardHtml({
    swapOptions,
    selectedPickerKey: "swap:SOL",
    quotingSwapAsset: "SOL_SOL",
  });
  assert.match(tileOf(solWaiting, "SOL"), /aria-pressed="true"/);
  assert.match(tileOf(solWaiting, "SOL"), /aria-expanded="true"/);
  assert.match(tileOf(solWaiting, "SOL"), /aria-controls="network-panel-sol"/);
  assert.match(solWaiting, /id="network-panel-sol"[^>]*part="method-review"/);
  assert.match(tileOf(solWaiting, "ETH"), /aria-pressed="false"/);
  // No network question for a coin with one answer.
  assert.doesNotMatch(solWaiting, /Choose SOL network/);
  assert.doesNotMatch(solWaiting, /data-or-swap-network/);
  // The amount line is there already, holding its height, with a spinner.
  assert.match(
    solWaiting,
    /<p part="method-estimate" aria-live="polite" aria-busy="true"[^>]*>\s*<span part="spinner"/,
  );
  // Continue does not wait for the amount.
  assert.match(
    solWaiting,
    /part="method-confirm"[^>]*data-or-picker-continue=""\s+data-or-swap-start="SOL_SOL"/,
  );
  assert.doesNotMatch(solWaiting, /part="method-confirm"[^>]*disabled/);
  // The only swap-start attributes in the picker are Continue's.
  assert.equal(
    solWaiting.match(/data-or-swap-start="/g).length,
    solWaiting.match(/part="method-confirm"/g).length,
  );

  // The quote answered.
  const solPriced = renderPaymentWizardHtml({
    swapOptions,
    selectedPickerKey: "swap:SOL",
    swapQuotes: { SOL_SOL: { pay_in_asset: "SOL_SOL", available: true, pay_amount: "0.04210000" } },
  });
  // Drawn twice, for narrow and wide layouts; both read the same.
  assert.deepEqual(estimates(solPriced), ["≈ 0.0421 SOL", "≈ 0.0421 SOL"]);
  assert.doesNotMatch(solPriced, /aria-busy="true"/);
  // One line and one action: no sentence to read.
  assert.doesNotMatch(solPriced, /Estimated|to settle this checkout/);

  // The quote failed: an empty line, no spinner, Continue as before.
  const solUnpriced = renderPaymentWizardHtml({ swapOptions, selectedPickerKey: "swap:SOL" });
  assert.deepEqual(estimates(solUnpriced), ["", ""]);
  assert.match(solUnpriced, /data-or-swap-start="SOL_SOL"/);

  // A coin on several networks: the chooser as before, with the amount line
  // already in place (empty) so choosing a network moves nothing.
  const usdtOpen = renderPaymentWizardHtml({ swapOptions, selectedPickerKey: "swap:USDT" });
  assert.match(usdtOpen, /Choose USDT network/);
  assert.deepEqual(estimates(usdtOpen), ["", ""]);
  assert.match(usdtOpen, /part="method-confirm"[^>]*disabled aria-disabled="true"/);
  assert.doesNotMatch(usdtOpen, /data-or-swap-start/);

  const usdtPriced = renderPaymentWizardHtml({
    swapOptions,
    selectedPickerKey: "swap:USDT",
    selectedSwapAssetByGroup: { USDT: "USDT_TRON" },
    swapQuotes: {
      USDT_TRON: { pay_in_asset: "USDT_TRON", available: true, pay_amount: "12.50" },
      USDT_ETH: { pay_in_asset: "USDT_ETH", available: true, pay_amount: "12.75" },
    },
  });
  assert.deepEqual(estimates(usdtPriced), ["≈ 12.50 USDT · Tron", "≈ 12.50 USDT · Tron"]);
  // The amount comes before Continue, in reading order.
  assert.match(
    usdtPriced,
    /part="method-estimate"[^>]*>≈ 12\.50 USDT · Tron<\/p>\s*<button\s+type="button"\s+part="method-confirm"/,
  );
  assert.match(usdtPriced, /data-or-swap-start="USDT_TRON"/);

  // Out of range by the quote: Continue is disabled and says why.
  const solTooSmall = renderPaymentWizardHtml({
    amountMsats: 3_000_000,
    fiat: { currency: "USD", value: "2.00" },
    swapOptions,
    selectedPickerKey: "swap:SOL",
    swapQuotes: {
      SOL_SOL: {
        pay_in_asset: "SOL_SOL",
        available: false,
        unavailable_reason: "amount_too_small",
        minimum_invoice_amount_msats: 25_425_000,
      },
    },
  });
  assert.match(
    solTooSmall,
    /part="method-confirm"[^>]*disabled aria-disabled="true"[^>]*>\s*Minimum amount \$16\.95<\/button>/,
  );
  assert.doesNotMatch(solTooSmall, /data-or-swap-start/);
  assert.deepEqual(estimates(solTooSmall), ["", ""]);
});

test("elements render package-owned theme toggle HTML", () => {
  const html = renderThemeToggleHtml("dark mode");
  assert.match(html, /data-openreceive-theme-toggle/);
  assert.match(html, /part="button"/);
  assert.match(html, /dark mode/);
  assert.doesNotMatch(html, /or-theme-toggle-icon-dark/);
  assert.equal(OPENRECEIVE_THEME_TOGGLE_ELEMENT_TAG_NAME, "openreceive-theme-toggle");
});

test("elements package exposes shared browser-owned checkout styles", () => {
  const manifest = JSON.parse(
    readFileSync(path.join(process.cwd(), "packages/js/elements/package.json"), "utf8"),
  );
  const styles = readFileSync(
    path.join(process.cwd(), "packages/js/elements/src/styles.css"),
    "utf8",
  );
  // The implementation is split by concern (M41); assert over every module.
  const source = readdirSync(path.join(process.cwd(), "packages/js/elements/src"))
    .filter((entry) => entry.endsWith(".ts"))
    .map((entry) =>
      readFileSync(path.join(process.cwd(), "packages/js/elements/src", entry), "utf8"),
    )
    .join("\n");

  assert.equal(manifest.exports["./styles.css"], "./dist/styles.css");
  assert.match(styles, /Generated by tools\/package\/build-browser-css\.mjs/);
  assert.match(
    renderCheckoutHtml({ invoice: "lnbc-style-test" }),
    new RegExp(escapeRegExp(checkoutElementStyles.trim().slice(0, 20))),
  );
  assert.match(
    renderThemeToggleHtml("dark mode"),
    new RegExp(escapeRegExp(checkoutElementStyles.trim().slice(0, 20))),
  );
  // The custom elements adopt one shared constructable stylesheet instead, so the
  // ~100KB sheet is not re-inserted and reparsed on every render.
  assert.doesNotMatch(renderCheckoutHtml({ invoice: "lnbc-style", inlineStyles: false }), /<style/);
  assert.doesNotMatch(renderThemeToggleHtml("dark mode", { inlineStyles: false }), /<style/);
  assert.match(source, /checkoutElementStyles/);
  assert.doesNotMatch(source, /themeToggleElementStyles/);
  assert.doesNotMatch(source, /--or-good-bg/);
  assert.doesNotMatch(source, /--or-theme-toggle-bg/);
});

test("elements show the method grid without an existing Lightning invoice pane", () => {
  const html = renderCheckoutHtml({ invoice: "lnbc-grid", inlineStyles: false });
  assert.match(html, /data-or-method="bitcoin"/);
  assert.match(html, /Pay this invoice/);
  assert.doesNotMatch(html, /part="payment-layout"/);
  assert.doesNotMatch(html, /Copy invoice/);
});

test("a shop with only Lightning opens on one button and does not ask the payer to choose", () => {
  const lightningOnly = renderPaymentWizardHtml({ swapOptions: [] });
  assert.match(lightningOnly, /data-or-method="bitcoin"/);
  assert.match(lightningOnly, /Pay this invoice/);
  assert.doesNotMatch(lightningOnly, /Choose how you want to pay/);
  // While the list is still loading there may yet be something to choose.
  assert.match(renderPaymentWizardHtml({ currenciesLoading: true }), /Choose how you want to pay/);
});

test("the invoice decode link is off until the host names a decoder", () => {
  const withoutDecoder = renderCheckoutHtml({ payment_wizard: false, invoice: "lnbc-decode-test" });
  assert.doesNotMatch(withoutDecoder, />Decode</);
  assert.doesNotMatch(withoutDecoder, /rizful/);
  assert.doesNotMatch(withoutDecoder, /lnbc-decode-test/);

  const withDecoder = renderCheckoutHtml({
    payment_wizard: false,
    invoice: "lnbc-decode-test",
    decodeLinkUrl: "https://decoder.example/decode",
  });
  assert.match(withDecoder, />Decode</);
  assert.match(withDecoder, /https:\/\/decoder\.example\/decode\?invoice=lnbc-decode-test/);

  // An existing query string keeps its parameters.
  assert.match(
    renderCheckoutHtml({
      payment_wizard: false,
      invoice: "lnbc-decode-test",
      decodeLinkUrl: "https://decoder.example/decode?lang=en",
    }),
    /decode\?lang=en&amp;invoice=lnbc-decode-test/,
  );
});

test("elements hide invoice text and reject NWC strings", () => {
  const html = renderCheckoutHtml({
    payment_wizard: false,
    invoice: "lnbc-test<&",
  });

  assert.doesNotMatch(html, /lnbc-test/);
  assert.doesNotMatch(html, /<textarea/);
  const nwc = `nostr+walletconnect://${"a".repeat(64)}?secret=${"b".repeat(64)}`;
  assert.throws(() => renderCheckoutHtml({ invoice: nwc }), /must not be an NWC/);
  // The guard is on the rendered invoice itself, not on a rail or an id. It
  // used to be a side effect of building the `lightning:` URI, which skipped
  // the checkout_lock rail and skipped any view with no invoice-id.
  assert.throws(
    () => renderCheckoutHtml({ invoice: nwc, rail: "checkout_lock" }),
    /must not be an NWC/,
  );
  assert.throws(
    () => renderCheckoutHtml({ invoice: nwc, invoice_id: "or_inv_nwc", rail: "swap" }),
    /must not be an NWC/,
  );
});

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("elements format sat and msat amounts", () => {
  assert.equal(formatMsats(1000), "1 sat");
  assert.equal(formatMsats(2000), "2 sats");
  assert.equal(formatMsats(1500), "1,500 msats");
  assert.throws(() => formatMsats(-1), /non-negative safe integer/);
});

test("elements expose a create-mode prefix attribute and creating placeholder", () => {
  // Create mode is driven by `reference` (+ optional `prefix`) with no `invoice`.
  assert.equal(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.reference, "reference");
  assert.equal(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.prefix, "prefix");

  const dark = renderCheckoutCreatingHtml({ theme: "dark", inlineStyles: false });
  assert.match(dark, /data-openreceive-creating/);
  assert.match(dark, /Creating checkout/);
  assert.match(dark, /part="root" data-theme="dark"/);
  assert.match(dark, /part="spinner"/);

  const noTheme = renderCheckoutCreatingHtml();
  // Unset theme defaults to light so shadow DOM never inherits OS dark via :root.
  assert.match(noTheme, /part="root" data-theme="light"/);
});

// See the React twin in tests/react-swap.test.mjs: the bookmark warning is only
// true when the checkout HAS a URL to come back to.
test("elements refund screen tells the payer to bookmark only when the checkout is resumable", () => {
  const wizard = (resumable) =>
    renderPaymentWizardHtml({
      ...(resumable === undefined ? {} : { resumable }),
      selectedSwapAsset: "USDT_SOL",
      swapOptions: [
        {
          pay_in_asset: "USDT_SOL",
          label: "USDT",
          network_label: "Solana",
          provider: "fixedfloat",
          available: true,
        },
      ],
      swapInvoice: {
        invoice_id: "or_inv_refund",
        rail: "swap",
        transaction_state: "pending",
        swap: {
          attempt_id: "or_swp_refund",
          provider: "fixedfloat",
          provider_order_id: "ABC123",
          pay_in_asset: "USDT_SOL",
          deposit_address: "SoLDeposit",
          deposit_amount: "15.01",
          deposit_received_amount: "10.00",
          provider_state: "refund_required",
          refund_reason: "underpaid",
          provider_expires_at: Math.floor(Date.now() / 1000) + 600,
          deposit_tx_id:
            "3VPLchnKgC42q69meEZWnnGCYA1Lz8xXQzFeKy6tEQtsDgckwBWpxGjVrCvQH8ieHcJjjNUKRB6gL2VJJhCwLGmw",
        },
      },
    });

  const html = wizard(true);
  assert.match(html, /Refund needed/);
  assert.match(html, /Payment details/);
  assert.match(html, /part="swap-refund-return"/);
  assert.match(html, /data-or-swap-refund-allowed="true"/);
  assert.match(html, /Review refund address/);
  assert.ok(html.includes(checkoutLabels.refundReturnWarning));
  // THE RETURN WARNING COMES FIRST. It used to sit last, under the support
  // details, which is the least-read position on the screen for the sentence
  // that decides whether the payer can come back at all — and they read it on
  // the way out, to fetch an address from another wallet, not on the way down.
  assert.ok(
    html.indexOf(checkoutLabels.refundReturnWarning) < html.indexOf("Review refund address"),
    "the return warning must precede the refund form",
  );
  assert.ok(
    html.indexOf(checkoutLabels.refundReturnWarning) < html.indexOf("Payment details"),
    "the return warning must precede the support details",
  );
  // The sentence names an affordance ("copy its URL"), so one is rendered.
  assert.ok(html.includes(checkoutLabels.refundReturnTitle));

  for (const resumable of [undefined, false]) {
    const unbookmarkable = wizard(resumable);
    assert.ok(unbookmarkable.includes(checkoutLabels.refundNoReturnWarning), String(resumable));
    assert.ok(!unbookmarkable.includes(checkoutLabels.refundReturnWarning), String(resumable));
    // The refund form survives: a payer on the screen can still submit one.
    assert.match(unbookmarkable, /Review refund address/);
  }

  // AND THE WAY OUT IS NOT OFFERED WHILE THE MONEY IS OWED. "Switch payment
  // method" puts the method grid over the refund form, which is the only screen
  // that can claim the deposit back.
  assert.doesNotMatch(html, /data-or-breadcrumb="swap-asset"/);
  assert.ok(!html.includes(checkoutLabels.switchPaymentMethod));
});

// The React twin is in tests/react-checkout-behavior.test.mjs.
test("elements restore the breadcrumb once the refund is no longer the payer's to request", () => {
  const wizard = (providerState) =>
    renderPaymentWizardHtml({
      selectedSwapAsset: "USDT_SOL",
      swapOptions: [
        {
          pay_in_asset: "USDT_SOL",
          label: "USDT",
          network_label: "Solana",
          provider: "fixedfloat",
          available: true,
        },
      ],
      swapInvoice: {
        invoice_id: "or_inv_refund_state",
        rail: "swap",
        transaction_state: "pending",
        swap: {
          attempt_id: "or_swp_refund_state",
          provider: "fixedfloat",
          pay_in_asset: "USDT_SOL",
          deposit_address: "SoLDeposit",
          deposit_amount: "15.01",
          provider_state: providerState,
          provider_expires_at: Math.floor(Date.now() / 1000) + 600,
        },
      },
    });

  // Owed: no exit.
  assert.doesNotMatch(wizard("refund_required"), /data-or-breadcrumb="swap-asset"/);
  // Requested or sent: the deposit is finished with, and switching method is how
  // the payer buys after all.
  assert.match(wizard("refund_pending"), /data-or-breadcrumb="swap-asset"/);
  assert.match(wizard("refunded"), /data-or-breadcrumb="swap-asset"/);
  // And the ordinary deposit screen keeps it throughout.
  assert.match(wizard("awaiting_deposit"), /data-or-breadcrumb="swap-asset"/);
});

test("elements definition fails clearly without DOM custom elements", () => {
  assert.throws(
    () =>
      defineElements({
        registry: undefined,
      }),
    /Custom elements are unavailable/,
  );
});

// The create-mode "prepare failure must not re-arm a prepare storm" rule is
// asserted behaviorally in tests/element-lifecycle.test.mjs ("a failed prepare
// plus a theme flip never re-prepares").

test("a shadow root is never filled with innerHTML", () => {
  // `root.innerHTML = html` parses the string as if it stood where the element
  // stands in the page. Inside a page's own form (a shop's order page), the
  // browser then drops every `<form>` tag in it: the refund form has no form,
  // and its button does nothing (Chromium, WebKit). `writeShadowHtml` parses
  // through a `<template>`, which has no page around it. happy-dom keeps the
  // tag either way, so the unit tests cannot see a new write of this kind;
  // tests/real-browser-reopen.test.mjs can, for the screens it walks.
  const directory = path.join(process.cwd(), "packages/js/elements/src");
  const writes = [];
  for (const entry of readdirSync(directory).filter((name) => name.endsWith(".ts"))) {
    const lines = readFileSync(path.join(directory, entry), "utf8").split("\n");
    lines.forEach((line, index) => {
      if (/^\s*(\*|\/\/)/.test(line)) return; // a comment may name it
      const match = /([\w.?]+)\.innerHTML\s*=/.exec(line);
      if (match !== null) writes.push(`${entry}:${index + 1} ${match[1]}`);
    });
  }
  // What is left writes into a node INSIDE the shadow tree, or into a node
  // that is in no page: neither has a form of the page above it.
  assert.deepEqual(
    writes.map((write) => write.replace(/:\d+/, "")),
    [
      "define-elements.ts qrTarget", // an <svg> into the QR slot
      "define-elements.ts target", // an <svg> into a swap QR slot
      "dom-helpers.ts template", // writeShadowHtml itself
      "transaction-details.ts host", // a detached <div>
    ],
  );
});
