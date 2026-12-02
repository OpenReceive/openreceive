// The payment wizard's own markup: the method grid, the network selector, the
// route/asset pickers, and the breadcrumb trail. The deposit panel and the
// provider tutorial modal are rendered by the two sibling modules.

import type { CheckoutPaymentMethod, SwapLimitContext } from "@openreceive/browser/headless";
import {
  assetButtonClasses,
  buildMethodGridEntries,
  checkoutLabels,
  createMethodGridDisplay,
  createPaymentWizardModel,
  createSwapDisplayModel,
  createSwapUnavailableModel,
  createWizardRouteAssetDisplays,
  createWizardRouteDisplays,
  currentCheckoutUrl,
  escapeHtml,
  formatMethodNetworkDetail,
  formatNetworkSummary,
  getNetworkIconId,
  getPaymentMethodIconId,
  getSwapOptionIconId,
  getWizardEmptyMessage,
  type MethodGridContinueDisplay,
  type MethodGridGroupDisplay,
  methodEstimateClasses,
  networkButtonClasses,
  networkCheckClasses,
  networkMobileRevealClasses,
  networkSummaryIconClasses,
  OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES,
  OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES,
  orClasses,
  type PaymentMethod,
  type PaymentWizardSelection,
  paymentMethods,
  swapAssetMatchesRoute,
  type WizardRouteAssetDisplay,
} from "@openreceive/browser/headless";
import { renderElementSwapCopyDetailHtml } from "./dom-helpers.ts";
import { renderPaymentIconHtml } from "./payment-icon.ts";
import {
  renderProviderOpenActionHtml,
  renderTutorialModalHtml,
} from "./render-provider-tutorial.ts";
import {
  elementsSwapLimitContext,
  elementsSwapLimitMessage,
  renderElementSwapActionsHtml,
  renderElementSwapPanelHtml,
} from "./render-swap-panel.ts";
import type { ElementsSwapOption, ElementsWizardView } from "./views.ts";

function wizardStartingAsset(view: ElementsWizardView): string | undefined {
  const asset = view.startingSwapAsset;
  return asset !== undefined && asset !== null && asset.length > 0 ? asset : undefined;
}

/**
 * The out-of-range pane. Same model, same copy, same accepted range as React's
 * `renderSwapUnavailable` — the shared `createSwapUnavailableModel` owns all
 * three, so the two renderers can only differ in markup.
 */
function renderElementSwapUnavailableHtml(
  quote: CheckoutPaymentMethod,
  checkout: SwapLimitContext | undefined,
): string {
  const model = createSwapUnavailableModel(quote, checkout);
  return `<section part="swap-panel" class="${orClasses.swapPanel}">
      <div part="swap-heading" class="${orClasses.swapHeading}">
        <strong class="${orClasses.swapHeadingTitle}">${escapeHtml(model.title)}</strong>
      </div>
      <p part="swap-warning" class="${orClasses.swapWarning}">${escapeHtml(model.detail)}</p>
      ${model.range === undefined ? "" : `<p class="${orClasses.swapWarning}">${escapeHtml(model.range)}</p>`}
      <p class="${orClasses.swapProgress}">${escapeHtml(model.hint)}</p>
    </section>`;
}

export function renderPaymentWizardHtml(view: ElementsWizardView = {}): string {
  // The way back into this payment, on every screen this wizard renders — see
  // renderElementKeepOrderNoteHtml.
  const keepOrderNote = renderElementKeepOrderNoteHtml(view);
  const selection: PaymentWizardSelection = {
    selectedMethod: view.selectedMethod ?? null,
    selectedBitcoinRoute: view.selectedBitcoinRoute ?? null,
  };
  const model = createPaymentWizardModel(selection);
  const { wizard } = model;
  const routeAssetDisplays = createWizardRouteAssetDisplays(model.routeAssets, {
    selectedRoute: model.selectedRoute,
  });
  const routeDisplays = createWizardRouteDisplays(wizard.routes);
  const showRoutePicker =
    routeAssetDisplays.length > 0 && (model.selectedRoute === null || routeDisplays.length === 0);
  const breadcrumbs =
    selection.selectedMethod === null
      ? ""
      : renderWizardBreadcrumbsHtml({
          method: selection.selectedMethod,
          selectedRoute: model.selectedRoute,
          routeAssets: routeAssetDisplays,
        });
  const swapAssetOptions = (view.swapOptions ?? []).filter((option) => option.provider.length > 0);
  const selectedSwapAsset = view.selectedSwapAsset ?? null;
  const selectedSwapOption =
    selectedSwapAsset === null
      ? undefined
      : swapAssetOptions.find((option) => option.pay_in_asset === selectedSwapAsset);
  if (selectedSwapAsset !== null) {
    const label =
      selectedSwapOption === undefined
        ? "this coin"
        : `${selectedSwapOption.label} · ${selectedSwapOption.network_label}`;
    const shownSwap =
      view.swapInvoice !== undefined && view.swapInvoice.swap?.pay_in_asset === selectedSwapAsset
        ? view.swapInvoice
        : undefined;
    // While a new address is being made for an expired one (or that start
    // failed), the dead panel gives way to "Preparing" or the error.
    const activeSwap =
      shownSwap?.swap?.provider_state === "expired" &&
      (view.startingSwapAsset === selectedSwapAsset || view.swapStartError !== undefined)
        ? undefined
        : shownSwap;
    // React's twin, with the same reasoning: while the attempt owes a refund
    // the "switch payment method" breadcrumb is a click that puts a method grid
    // over the only screen that can claim the money back, so it stands down
    // until the refund is requested. Built from the SAME display model the
    // panel renders from — see react/src/wizard.ts.
    const activeSwapState =
      activeSwap === undefined
        ? undefined
        : createSwapDisplayModel(activeSwap, {
            ...(view.resumable === undefined ? {} : { resumable: view.resumable }),
          })?.state;
    const refundOwed = activeSwapState === "refund_required";
    // All three refund states carry the louder "Save this before you go"
    // callout, so the quiet note below stands down rather than putting the same
    // copy row on the same screen twice.
    const refundStage = activeSwapState?.startsWith("refund") ?? false;
    return `
      <section part="wizard" class="${orClasses.wizard}" ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.root}>
        <div class="${orClasses.wizardBody}">
        ${
          refundOwed
            ? ""
            : `<div part="wizard-breadcrumbs" class="${orClasses.breadcrumbs}">
          <button
            part="wizard-breadcrumb"
            class="${orClasses.btnGhost}"
            ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.breadcrumb}="swap-asset"
            type="button"
          >${escapeHtml(checkoutLabels.switchPaymentMethod)}</button>
          <span aria-hidden="true">/</span>
          <span part="wizard-breadcrumb-current" class="${orClasses.breadcrumbCurrent}">${escapeHtml(label)}</span>
        </div>`
        }
        <div part="wizard-results" class="${orClasses.wizardResults}">
          ${
            activeSwap !== undefined
              ? renderElementSwapPanelHtml(activeSwap, view)
              : view.swapStartError !== undefined
                ? `<section part="swap-panel" class="${orClasses.swapPanel}">
                    <div part="swap-error" role="alert" class="${orClasses.paymentStatus}">
                      <div class="${orClasses.paymentStatusBody}">
                        <strong class="${orClasses.paymentStatusTitle}">${escapeHtml(checkoutLabels.swapStartFailedTitle)}</strong>
                        <p class="${orClasses.paymentStatusDetail}">${escapeHtml(view.swapStartError)}</p>
                        <button
                          part="swap-retry"
                          class="${orClasses.btn}"
                          type="button"
                          ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapStart}="${escapeHtml(selectedSwapAsset)}"
                          ${OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.step}="swap-error:${escapeHtml(selectedSwapAsset)}"
                        >${escapeHtml(checkoutLabels.tryAgain)}</button>
                      </div>
                    </div>
                  </section>`
                : view.unavailableSwapQuote !== undefined
                  ? renderElementSwapUnavailableHtml(
                      view.unavailableSwapQuote,
                      view.swapLimitContext,
                    )
                  : `<section part="swap-panel" class="${orClasses.swapPanel}">
                    <div part="status" class="${orClasses.paymentStatus}">
                      <span part="spinner" class="${orClasses.spinner}" aria-hidden="true"></span>
                      <div class="${orClasses.paymentStatusBody}">
                        <strong class="${orClasses.paymentStatusTitle}" ${OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.step}="swap-preparing:${escapeHtml(selectedSwapAsset)}" tabindex="-1">${escapeHtml(checkoutLabels.preparingPaymentAddress)}</strong>
                        <p class="${orClasses.paymentStatusDetail}">${escapeHtml(
                          checkoutLabels.preparingPaymentAddressDetail.replace(
                            "{asset}",
                            selectedSwapOption?.label ?? "coin",
                          ),
                        )}</p>
                      </div>
                    </div>
                  </section>`
          }
        </div>
        ${refundStage ? "" : keepOrderNote}
        </div>
      </section>
    `;
  }
  const methodPicker =
    selection.selectedMethod === null
      ? renderElementCompactPaymentSelectorHtml(swapAssetOptions, view)
      : "";

  return `
    <section part="wizard" class="${orClasses.wizard}" ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.root}>
      ${
        view.wizardError === undefined
          ? ""
          : // The Lightning mint failed. Try again picks Bitcoin again, through
            // the method button's own handler, so the payer does not have to
            // walk back to the method list first.
            `<div part="wizard-error" role="alert" class="${orClasses.paymentStatus}">
              <div class="${orClasses.paymentStatusBody}">
                <p class="${orClasses.paymentStatusDetail}">${escapeHtml(view.wizardError)}</p>
                <button
                  part="wizard-retry"
                  class="${orClasses.btn}"
                  type="button"
                  ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.method}="bitcoin"
                >${escapeHtml(checkoutLabels.tryAgain)}</button>
              </div>
            </div>`
      }
      ${methodPicker}
      ${
        selection.selectedMethod === null && keepOrderNote.length > 0
          ? `<div class="${orClasses.wizardBody}">${keepOrderNote}</div>`
          : ""
      }
      ${
        selection.selectedMethod === null
          ? ""
          : `
      <div class="${orClasses.wizardBody}">
      ${breadcrumbs}
      ${
        showRoutePicker
          ? `
        <div part="route-picker" class="${orClasses.routePicker}">
          ${routeAssetDisplays
            .map(
              (asset) => `
              <button
                part="route${asset.selected ? " selected" : ""}"
                class="${asset.selected ? orClasses.routeButtonSelected : orClasses.routeButton}"
                ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.route}="${escapeHtml(asset.id)}"
                type="button"
              >
                ${renderPaymentIconHtml(asset.iconId, {
                  className: orClasses.methodIcon,
                  label: asset.label,
                })}
                <strong class="${orClasses.methodTitle}">${escapeHtml(asset.label)}</strong>
                <small class="${orClasses.methodDetail}">${escapeHtml(asset.subtitle)}</small>
              </button>
            `,
            )
            .join("")}
        </div>
      `
          : ""
      }
      ${`
        <div part="wizard-results" class="${orClasses.wizardResults}">
          ${
            routeDisplays.length === 0
              ? `
            <p part="wizard-empty" class="${orClasses.wizardEmpty}">${escapeHtml(
              getWizardEmptyMessage(),
            )}</p>
	          `
              : routeDisplays
                  .map((route) => {
                    const activeSwap =
                      view.swapInvoice !== undefined &&
                      swapAssetMatchesRoute(route.key, view.swapInvoice.swap?.pay_in_asset)
                        ? view.swapInvoice
                        : undefined;
                    return `
	            <section part="wizard-route" class="${orClasses.wizardRoute}">
                <h3 class="${orClasses.wizardRouteHeading}">
                  ${escapeHtml(route.title)}
                </h3>
              ${
                activeSwap === undefined
                  ? renderElementSwapActionsHtml(route.key, view.swapOptions ?? [], view)
                  : renderElementSwapPanelHtml(activeSwap, view)
              }
              ${
                activeSwap === undefined
                  ? `<div part="provider-grid" class="${orClasses.providerGrid}">
                ${route.providers
                  .map(
                    (provider) => `
                  <article part="provider" class="${orClasses.providerCard}">
                    <div part="provider-heading" class="${orClasses.providerHeading}">
                      <img class="${orClasses.providerIcon}" alt="" src="${escapeHtml(provider.icon)}">
                      <h4 class="${orClasses.providerName}">${escapeHtml(provider.name)}</h4>
	                    </div>
                    <p part="provider-kind" class="${orClasses.providerKind}">${escapeHtml(provider.kind)}</p>
	                    <div part="provider-actions" class="${orClasses.providerActions}">
                      ${renderProviderOpenActionHtml(provider)}
                    </div>
                  </article>
                `,
                  )
                  .join("")}
              </div>`
                  : ""
              }
            </section>
          `;
                  })
                  .join("")
          }
        </div>
      `}
      ${keepOrderNote}
      </div>
      `
      }
      ${renderTutorialModalHtml(
        routeDisplays,
        view.activeTutorialProviderId ?? null,
        view.activeTutorialCopied ?? false,
        view.lightningInvoice,
        view.decodeLinkUrl,
        view.activeTutorialCopyRefused ?? false,
      )}
    </section>
  `;
}

/**
 * The way back into this payment, on every payment screen and not only the
 * refund one.
 *
 * The refund screen's louder twin is the same fact after something has gone
 * wrong — by then the payer may already have closed the tab. Resumable
 * checkouts only, for the reason `refundReturnLabel` exists: a checkout with no
 * URL of its own has no way back to promise.
 *
 * Mirrors renderKeepOrderNote in react/src/swap.ts; keep the two in step.
 */
function renderElementKeepOrderNoteHtml(view: ElementsWizardView): string {
  if (view.resumable !== true) return "";
  const reference = view.reference ?? "";
  const url = currentCheckoutUrl();
  if (reference.length === 0 && url === undefined) return "";
  return `
    <div part="keep-order" class="${orClasses.keepOrder}">
      <p class="${orClasses.swapSectionTitle}">${escapeHtml(checkoutLabels.keepOrderTitle)}</p>
      <p class="${orClasses.keepOrderBody}">${escapeHtml(checkoutLabels.keepOrderBody)}</p>
      <dl part="swap-details" class="${orClasses.swapDetails}">
        ${
          reference.length === 0
            ? ""
            : renderElementSwapCopyDetailHtml(checkoutLabels.keepOrderIdLabel, reference, {
                selectable: true,
              })
        }
        ${
          url === undefined
            ? ""
            : renderElementSwapCopyDetailHtml(checkoutLabels.keepOrderUrlLabel, url, {
                selectable: true,
              })
        }
      </dl>
    </div>
  `;
}

function renderElementCompactPaymentSelectorHtml(
  swapAssetOptions: readonly ElementsSwapOption[],
  view: ElementsWizardView,
): string {
  // One model, both renderers: which tile is open, which network each coin is
  // set to, which asset is starting, what the quotes have answered, and every
  // derivation that used to be re-done by hand on each side of the pair.
  const limitContext = elementsSwapLimitContext(view);
  const display = createMethodGridDisplay({
    entries: buildMethodGridEntries(paymentMethods, swapAssetOptions),
    selectedPickerKey: view.selectedPickerKey ?? null,
    selectedAssetByGroup: view.selectedSwapAssetByGroup ?? {},
    startingAsset: wizardStartingAsset(view) ?? null,
    swapQuotes: view.swapQuotes ?? {},
    quotingAsset: view.quotingSwapAsset ?? null,
    ...(limitContext === undefined ? {} : { checkout: limitContext }),
  });
  const currenciesLoading = view.currenciesLoading === true && swapAssetOptions.length === 0;
  const { gridBusy, selectedGroup, continueTarget, offersChoice } = display;

  // The review step's two parts, in reading order: what this checkout costs in
  // the coin on review, then Continue — the only control in the picker that
  // starts a swap. A tile and a network button only select.
  const confirmHtml = `${renderElementMethodEstimateHtml(continueTarget)}${renderElementMethodConfirmHtml(
    {
      className: orClasses.methodConfirmDesktop,
      disabled: continueTarget === undefined || continueTarget.disabled,
      starting: continueTarget?.starting === true,
      swapStartAsset:
        continueTarget === undefined || continueTarget.disabled
          ? undefined
          : continueTarget.payInAsset,
      label: escapeHtml(continueTarget?.label ?? checkoutLabels.continue),
    },
  )}`;
  // `needsNetworkStep` is the rule as data: only a coin on more than one
  // network is asked which one. A one-network coin goes straight to its amount.
  const reviewHtml = (group: MethodGridGroupDisplay<ElementsSwapOption>, mobile: boolean) =>
    group.needsNetworkStep
      ? renderElementNetworkSelectorHtml(group, view, confirmHtml, mobile)
      : renderElementSwapReviewHtml(group, confirmHtml, mobile);

  const tiles = display.entries
    .map((entry) => {
      if (entry.kind === "method") {
        const method = entry.method;
        return `
          <button
            part="method"
            type="button"
            class="${assetButtonClasses({ accent: entry.accent, selected: false, disabled: entry.disabled })}"
            ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.method}="${escapeHtml(method.id)}"
            ${entry.disabled ? 'disabled aria-disabled="true"' : ""}
          >
            <span aria-hidden="true" class="${orClasses.methodIconWrap}">
              ${renderPaymentIconHtml(getPaymentMethodIconId(method.id), {
                className: orClasses.methodIcon,
                label: method.title,
              })}
            </span>
            <span class="${orClasses.methodTitleWrap}">
              <span class="${orClasses.methodTitle}">${escapeHtml(method.title)}</span>
              <span class="${orClasses.methodTileDetail}">${escapeHtml(method.detail)}</span>
            </span>
          </button>`;
      }
      return renderElementSwapMethodGroupHtml(
        entry.group,
        gridBusy,
        entry.group.selected ? reviewHtml(entry.group, true) : "",
      );
    })
    .join("");
  const loadingTile = currenciesLoading
    ? `<div part="currencies-loading" role="status" aria-live="polite" class="${orClasses.methodCurrenciesLoading}">
        <span part="spinner" class="${orClasses.spinner}" aria-hidden="true"></span>
        <span class="${orClasses.methodTitle}">${escapeHtml(checkoutLabels.loadingCurrencies)}</span>
      </div>`
    : "";

  const desktopReveal =
    selectedGroup === undefined
      ? ""
      : `<div class="${orClasses.methodNetworkRevealDesktop}">${reviewHtml(selectedGroup, false)}</div>`;

  return `
      <header class="${orClasses.wizardHeader}">
        <h2 id="payment-method-heading" class="${orClasses.wizardHeaderTitle}">${escapeHtml(checkoutLabels.wizardTitle)}</h2>
        ${offersChoice || currenciesLoading ? `<p class="${orClasses.wizardHeaderSubtitle}">${escapeHtml(checkoutLabels.wizardSubtitle)}</p>` : ""}
      </header>
      <div class="${orClasses.methodBody}" aria-labelledby="payment-method-heading">
        <div part="method-grid" role="group" aria-label="${escapeHtml(checkoutLabels.paymentMethod)}" class="${orClasses.methodGrid}">
          ${tiles}${loadingTile}
        </div>
        ${desktopReveal}
      </div>
    `;
}

function renderElementNetworkSelectorHtml(
  group: MethodGridGroupDisplay<ElementsSwapOption>,
  view: ElementsWizardView,
  confirmHtml: string,
  mobile: boolean,
): string {
  const { accent, groupKey, panelId, headingId, selectedOption } = group;
  const networkButtons = group.options
    .map((option) => {
      const optionDisabled = option.available === false;
      const optionSelected = option.pay_in_asset === selectedOption?.pay_in_asset;
      const optionLimit = elementsSwapLimitMessage(option, view);
      return `
        <div class="${orClasses.methodTile}">
          <button
            type="button"
            aria-pressed="${optionSelected ? "true" : "false"}"
            class="${networkButtonClasses({
              accent,
              selected: optionSelected,
              disabled: optionDisabled,
            })}"
            ${optionDisabled ? 'disabled aria-disabled="true"' : ""}
            ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapNetwork}="${escapeHtml(groupKey)}"
            ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapNetworkValue}="${escapeHtml(option.pay_in_asset)}"
          >
            <span aria-hidden="true" class="grid size-6 shrink-0 place-items-center">
              ${renderPaymentIconHtml(getNetworkIconId(option.network_label), {
                className: orClasses.methodNetworkIcon,
                label: option.network_label,
              })}
            </span>
            <span class="${orClasses.methodNetworkLabel}">${escapeHtml(option.network_label)}</span>
            ${
              optionSelected
                ? `<span aria-hidden="true" class="${networkCheckClasses(accent)}">✓</span>`
                : ""
            }
          </button>
          ${
            optionDisabled && optionLimit !== undefined
              ? `<span class="${orClasses.methodLimitHint}">${escapeHtml(optionLimit)}</span>`
              : ""
          }
        </div>`;
    })
    .join("");

  const summary =
    selectedOption === undefined
      ? ""
      : `<p aria-live="polite" class="${orClasses.methodNetworkSummary}">
          <span aria-hidden="true" class="${networkSummaryIconClasses(accent)}">✓</span>
          ${escapeHtml(formatNetworkSummary(group.label, selectedOption.network_label))}
        </p>`;

  return `
    <div
      id="${panelId}"
      role="group"
      aria-labelledby="${headingId}"
      class="${mobile ? networkMobileRevealClasses(accent) : orClasses.methodNetworkReveal}"
    >
      <div class="${orClasses.methodNetworkLayout}">
        <div>
          <h3 id="${headingId}" class="${orClasses.methodNetworkHeading}">${escapeHtml(
            group.heading,
          )}</h3>
          <p class="${orClasses.methodNetworkHint}">${escapeHtml(
            checkoutLabels.selectNetworkToContinue,
          )}</p>
        </div>
        <div role="group" aria-labelledby="${headingId}" class="${orClasses.methodNetworkGrid}">
          ${networkButtons}
        </div>
        <div class="${orClasses.methodConfirmStack}">${confirmHtml}</div>
      </div>
      ${summary}
    </div>`;
}

/**
 * A one-network coin's review step: the amount and Continue, and nothing to
 * read. There is no network question to ask, so none is drawn.
 */
function renderElementSwapReviewHtml(
  group: MethodGridGroupDisplay<ElementsSwapOption>,
  confirmHtml: string,
  mobile: boolean,
): string {
  return `
    <div
      id="${group.panelId}"
      part="method-review"
      role="group"
      aria-label="${escapeHtml(group.label)}"
      class="${mobile ? networkMobileRevealClasses(group.accent) : orClasses.methodNetworkReveal}"
    >
      <div class="${orClasses.methodReviewLayout}">${confirmHtml}</div>
    </div>`;
}

/**
 * The amount line beside Continue. Always drawn, empty until a quote answers,
 * so its height is already there and Continue does not move when it fills.
 */
function renderElementMethodEstimateHtml(target: MethodGridContinueDisplay | undefined): string {
  const waiting = target?.amountText === undefined && target?.quoting === true;
  return `<p part="method-estimate" aria-live="polite"${waiting ? ' aria-busy="true"' : ""} class="${methodEstimateClasses(target?.amountText)}">${
    target?.amountText !== undefined
      ? escapeHtml(target.amountText)
      : waiting
        ? `<span part="spinner" class="${orClasses.methodEstimateSpinner}" aria-hidden="true"></span>`
        : ""
  }</p>`;
}

function renderElementMethodConfirmHtml(options: {
  readonly className: string;
  readonly disabled: boolean;
  readonly starting: boolean;
  readonly swapStartAsset?: string;
  readonly label: string;
}): string {
  const swapStart =
    options.disabled || options.swapStartAsset === undefined
      ? ""
      : `${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapStart}="${escapeHtml(options.swapStartAsset)}"`;
  return `
    <button
      type="button"
      part="method-confirm"
      class="${options.className}"
      ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.pickerContinue}=""
      ${swapStart}
      ${options.disabled ? 'disabled aria-disabled="true"' : ""}
      ${options.starting ? 'aria-busy="true"' : ""}
    >${
      options.starting
        ? `<span part="spinner" class="${orClasses.continueSpinner}" aria-hidden="true"></span>`
        : ""
    }${options.label}</button>`;
}

function renderElementSwapMethodGroupHtml(
  group: MethodGridGroupDisplay<ElementsSwapOption>,
  gridBusy: boolean,
  reviewHtml: string,
): string {
  const { pickerKey, selected, displayOption, starting, disabled, accent, limitMessage, panelId } =
    group;
  // The networks this coin can arrive on, at every width. React's twin reads
  // the same builder — see react/src/wizard.ts.
  const networkDetail = formatMethodNetworkDetail(group.options);
  // Below 18rem the review step opens under its own tile; wider, it is the
  // full-width panel under the grid. Both are drawn and CSS shows one.
  const mobileReveal = `
      <div class="${orClasses.methodNetworkRevealAnim} ${
        selected ? orClasses.methodNetworkRevealAnimOpen : orClasses.methodNetworkRevealAnimClosed
      }">
        <div class="${orClasses.methodNetworkRevealInner}">
          ${reviewHtml}
        </div>
      </div>`;

  // A tile only SELECTS, whatever the coin: the swap starts on Continue, once
  // the payer has seen the amount. Starting here opened a provider order for
  // every coin a payer looked at.
  return `
    <div class="${orClasses.methodTile}">
      <button
        part="method"
        type="button"
        aria-pressed="${starting || selected ? "true" : "false"}"
        aria-expanded="${selected ? "true" : "false"}"
        aria-controls="${panelId}"
        class="${assetButtonClasses({
          accent,
          selected: starting || selected,
          disabled: disabled || (gridBusy && !starting),
        })}"
        ${disabled || gridBusy ? 'disabled aria-disabled="true"' : ""}
        ${starting ? 'aria-busy="true"' : ""}
        ${
          disabled || gridBusy
            ? ""
            : `${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.pickerSelect}="${escapeHtml(pickerKey)}"`
        }
      >
        <span aria-hidden="true" class="${orClasses.methodIconWrap}">
          ${
            starting
              ? `<span part="spinner" class="${orClasses.spinner}" aria-hidden="true"></span>`
              : renderPaymentIconHtml(getSwapOptionIconId(displayOption), {
                  className: orClasses.methodIcon,
                  label: group.label,
                })
          }
        </span>
        <span class="${orClasses.methodTitleWrap}">
          <span class="${orClasses.methodTitle}">${escapeHtml(group.label)}</span>
          ${
            networkDetail.length === 0
              ? ""
              : `<span class="${orClasses.methodTileDetail}">${escapeHtml(networkDetail)}</span>`
          }
        </span>
      </button>
      ${
        disabled && limitMessage !== undefined
          ? `<span class="${orClasses.methodLimitHint}">${escapeHtml(limitMessage)}</span>`
          : ""
      }
      ${mobileReveal}
    </div>`;
}

function renderWizardBreadcrumbsHtml(options: {
  readonly method: PaymentMethod;
  readonly selectedRoute: string | null;
  readonly routeAssets: readonly WizardRouteAssetDisplay[];
}): string {
  const method = paymentMethods.find((candidate) => candidate.id === options.method);
  const methodLabel = method?.title ?? checkoutLabels.paymentMethod;
  const routeLabel =
    options.selectedRoute === null || options.routeAssets.length <= 1
      ? null
      : (options.routeAssets.find((asset) => asset.id === options.selectedRoute)?.label ??
        options.selectedRoute);

  return `
    <nav part="wizard-breadcrumbs" class="${orClasses.breadcrumbs}" aria-label="Payment path">
      <button
        part="wizard-breadcrumb"
        class="${orClasses.btnGhost}"
        ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.breadcrumb}="method"
        type="button"
      >
        <span>${escapeHtml(checkoutLabels.switchPaymentMethod)}</span>
      </button>
      <span part="wizard-breadcrumb-separator" aria-hidden="true">/</span>
      ${
        routeLabel === null
          ? `<span part="wizard-breadcrumb-current" class="${orClasses.breadcrumbCurrent}">${escapeHtml(methodLabel)}</span>`
          : `
          <button
            part="wizard-breadcrumb"
            class="${orClasses.btnGhost}"
            ${OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.breadcrumb}="route"
            type="button"
          >
            <span>${escapeHtml(methodLabel)}</span>
          </button>
          <span part="wizard-breadcrumb-separator" aria-hidden="true">/</span>
          <span part="wizard-breadcrumb-current" class="${orClasses.breadcrumbCurrent}">${escapeHtml(routeLabel)}</span>
        `
      }
    </nav>
  `;
}
