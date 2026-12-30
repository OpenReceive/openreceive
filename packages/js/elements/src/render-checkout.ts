import {
  assertDisplayInvoice,
  type CheckoutInvoiceSnapshot,
  type CheckoutState,
  createCheckoutStatusModel,
  createLightningInvoiceDecodeUrl,
  deriveCheckoutStateLabels,
  deriveStatus,
  escapeHtml,
  formatAmountCaption,
  OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES,
  OPENRECEIVE_CHECKOUT_ELEMENT_SLOTS,
  OPENRECEIVE_CHECKOUT_ELEMENT_PARTS,
  OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES,
  OPENRECEIVE_THEME_TOGGLE_ELEMENT_PARTS,
  checkoutLabels,
  orClasses,
} from "@openreceive/browser/headless";

import { COPY_INVOICE_ICON } from "./dom-helpers.ts";

import { checkoutStyleTag } from "./element-styles.ts";

import { renderElementSwapPanelHtml } from "./render-swap-panel.ts";

import { renderPaymentWizardHtml } from "./render-wizard.ts";

import { renderTransactionDetailsHtml } from "./transaction-details.ts";

import { type CheckoutView, createElementCheckoutState, type ElementsWizardView } from "./views.ts";

export function renderCheckoutHtml(view: CheckoutView): string {
  // A wallet connection string must never reach a rendered page: it would land
  // in the copy button, the decode link and the QR payload. This used to be a
  // SIDE EFFECT of building the `lightning:` URI inside createCheckoutDisplayModel
  // — so deleting that call quietly removed the guard for any view without an
  // invoice-id. It is explicit now, and it is checked before anything is built.
  if (view.invoice !== "") assertDisplayInvoice(view.invoice);
  const checkoutState = view.liveState ?? createElementCheckoutState(view);
  // The caption reads the ATTRIBUTES, not the state: in create mode there is no
  // state yet, and the amount/fiat attributes are what the host rendered the
  // element with. Same label rule as the state carries — one derivation, two
  // sources, and the source stays the one it always was.
  const labels = deriveCheckoutStateLabels(view);
  const amountCaption = formatAmountCaption({
    amountLabel: labels.amountLabel,
    fiatLabel: labels.fiatLabel,
    fiatCurrency: view.fiat_quote?.fiat?.currency,
  });
  const satsDetail =
    amountCaption === undefined
      ? ""
      : `<div part="sats-detail" class="${orClasses.satsDetail}">${escapeHtml(amountCaption)}</div>`;
  const statusLabel =
    view.status ?? (checkoutState === undefined ? deriveStatus(view) : deriveStatus(checkoutState));
  // Amount/fiat already appear under the QR; pending is covered by WaitingState.
  const showSummaryMeta =
    statusLabel === "settled" || statusLabel === "expired" || statusLabel === "failed";
  const stateClass = statusLabel === "settled" ? orClasses.stateSettled : orClasses.statePending;
  const stateLabel = showSummaryMeta
    ? `<span part="state" class="${stateClass}" data-state="${escapeHtml(statusLabel)}">${escapeHtml(checkoutLabels.paymentState[statusLabel] ?? statusLabel)}</span>`
    : "";
  const status = checkoutState === undefined ? "" : renderElementPaymentStatusHtml(checkoutState);
  const statusModel =
    checkoutState === undefined ? undefined : createCheckoutStatusModel(checkoutState);
  // Ended unpaid: the invoice ran out, or the wallet reported it failed while
  // its clock still ran. Either way it can no longer be paid, so both get the
  // same screen: no QR, no copy, no countdown, and Start over.
  const endedUnpaid = statusModel?.phase === "expired" || statusModel?.phase === "failed";
  const settled = statusLabel === "settled";
  // Settled always shows the payment layout: after a swap deposit settles, the
  // selected swap asset would otherwise keep hiding it and blank the whole widget.
  const swapFocused = (view.wizard?.selectedSwapAsset ?? null) !== null;
  // The method grid owns the screen, even when the session holds a live invoice.
  // Keep invoice-only embeds (no wizard) and terminal status panels visible.
  const methodGridShowing =
    view.payment_wizard !== false && view.wizard?.selectedMethod == null && !swapFocused;
  const hideLightning =
    !settled &&
    (view.lightningRequested === false || swapFocused || (methodGridShowing && !endedUnpaid));
  // Expired keeps the wizard when a swap is FOCUSED, matching React
  // (checkout.ts: `!endedUnpaid || swapFocused`). Dropping it mid-swap kicked a
  // payer who had already sent a deposit back to the Lightning "Start over"
  // pane, hiding the swap panel's own expired/refund states — the one place
  // that can tell them what happens to their funds.
  //
  // It also stays when there is no expired Lightning layout to show in its
  // place (`hideLightning`: the attempt that expired is a swap and no Lightning
  // invoice was ever asked for). A payer who left that expired swap through
  // "Switch payment method" got an empty checkout: no panel, no list, no button.
  const wizard =
    (endedUnpaid && !swapFocused && !hideLightning) || settled || view.payment_wizard === false
      ? ""
      : renderPaymentWizardHtml(view.wizard);
  const step = (name: string) =>
    `${OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.step}="${escapeHtml(name)}"`;
  const copyButton = `<button part="${OPENRECEIVE_CHECKOUT_ELEMENT_PARTS.copy}" class="${orClasses.btn}" type="button" ${step(`lightning:${view.invoice_id ?? ""}`)}>${COPY_INVOICE_ICON}<span ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapCopyLabel}>${escapeHtml(checkoutLabels.copyInvoice)}</span></button>`;
  const decodeInvoice =
    view.invoice.trim() !== ""
      ? view.invoice
      : typeof view.wizard?.lightningInvoice === "string" &&
          view.wizard.lightningInvoice.trim() !== ""
        ? view.wizard.lightningInvoice
        : undefined;
  const decodeHref =
    decodeInvoice === undefined
      ? undefined
      : createLightningInvoiceDecodeUrl(decodeInvoice, view.decodeLinkUrl);
  const decodeButton =
    decodeHref === undefined
      ? ""
      : `<a part="decode-invoice" class="${orClasses.btn}" href="${escapeHtml(decodeHref)}" rel="noreferrer" target="_blank">${escapeHtml(checkoutLabels.decodeInvoice)}</a>`;
  const startOverButton = `<button part="${OPENRECEIVE_CHECKOUT_ELEMENT_PARTS.startOver}" class="${orClasses.btn}" type="button" ${step("expired")}>${escapeHtml(checkoutLabels.startOver)}</button>`;
  // Settled: the QR / copy / decode affordances are for paying, so they drop out and a
  // transaction-details panel takes their place next to the green "Payment received" status.
  const lightningPane =
    hideLightning || endedUnpaid || settled
      ? ""
      : `<div part="lightning-pane" class="${orClasses.lightningPane}">
          <div part="qr" class="${orClasses.qr}" ${OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.qr}></div>
          ${satsDetail}
        </div>`;
  const paymentLayoutClass =
    endedUnpaid || settled ? orClasses.paymentLayoutExpired : orClasses.paymentLayout;
  const metaRow =
    stateLabel === "" ? "" : `<div part="meta" class="${orClasses.meta}">${stateLabel}</div>`;
  const invoiceTitle =
    endedUnpaid || settled
      ? ""
      : `<p part="invoice-title" class="${orClasses.invoiceTitle}">${escapeHtml(checkoutLabels.bitcoinLightningInvoice)}</p>`;
  const actions = settled
    ? // No state means no attempt to derive one from (a standalone caller that
      // passed `status: "settled"` and no invoice-id), so the panel reads the
      // attributes directly.
      //
      // The SAME panel the swap flow renders one screen earlier: copy buttons
      // and explorer links, not un-copyable text. A payer's whole evidence that
      // they paid is a payment hash and, on a swap, a deposit txid, and this is
      // the screen they keep. No `decodeLinkUrl` is passed, so the bolt11 never
      // reaches a third party.
      renderTransactionDetailsHtml(checkoutState ?? { ...view, rail: view.rail ?? "lightning" })
    : endedUnpaid
      ? `<div part="actions" class="${orClasses.actions}">${startOverButton}</div>`
      : `<div part="actions" class="${orClasses.actions}">${copyButton}${decodeButton}</div>`;

  const resolvedTheme = view.theme ?? "light";
  // Above the amount and OUTSIDE the Lightning pane, which drops out on the
  // swap deposit panel, on expiry and on the receipt — the payer needs to know
  // what they are buying on all four screens, not just the first.
  const orderDescription =
    view.description === undefined || view.description === ""
      ? ""
      : `<p part="order-description" ${OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.orderDescription} class="${orClasses.orderDescription}">${escapeHtml(view.description)}</p>`;
  return `
    ${styleTag(view.inlineStyles)}
    <section part="root" data-theme="${escapeHtml(resolvedTheme)}" class="${orClasses.root}">
      <slot name="${OPENRECEIVE_CHECKOUT_ELEMENT_SLOTS.order}"></slot>
      ${orderDescription}
      ${
        view.mintingLightning
          ? `<div part="status" role="status" aria-live="polite" class="${orClasses.creating}">
              <span part="spinner" class="${orClasses.spinner}" aria-hidden="true"></span>
              <p ${step("minting")} tabindex="-1">${escapeHtml(checkoutLabels.preparingPayment)}</p>
            </div>`
          : ""
      }
      ${
        hideLightning
          ? ""
          : `<div part="payment-layout" class="${paymentLayoutClass}">
            ${lightningPane}
            <div part="payment-info" class="${orClasses.paymentInfo}">
              ${invoiceTitle}
              ${status}
              ${metaRow}
              ${actions}
            </div>
          </div>`
      }
      ${wizard}
    </section>
  `;
}

/**
 * `false` when the caller adopts the compiled stylesheet into the shadow root
 * instead (see element-styles.ts); the markup then carries no `<style>`.
 */
export interface RenderOpenReceiveStyleOptions {
  readonly inlineStyles?: boolean;
}

function styleTag(inlineStyles: boolean | undefined): string {
  return inlineStyles === false ? "" : checkoutStyleTag;
}

/**
 * The element's ONE failure panel: inline message, never an endless spinner and
 * never an empty shadow root.
 *
 * It shows the create-mode prepare failure, which is always re-runnable — the
 * payer clicks and the element POSTs again — so the panel always carries the
 * retry button.
 */
export function renderCheckoutCreateErrorHtml(
  message: string,
  options: RenderOpenReceiveStyleOptions & {
    readonly theme?: "light" | "dark";
  } = {},
): string {
  const resolvedTheme = options.theme ?? "light";
  const retryButton = `<button part="retry" class="${orClasses.btn}" type="button">Try again</button>`;
  return `
    ${styleTag(options.inlineStyles)}
    <section part="root" data-theme="${escapeHtml(resolvedTheme)}" class="${orClasses.root}" data-openreceive-create-error>
      <div part="status" role="alert" class="${orClasses.creating}">
        <div><strong>Could not start checkout.</strong></div>
        <p>${escapeHtml(message)}</p>
        ${retryButton}
      </div>
    </section>
  `;
}

/**
 * Refund-only mode's whole screen: the swap panel's refund state inside the
 * frame the wizard gives it, and nothing around it. No order slot, no amount,
 * no method grid, no breadcrumb, no way to start a payment: the order this
 * sits on takes none. The caller passes an attempt in one of the three refund
 * states; `:host([hidden])` in the shipped stylesheet covers every other case.
 */
export function renderCheckoutRefundOnlyHtml(
  invoice: CheckoutInvoiceSnapshot,
  options: RenderOpenReceiveStyleOptions & {
    readonly theme?: "light" | "dark";
    readonly wizard?: Pick<ElementsWizardView, "resumable" | "refundSubmitting" | "refundError">;
  } = {},
): string {
  const resolvedTheme = options.theme ?? "light";
  return `
    ${styleTag(options.inlineStyles)}
    <section part="root" data-theme="${escapeHtml(resolvedTheme)}" class="${orClasses.root}" data-openreceive-refund-only>
      <section part="wizard" class="${orClasses.wizard}" ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.root}>
        <div class="${orClasses.wizardBody}">
          <div part="wizard-results" class="${orClasses.wizardResults}">
            ${renderElementSwapPanelHtml(invoice, options.wizard)}
          </div>
        </div>
      </section>
    </section>
  `;
}

// Minimal "creating checkout" placeholder shown by a create-mode element (`reference` with no
// `invoice`) while the checkout is being created, before the invoice attributes are populated
// and the normal checkout UI takes over.
export function renderCheckoutCreatingHtml(
  options: RenderOpenReceiveStyleOptions & { readonly theme?: "light" | "dark" } = {},
): string {
  const resolvedTheme = options.theme ?? "light";
  return `
    ${styleTag(options.inlineStyles)}
    <section part="root" data-theme="${escapeHtml(resolvedTheme)}" class="${orClasses.root}" data-openreceive-creating>
      <div part="status" class="${orClasses.creating}">
        <span part="spinner" class="${orClasses.spinner}" aria-hidden="true"></span>
        <div><strong>Creating checkout…</strong></div>
      </div>
    </section>
  `;
}

export function renderThemeToggleHtml(
  label: string,
  options: RenderOpenReceiveStyleOptions = {},
): string {
  return `
    ${styleTag(options.inlineStyles)}
    <button
      aria-label="${escapeHtml(label)}"
      class="${orClasses.themeToggle}"
      part="${OPENRECEIVE_THEME_TOGGLE_ELEMENT_PARTS.button}"
      title="${escapeHtml(label)}"
      type="button"
      ${OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.themeToggle}
    >${escapeHtml(label)}</button>
  `;
}

const SETTLED_CHECK_ICON = `<svg part="settled-icon" class="${orClasses.settledIcon}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true" focusable="false"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12.75 11.25 15 15 9.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z"/></svg>`;

function renderElementPaymentStatusHtml(state: CheckoutState): string {
  const status = createCheckoutStatusModel(state);
  const countdown =
    status.countdownLabel === undefined
      ? ""
      : // Hidden from the live region around it, which would otherwise read
        // the time out every second; the element's announcer reads it at a
        // few marks instead.
        `<small part="countdown" class="${orClasses.countdown}" aria-hidden="true">${escapeHtml(status.countdownPrefix)} <strong class="${orClasses.countdownStrong}">${escapeHtml(status.countdownLabel)}</strong></small>`;

  return `
    <div part="status" role="status" aria-live="polite" class="${orClasses.paymentStatus}">
      ${status.waiting ? `<span part="spinner" class="${orClasses.spinner}" aria-hidden="true"></span>` : ""}
      ${status.phase === "settled" ? SETTLED_CHECK_ICON : ""}
      <div class="${orClasses.paymentStatusBody}">
        <strong class="${orClasses.paymentStatusTitle}"${status.phase === "settled" ? ` ${OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.step}="paid" tabindex="-1"` : ""}>${escapeHtml(status.title)}</strong>
        <p class="${orClasses.paymentStatusDetail}">${escapeHtml(status.detail)}</p>
        ${countdown}
      </div>
    </div>
  `;
}
