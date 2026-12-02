// Everything the payer sees once a swap has started: the deposit panel and its
// refund facts, network warnings, fee breakdown, transaction details, and
// support details, plus the swap-start actions the wizard offers. React's
// counterpart is react/src/swap.ts.
import {
  type CheckoutInvoiceSnapshot,
  checkoutLabels,
  OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES,
  createSwapDisplayModel,
  currentCheckoutUrl,
  escapeHtml,
  OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES,
  orClasses,
  type SwapDisplayModel,
  type SwapLimitContext,
  swapAssetMatchesRoute,
  swapOptionLimitMessage,
} from "@openreceive/browser/headless";
import { renderElementSwapCopyDetailHtml } from "./dom-helpers.ts";
import { renderTransactionDetailsHtml } from "./transaction-details.ts";
import type { ElementsSwapOption, ElementsWizardView } from "./views.ts";

export function renderElementSwapActionsHtml(
  routeKey: string,
  options: readonly ElementsSwapOption[],
  view: ElementsWizardView,
): string {
  // Out-of-range assets stay in the list but render as a disabled button with
  // the limit reason, instead of being hidden.
  const shown = options
    .filter((option) => option.provider.length > 0)
    .filter((option) => swapAssetMatchesRoute(routeKey, option.pay_in_asset));
  if (shown.length === 0) return "";

  return `
    <div part="swap-actions" class="${orClasses.swapActions}">
      ${shown
        .map((option) => {
          const disabled = option.available === false;
          const limitMessage = elementsSwapLimitMessage(option, view);
          const info = disabled
            ? limitMessage === undefined
              ? ""
              : `<p part="swap-warning" class="${orClasses.swapWarning}">${escapeHtml(limitMessage)}</p>`
            : option.pay_amount === undefined
              ? ""
              : `<p part="swap-estimate" class="${orClasses.swapEstimate}">Estimated ${escapeHtml(option.pay_amount)} ${escapeHtml(option.label)} to settle this checkout.</p>`;
          return `
        <div class="${orClasses.swapAction}">
        ${info}
        <button
          part="swap-start"
          class="${orClasses.swapStart}"
          ${disabled ? "" : `${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapStart}="${escapeHtml(option.pay_in_asset)}"`}
          ${disabled ? 'disabled aria-disabled="true"' : ""}
          type="button"
        >${escapeHtml(
          checkoutLabels.createPaymentAddress
            .replace("{asset}", option.label)
            .replace("{network}", option.network_label),
        )}</button>
        </div>
      `;
        })
        .join("")}
    </div>
  `;
}

/**
 * The invoice-side amount the swap limits are quoted against, read off the
 * element's flat view props. React passes the checkout snapshot straight
 * through; this is the same context assembled from attributes.
 */
export function elementsSwapLimitContext(view: ElementsWizardView): SwapLimitContext | undefined {
  if (view.amountMsats === undefined) return undefined;
  return {
    amount_msats: view.amountMsats,
    ...(view.fiat?.currency === undefined || view.fiat.value === undefined
      ? {}
      : { fiat: { currency: view.fiat.currency, value: view.fiat.value } }),
  };
}

// Short reason for an out-of-range swap asset in the web-component surface,
// sharing the React wizard's canonical message via the browser helper.
export function elementsSwapLimitMessage(
  option: ElementsSwapOption,
  view: ElementsWizardView,
): string | undefined {
  return swapOptionLimitMessage(option, elementsSwapLimitContext(view));
}

export function renderElementSwapPanelHtml(
  invoice: CheckoutInvoiceSnapshot,
  view: ElementsWizardView = {},
): string {
  const display = createSwapDisplayModel(invoice, {
    ...(view.resumable === undefined ? {} : { resumable: view.resumable }),
    ...(view.fiat === undefined ? {} : { fiat: view.fiat }),
  });
  if (display === undefined) return "";
  // The element that takes focus when this screen opens; see focusCheckoutStep.
  const step = (name: string) =>
    `${OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.step}="${escapeHtml(`swap-${name}:${display.attemptId}`)}" tabindex="-1"`;
  const backButton = `
    <button part="swap-back" class="${orClasses.swapBack}" ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapBack} type="button">${escapeHtml(checkoutLabels.payWithLightningInstead)}</button>
  `;
  const supportDetails = renderElementSwapSupportDetailsHtml(display);
  const heading = `
    <div part="swap-heading" class="${orClasses.swapHeading}">
      <strong class="${orClasses.swapHeadingTitle}" ${step(display.state)}>${escapeHtml(display.providerStateLabel)}</strong>
      <span class="${orClasses.swapHeadingDetail}">${escapeHtml(display.providerStateDetail)}</span>
    </div>
  `;
  // The same two strings, as an alert. "Refund needed" is not a section title:
  // it is the payer being told their money did not go where they sent it for.
  const refundHeading = `
    <div part="swap-heading" class="${orClasses.swapRefundHeading}" role="alert">
      ${renderElementAlertIconHtml("warning")}
      <div class="${orClasses.swapNetworkWarningContent}">
        <strong class="${orClasses.swapHeadingTitle}" ${display.state === "refund_required" && display.refundAddress !== undefined ? "" : step(display.state)}>${escapeHtml(display.providerStateLabel)}</strong>
        <span class="${orClasses.swapHeadingDetail}">${escapeHtml(display.providerStateDetail)}</span>
      </div>
    </div>
  `;

  if (display.state === "creating") {
    return `
      <section part="swap-panel" class="${orClasses.swapPanel}">
        <div part="status" class="${orClasses.paymentStatus}">
          <span part="spinner" class="${orClasses.spinner}" aria-hidden="true"></span>
          <div class="${orClasses.paymentStatusBody}">
            <strong class="${orClasses.paymentStatusTitle}" ${step("creating")}>${escapeHtml(display.providerStateLabel)}</strong>
            <p class="${orClasses.paymentStatusDetail}">${escapeHtml(display.providerStateDetail)}</p>
          </div>
        </div>
        ${backButton}
      </section>
    `;
  }

  if (display.state === "deposit") {
    const feeBreakdown = renderElementSwapFeeBreakdownHtml(display.feeBreakdown);
    // No live region here: this markup is rebuilt on every change, and the
    // element's one persistent announcer reads state changes and a few
    // countdown marks instead of every second.
    const waitingStatus = `
      <div part="status" class="${orClasses.paymentStatus}">
        <span part="spinner" class="${orClasses.spinner}" aria-hidden="true"></span>
        <div class="${orClasses.paymentStatusBody}">
          <div class="${orClasses.swapWaitingTitle}">
            <strong class="${orClasses.paymentStatusTitle}">${escapeHtml(display.providerStateLabel)}</strong>
            <strong part="swap-countdown" class="${orClasses.swapCountdown}" role="timer">${escapeHtml(display.countdownLabel)}</strong>
          </div>
          <p class="${orClasses.paymentStatusDetail}">${escapeHtml(display.providerStateDetail)}</p>
        </div>
      </div>
    `;
    return `
      <section part="swap-panel" class="${orClasses.swapPanel}">
        <p part="swap-instruction" class="${orClasses.swapInstruction}" ${step("deposit")}>Pay <strong>${escapeHtml(display.depositAmount)} ${escapeHtml(display.assetLabel)}</strong> to this address</p>
        ${renderElementSwapNetworkWarningHtml(display)}
        <div part="swap-deposit-layout" class="${orClasses.swapDepositLayout}">
          <div part="swap-qr" class="${orClasses.swapQrFrame}" ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapQr}="${escapeHtml(display.qrPayload)}"></div>
          <div part="swap-deposit-side" class="${orClasses.swapDepositSide}">
            <dl part="swap-details" class="${orClasses.swapDetails}">
              ${display.copyRows
                .map((row) =>
                  renderElementSwapCopyDetailHtml(row.label, row.copyValue ?? row.value, {
                    selectable: row.selectable,
                    displayValue: row.value,
                  }),
                )
                .join("")}
            </dl>
            ${waitingStatus}
            ${feeBreakdown}
          </div>
        </div>
        ${backButton}
      </section>
    `;
  }

  if (display.state === "settled") {
    return `
      <section part="swap-panel" class="${orClasses.swapPanel}">
        ${heading}
        <dl part="swap-details" class="${orClasses.swapDetails}">
          ${display.depositTxId === undefined ? "" : renderElementSwapCopyDetailHtml("Deposit transaction", display.depositTxId, { kind: "tx", payInAsset: display.payInAsset })}
          ${display.payoutTxId === undefined ? "" : renderElementSwapCopyDetailHtml("Lightning payout", display.payoutTxId)}
          ${display.providerOrderId === undefined ? "" : renderElementSwapCopyDetailHtml("Provider order", display.providerOrderId)}
        </dl>
        ${renderElementTransactionDetailsHtml(invoice, view)}
      </section>
    `;
  }

  if (display.state === "progress") {
    return `
      <section part="swap-panel" class="${orClasses.swapPanel}">
        <div part="status" class="${orClasses.paymentStatus}">
          <span part="spinner" class="${orClasses.spinner}" aria-hidden="true"></span>
          <div class="${orClasses.paymentStatusBody}">
            <strong class="${orClasses.paymentStatusTitle}" ${step("progress")}>${escapeHtml(display.providerStateLabel)}</strong>
            <p class="${orClasses.paymentStatusDetail}">${escapeHtml(display.providerStateDetail)}</p>
          </div>
        </div>
        ${supportDetails}
      </section>
    `;
  }

  // An expired address is dead: the screen says so in its heading and offers
  // one thing, a new address for the same coin. Never the old one again.
  if (display.state === "expired") {
    return `
      <section part="swap-panel" class="${orClasses.swapPanel}">
        <div part="swap-heading" class="${orClasses.swapHeading}">
          <strong class="${orClasses.swapHeadingTitle}">${escapeHtml(display.providerStateLabel)}</strong>
          <span class="${orClasses.swapHeadingDetail}">${escapeHtml(display.providerStateDetail)}</span>
        </div>
        <button
          part="swap-new-address"
          class="${orClasses.swapNewAddress}"
          type="button"
          ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapStart}="${escapeHtml(display.payInAsset)}"
          ${step("expired")}
        >${escapeHtml(checkoutLabels.newPaymentAddress)}</button>
        ${supportDetails}
        ${backButton}
      </section>
    `;
  }

  if (display.state === "refund_required") {
    const refundFacts = renderElementSwapAmountFactsHtml(display);
    // The form says what it is and why it is here before it asks for anything —
    // React's twin does the same; see react/src/swap.ts.
    const refundFormIntro = `
      <p class="${orClasses.swapSectionTitle}">${escapeHtml(checkoutLabels.refundSectionTitle)}</p>
      ${
        display.refundReason === undefined
          ? ""
          : `<p class="${orClasses.swapRefundReason}">${escapeHtml(
              checkoutLabels.refundReasonLabel.replace(
                "{reason}",
                display.refundReason.replace(/_/g, " "),
              ),
            )}</p>`
      }
      <p class="${orClasses.swapRefundInstruction}">${escapeHtml(
        checkoutLabels.refundAddressOwnership.replace("{network}", display.networkLabel),
      )}</p>
    `;
    return `
      <section part="swap-panel" class="${orClasses.swapPanel}">
        ${refundHeading}
        ${renderElementSwapRefundReturnWarningHtml(display)}
        ${refundFacts}
        ${renderElementSwapRefundFormHtml(display, refundFormIntro, view, step)}
        ${supportDetails}
      </section>
    `;
  }

  if (display.state === "refund_pending" || display.state === "refunded") {
    const refundFacts = renderElementSwapAmountFactsHtml(display);
    return `
      <section part="swap-panel" class="${orClasses.swapPanel}">
        ${refundHeading}
        ${renderElementSwapRefundReturnWarningHtml(display)}
        ${refundFacts}
        <dl part="swap-details" class="${orClasses.swapDetails}">
          ${display.refundAddress === undefined ? "" : renderElementSwapCopyDetailHtml("Refund address", display.refundAddress, { kind: "address", payInAsset: display.payInAsset })}
          ${display.refundTxId === undefined ? "" : renderElementSwapCopyDetailHtml("Refund transaction", display.refundTxId, { kind: "tx", payInAsset: display.payInAsset })}
        </dl>
        ${supportDetails}
      </section>
    `;
  }

  // The heading has already said "Needs attention" and why. What this screen
  // owes the payer beyond that is the next step and the facts that identify
  // the deposit to whoever picks it up — so the details are OPEN here. A caret
  // is right for a screen where the payment is going fine; it is not where the
  // whole remaining job is quoting an id to a human.
  return `
    <section part="swap-panel" class="${orClasses.swapPanel}">
      ${heading}
      <p part="swap-warning" class="${orClasses.swapWarning}">${escapeHtml(checkoutLabels.supportReviewFacts)}</p>
      ${renderElementSwapAmountFactsHtml(display)}
      ${renderElementSwapSupportDetailsHtml(display, { open: true })}
      ${backButton}
    </section>
  `;
}

/**
 * How the payer gets back here, with the affordance the sentence names.
 *
 * `refundReturnLabel` is already the right sentence for this host's routing —
 * "Bookmark this page, or copy its URL" when the checkout is resumable, "do not
 * close this tab" when it is not. When there IS a URL, a copy button for it
 * sits underneath: a payer leaving for an address in another wallet should not
 * have to know how to copy an address bar on a phone.
 */
/**
 * The refund form, both steps in one: the payer types an address, reviews it,
 * then confirms. On the confirm step the field stays editable and holds the
 * reviewed address, so a typo can still be fixed; an edited address goes back
 * through review rather than straight to the provider. While a request is in
 * flight the button is locked, and a failed one leaves its reason under the
 * field. React's twin is SwapRefundForm in react/src/swap.ts.
 */
function renderElementSwapRefundFormHtml(
  display: SwapDisplayModel,
  intro: string,
  view: ElementsWizardView,
  step: (name: string) => string,
): string {
  const staged = display.refundAddress;
  const submitting = view.refundSubmitting === true;
  const error = view.refundError;
  const label = checkoutLabels.refundAddressPlaceholder.replace("{network}", display.networkLabel);
  return `
    <form
      part="swap-refund"
      class="${orClasses.swapRefund}"
      novalidate
      ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundForm}="${escapeHtml(display.attemptId)}"
      ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundPayInAsset}="${escapeHtml(display.payInAsset)}"
      ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundNetworkLabel}="${escapeHtml(display.networkLabel)}"
      ${staged === undefined ? "" : `${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundConfirm}="true"`}
      ${display.refundAllowed ? `${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundAllowed}="true"` : ""}
      ${submitting ? 'aria-busy="true"' : ""}
    >
      ${intro}
      ${
        staged === undefined
          ? `<p part="swap-refund-hint" class="${orClasses.swapRefundHint}">Make sure you control this ${escapeHtml(display.networkLabel)} address. Refunds sent to the wrong address usually cannot be recovered.</p>`
          : `<p class="${orClasses.swapRefundInstruction}">${escapeHtml(checkoutLabels.confirmRefundTo.replace("{address}", staged))}</p>`
      }
      <label class="${orClasses.swapRefundField}">
        <span class="${orClasses.srOnly}">${escapeHtml(label)}</span>
        <input
          class="${error === undefined ? orClasses.swapRefundInput : orClasses.swapRefundInputInvalid}"
          ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundAddress}
          name="refund_address"
          placeholder="${escapeHtml(label)}"
          type="text"
          ${staged === undefined ? "" : `value="${escapeHtml(staged)}"`}
          autocapitalize="none"
          autocomplete="off"
          autocorrect="off"
          spellcheck="false"
          required
          ${error === undefined ? "" : 'aria-invalid="true"'}
        >
      </label>
      <p
        part="swap-refund-error"
        class="${orClasses.swapRefundError}"
        ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundError}
        ${error === undefined ? "hidden" : ""}
        role="alert"
      >${error === undefined ? "" : escapeHtml(error)}</p>
      <button
        class="${orClasses.btn}"
        type="submit"
        ${
          // aria-disabled, not disabled: a disabled button drops the focus it
          // holds, and the payer's place with it. The submit handler refuses a
          // second request either way.
          submitting ? 'aria-disabled="true"' : ""
        }
        ${staged === undefined ? "" : step("refund-confirm")}
      >${escapeHtml(
        submitting
          ? checkoutLabels.submitting
          : staged === undefined
            ? checkoutLabels.reviewRefundAddress
            : checkoutLabels.confirmRefund,
      )}</button>
    </form>
  `;
}

function renderElementSwapRefundReturnWarningHtml(display: SwapDisplayModel): string {
  const url = display.resumable ? currentCheckoutUrl() : undefined;
  return `
    <div part="swap-refund-return" class="${orClasses.swapRefundReturn}">
      ${renderElementAlertIconHtml("bookmark")}
      <div class="${orClasses.swapNetworkWarningContent}">
        <p class="${orClasses.swapRefundReturnTitle}">${escapeHtml(checkoutLabels.refundReturnTitle)}</p>
        <p class="${orClasses.swapRefundReturnBody}">${escapeHtml(display.refundReturnLabel)}</p>
        ${
          url === undefined
            ? ""
            : `<dl part="swap-details" class="${orClasses.swapDetails}">${renderElementSwapCopyDetailHtml(
                checkoutLabels.refundReturnUrlLabel,
                url,
                { selectable: true },
              )}</dl>`
        }
      </div>
    </div>
  `;
}

/**
 * What the provider says about the money: sent, expected, and coming back.
 *
 * A fact table, not copy rows — see renderSwapAmountFacts in react/src/swap.ts
 * for the reasoning, and keep the two in step.
 */
function renderElementSwapAmountFactsHtml(display: SwapDisplayModel): string {
  const facts: readonly (readonly [string, string])[] = [
    ...(display.depositReceivedAmount === undefined
      ? []
      : ([
          ["Amount received", `${display.depositReceivedAmount} ${display.assetLabel}`],
          ["Amount required", `${display.depositAmount} ${display.assetLabel}`],
        ] as const)),
    ...(display.refundAmount === undefined
      ? []
      : ([["Estimated refund", `${display.refundAmount} ${display.assetLabel}`]] as const)),
  ];
  if (facts.length === 0) return "";
  const rows = facts
    .map(
      ([label, value]) => `
        <div class="${orClasses.swapFactsRow}">
          <dt class="${orClasses.swapFactsLabel}">${escapeHtml(label)}</dt>
          <dd class="${orClasses.swapFactsValue}">${escapeHtml(value)}</dd>
        </div>`,
    )
    .join("");
  return `<dl part="swap-facts" class="${orClasses.swapFacts}">${rows}</dl>`;
}

/**
 * The icon beside a callout: the triangle that means "something went wrong with
 * your money", the bookmark that means "keep this". Stroked, so both inherit
 * the alert's own colour. React's twin is renderAlertIcon.
 */
function renderElementAlertIconHtml(kind: "warning" | "bookmark"): string {
  const path =
    kind === "warning"
      ? "M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
      : "M17 3H7a2 2 0 00-2 2v16l7-3.5L19 21V5a2 2 0 00-2-2z";
  return `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="${orClasses.swapNetworkWarningIcon}" aria-hidden="true">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="${path}" />
    </svg>`;
}

function renderElementSwapNetworkWarningHtml(
  display: Pick<
    NonNullable<ReturnType<typeof createSwapDisplayModel>>,
    "depositRisk" | "networkWarningTitle" | "networkWarningEmphasis" | "networkWarning"
  >,
): string {
  // A rail whose address pins both the chain and the asset cannot be mis-sent
  // the two ways this banner warns about, so it gets the same block without the
  // alarm: no red, no triangle, and no `role="alert"` interrupting a screen
  // reader for copy that is not urgent.
  const alarm = display.depositRisk !== "pinned";
  const emphasisStart = display.networkWarning.indexOf(display.networkWarningEmphasis);
  const before =
    emphasisStart === -1
      ? escapeHtml(display.networkWarning)
      : escapeHtml(display.networkWarning.slice(0, emphasisStart));
  const after =
    emphasisStart === -1
      ? ""
      : escapeHtml(
          display.networkWarning.slice(emphasisStart + display.networkWarningEmphasis.length),
        );
  const emphasis =
    emphasisStart === -1
      ? ""
      : `<strong class="${orClasses.swapNetworkWarningEmphasis}">${escapeHtml(display.networkWarningEmphasis)}</strong>`;
  const icon = alarm
    ? `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" class="${orClasses.swapNetworkWarningIcon}" aria-hidden="true">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
      </svg>`
    : "";
  return `
    <div part="swap-network-warning"${alarm ? ' role="alert"' : ""} data-or-deposit-risk="${escapeHtml(display.depositRisk)}" class="${alarm ? orClasses.swapNetworkWarning : orClasses.swapNetworkNotice}">
      ${icon}
      <div class="${orClasses.swapNetworkWarningContent}">
        <p class="${orClasses.swapNetworkWarningTitle}">${escapeHtml(display.networkWarningTitle)}</p>
        <p class="${orClasses.swapNetworkWarningBody}">${before}${emphasis}${after}</p>
      </div>
    </div>
  `;
}

function renderElementTransactionDetailsHtml(
  invoice: CheckoutInvoiceSnapshot,
  view: ElementsWizardView,
): string {
  const bolt11 = typeof invoice.invoice === "string" ? invoice.invoice : view.lightningInvoice;
  return renderTransactionDetailsHtml({
    ...(view.reference === undefined ? {} : { reference: view.reference }),
    ...(view.checkoutId === undefined ? {} : { checkout_id: view.checkoutId }),
    invoice_id: invoice.invoice_id,
    ...(bolt11 === undefined ? {} : { invoice: bolt11 }),
    rail: invoice.rail,
    ...(invoice.payment_hash === undefined
      ? view.paymentHash === undefined
        ? {}
        : { payment_hash: view.paymentHash }
      : { payment_hash: invoice.payment_hash }),
    ...(invoice.amount_msats === undefined
      ? view.amountMsats === undefined
        ? {}
        : { amount_msats: view.amountMsats }
      : { amount_msats: invoice.amount_msats }),
    ...(invoice.fiat_quote === undefined
      ? view.fiat?.currency === undefined || view.fiat.value === undefined
        ? {}
        : { fiat_quote: { fiat: { currency: view.fiat.currency, value: view.fiat.value } } }
      : { fiat_quote: invoice.fiat_quote }),
    ...(invoice.transaction_state === undefined
      ? {}
      : { transaction_state: invoice.transaction_state }),
    ...(invoice.workflow_state === undefined ? {} : { workflow_state: invoice.workflow_state }),
    ...(invoice.expires_at === undefined ? {} : { expires_at: invoice.expires_at }),
    ...(invoice.settled_at === undefined ? {} : { settled_at: invoice.settled_at }),
    ...(invoice.swap === undefined ? {} : { swap: invoice.swap }),
  });
}

function renderElementSwapFeeBreakdownHtml(
  breakdown: NonNullable<ReturnType<typeof createSwapDisplayModel>>["feeBreakdown"],
): string {
  if (breakdown === undefined) return "";
  const feeValue =
    breakdown.feePercent === undefined
      ? breakdown.fee
      : `${breakdown.fee} (${breakdown.feePercent})`;
  return `
    <div part="swap-breakdown" class="${orClasses.swapBreakdown}">
      <p part="swap-breakdown-title" class="${orClasses.swapBreakdownTitle}">${escapeHtml(checkoutLabels.paymentBreakdown)}</p>
      <dl part="swap-details" class="${orClasses.swapBreakdownRows}">
        <dt>${escapeHtml(checkoutLabels.youSend)}</dt>
        <dd>${escapeHtml(breakdown.youSend)}</dd>
        <dt>${escapeHtml(checkoutLabels.swapAndNetworkFees)}</dt>
        <dd>${escapeHtml(feeValue)}</dd>
      </dl>
    </div>
  `;
}

function renderElementSwapSupportDetailsHtml(
  display: NonNullable<ReturnType<typeof createSwapDisplayModel>>,
  options: { readonly open?: boolean } = {},
): string {
  if (
    display.depositTxId === undefined &&
    display.payoutTxId === undefined &&
    display.refundTxId === undefined &&
    display.providerOrderId === undefined
  ) {
    return "";
  }
  return `
    <details part="swap-support" class="${orClasses.swapSupport}"${options.open === true ? " open" : ""}>
      <summary class="${orClasses.swapSupportTitle}">Payment details</summary>
      <div class="${orClasses.swapSupportContent}">
        <dl part="swap-details" class="${orClasses.swapDetails}">
          ${display.depositTxId === undefined ? "" : renderElementSwapCopyDetailHtml("Deposit transaction", display.depositTxId, { kind: "tx", payInAsset: display.payInAsset })}
          ${display.payoutTxId === undefined ? "" : renderElementSwapCopyDetailHtml("Lightning payout", display.payoutTxId)}
          ${display.refundTxId === undefined ? "" : renderElementSwapCopyDetailHtml("Refund transaction", display.refundTxId, { kind: "tx", payInAsset: display.payInAsset })}
          ${display.providerOrderId === undefined ? "" : renderElementSwapCopyDetailHtml("Provider order", display.providerOrderId)}
        </dl>
      </div>
    </details>
  `;
}
