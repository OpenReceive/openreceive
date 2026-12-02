import {
  checkoutLabels,
  createStoredThemeModel,
  createThemeModel,
  escapeHtml,
  OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES,
  OPENRECEIVE_PAYMENT_WIZARD_SELECTORS,
  OPENRECEIVE_STYLE_ROOT_ATTRIBUTE,
  orClasses,
  resolveTransactionDetailRows,
  type ThemePreference,
  type TransactionDetailsSource,
} from "@openreceive/browser/headless";

import {
  renderElementSwapCopyDetailHtml,
  showElementCopyFeedback,
  wireSwapSelectAllInputs,
} from "./dom-helpers.ts";

/**
 * Collapsible transaction-details panel as an HTML string (vanilla / elements hosts).
 * Uses the same row builder as React `<TransactionDetails>`.
 */
export function renderTransactionDetailsHtml(
  source: TransactionDetailsSource,
  options: {
    readonly open?: boolean;
    readonly className?: string;
  } = {},
): string {
  const rows = resolveTransactionDetailRows(source);
  if (rows.length === 0) return "";
  const openAttr = options.open === true ? " open" : "";
  const className = options.className ?? orClasses.transactionDetails;
  return `
    <details part="transaction-details" class="${escapeHtml(className)}"${openAttr}>
      <summary class="${orClasses.transactionDetailsTitle}">${escapeHtml(checkoutLabels.transactionDetails)}</summary>
      <div class="${orClasses.transactionDetailsContent}">
        <dl part="swap-details" class="${orClasses.swapDetails}">
          ${rows
            .map((row) =>
              renderElementSwapCopyDetailHtml(row.label, row.copyValue ?? row.value, {
                displayValue: row.value,
                ...(row.href === undefined ? {} : { href: row.href }),
                ...(row.hrefLabel === undefined ? {} : { hrefLabel: row.hrefLabel }),
              }),
            )
            .join("")}
        </dl>
      </div>
    </details>
  `;
}

/**
 * The same panel as a live element, for a receipt page outside the checkout.
 *
 * It is its own style root, as the checkout's root is: it carries
 * `data-openreceive-root` and a resolved `data-theme`, so `styles.css` (whose
 * every rule is scoped under that attribute) styles it wherever it is
 * mounted, with no wrapper. `theme` picks light or dark; left out, it follows
 * the payer's stored checkout theme, else the system's, as the checkout does.
 */
export function createTransactionDetailsElement(
  source: TransactionDetailsSource,
  options: {
    readonly open?: boolean;
    readonly className?: string;
    readonly onCopyError?: (error: unknown) => void;
    readonly document?: Document;
    readonly theme?: ThemePreference;
  } = {},
): HTMLElement | null {
  const html = renderTransactionDetailsHtml(source, options);
  if (html === "") return null;
  const doc = options.document ?? globalThis.document;
  const host = doc.createElement("div");
  host.innerHTML = html.trim();
  const details = host.firstElementChild;
  if (!(details instanceof HTMLElement)) return null;
  const theme =
    options.theme === undefined ? createStoredThemeModel() : createThemeModel(options.theme);
  details.setAttribute(OPENRECEIVE_STYLE_ROOT_ATTRIBUTE, "");
  details.setAttribute("data-theme", theme.resolvedTheme);
  wireTransactionDetailsCopy(details, options.onCopyError);
  return details;
}

export function wireTransactionDetailsCopy(
  root: ParentNode,
  onCopyError?: (error: unknown) => void,
): void {
  wireSwapSelectAllInputs(root);
  for (const button of root.querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapCopy)) {
    if (!(button instanceof HTMLButtonElement)) continue;
    button.addEventListener("click", () => {
      const value = button.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapCopy);
      if (value === null || value === "") return;
      void globalThis.navigator?.clipboard
        ?.writeText(value)
        .then(() => showElementCopyFeedback(button))
        .catch((error) => onCopyError?.(error));
    });
  }
}
