// The React payment wizard: the method grid, the network selector, the
// route/asset pickers, and the breadcrumb trail. The deposit panel lives in
// ./swap.ts and the provider tutorial modal in ./provider-tutorial.ts.
import {
  assetButtonClasses,
  buildMethodGridEntries,
  type CheckoutInvoiceSnapshot,
  type CheckoutSnapshot,
  checkoutLabels,
  copyInvoice as copyInvoiceHelper,
  createMethodGridDisplay,
  createPaymentWizardController,
  createPaymentWizardModel,
  createSwapDisplayModel,
  createWizardRouteAssetDisplays,
  createWizardRouteDisplays,
  formatMethodNetworkDetail,
  formatNetworkSummary,
  getNetworkIcon,
  getPaymentMethodIcon,
  getSwapOptionIcon,
  getWizardEmptyMessage,
  loadPayTutorialImages,
  type MethodGridGroupDisplay,
  methodEstimateClasses,
  networkButtonClasses,
  networkCheckClasses,
  networkMobileRevealClasses,
  networkSummaryIconClasses,
  OPENRECEIVE_STYLE_ROOT_ATTRIBUTE,
  orClasses,
  type PaymentMethod,
  type PaymentWizardController,
  type PaymentWizardSelection,
  paymentMethods,
  requestSwapRefund,
  resolveWizardSelection,
  revealOpenedPanel,
  selectCurrentSwapInvoice,
  swapAssetMatchesRoute,
  swapOptionLimitMessage,
  type WizardRouteAssetDisplay,
} from "@openreceive/browser/headless";
import * as React from "react";
import { useCheckoutSession } from "./checkout-session.ts";
import { LiveAnnouncer } from "./components.ts";
import { useTickingUnixSeconds } from "./hooks.ts";
import { ProviderTutorialModal, renderProviderOpenAction } from "./provider-tutorial.ts";
import {
  renderKeepOrderNote,
  renderSwapActions,
  renderSwapDepositPanel,
  renderSwapPreparing,
  renderSwapStartError,
  renderSwapUnavailable,
} from "./swap.ts";
import type { PaymentWizardProps, SwapOptionDisplay, SwapOptionsResult } from "./types.ts";
import { joinClassNames } from "./utils.ts";

type ResumableWizardProps = PaymentWizardProps & {
  readonly resumeLightning?: boolean;
  /** `false` from a `<Checkout polling={false}>`: no status read will come. */
  readonly statusPolling?: boolean;
};

export function PaymentWizard(props: ResumableWizardProps): React.ReactElement {
  return React.createElement(PaymentWizardSession, {
    ...props,
    key: JSON.stringify([props.checkout?.reference, props.prefix?.replace(/\/+$/, "")]),
  });
}

function PaymentWizardSession(props: ResumableWizardProps): React.ReactElement {
  const [selection, setSelection] = React.useState<PaymentWizardSelection>(() =>
    props.resumeLightning
      ? createPaymentWizardController().selectMethod("bitcoin")
      : createPaymentWizardController().getSelection(),
  );
  const [activeTutorial, setActiveTutorial] = React.useState<{
    readonly providerId: string;
    readonly copied: boolean;
    readonly copyRefused?: boolean;
  } | null>(null);
  const [startedSwapInvoice, setStartedSwapInvoice] =
    React.useState<CheckoutInvoiceSnapshot | null>(null);
  const [dismissedSwapInvoiceId, setDismissedSwapInvoiceId] = React.useState<string | null>(null);
  // When a swap provider is configured, each pay-in coin is promoted to a top-level
  // choice. This is the coin the payer pressed Continue on: the wizard leaves the
  // grid for its deposit address, bypassing the country/route/provider steps. A
  // coin tile alone never sets it. Null means the standard method grid is shown.
  //
  // A snapshot that already carries an attempt starts ON that attempt. Adopting
  // it here, not in an effect, is what keeps the first paint off the Lightning
  // "Start over" pane: the focus effect below reports this value, and an effect
  // that adopted a frame later left one committed paint where an expired deposit
  // and "Start over" were on screen together.
  const [selectedSwapAsset, setSelectedSwapAsset] = React.useState<string | null>(
    () => selectCurrentSwapInvoice(props.checkout)?.swap?.pay_in_asset ?? null,
  );
  // For multi-network coins (USDT), remember which network the payer picked before
  // confirming the method tile.
  const [selectedSwapAssetByGroup, setSelectedSwapAssetByGroup] = React.useState<
    Record<string, string>
  >({});
  // Compact selector: which asset tile is currently selected (method:… or swap:…).
  const [selectedPickerKey, setSelectedPickerKey] = React.useState<string | null>(null);
  const autoSwapAttemptedRef = React.useRef<Set<string>>(new Set());
  // A pending scroll to the panel a coin tile just opened (see onSelectPicker).
  const cancelPanelRevealRef = React.useRef<(() => void) | undefined>(undefined);
  React.useEffect(
    () => () => {
      cancelPanelRevealRef.current?.();
      cancelPanelRevealRef.current = undefined;
    },
    [],
  );
  const fetcher = props.fetch ?? globalThis.fetch;
  const checkout = props.checkout;
  const reference = checkout?.reference;
  // The swap start, shared with the custom element (G6): one in-flight start per
  // wizard, one error string, and the same "already holding this asset's
  // instructions" answer. The wizard supplies what is genuinely React's — where
  // the started attempt is published (up to whichever component owns the
  // snapshot) and where the failure is surfaced.
  const session = useCheckoutSession({
    snapshot: () => checkout,
    reference: () => reference,
    prefix: () => props.prefix,
    swap: {
      selection: {
        started: () => startedSwapInvoice ?? undefined,
        setStarted: setStartedSwapInvoice,
        dismissedInvoiceId: () => dismissedSwapInvoiceId,
        setDismissedInvoiceId: setDismissedSwapInvoiceId,
        setSelectedAsset: setSelectedSwapAsset,
      },
      prefix: () => props.prefix,
      fetch: () => fetcher,
      csrfHeader: () => props.csrfHeader,
      onStarted: (invoice) => props.onSwapStarted?.(invoice),
    },
    ...(props.logger === undefined ? {} : { logger: props.logger }),
    onError: (error) => props.onError?.(error),
  });
  // Read once per render: the session's fields are plain values, and its
  // `onChange` is what turns a change in them into the next render.
  const {
    quoteSwap,
    startSwap,
    swapStartError,
    startingSwapAsset: swapStartingAsset,
    swapQuotes: sessionSwapQuotes,
    quotingSwapAsset,
  } = session;
  // Leave the focused swap flow and restore the default method grid (nothing selected).
  // The start failure belongs to the asset being left: keeping it would show the previous
  // coin's message on the next one, with retry wired to the new coin. Leaving the swap for
  // Lightning is also the one exit that is not a submitted refund, so the staged refund
  // address goes with it.
  const clearSwapFocus = React.useCallback(() => {
    setSelectedSwapAsset(null);
    setSelectedPickerKey(null);
    setSelectedSwapAssetByGroup({});
    session.clearSwapStartError();
    props.swapRefund?.clearSwapRefundStaging();
  }, [session, props.swapRefund]);
  // Tell the host (default Checkout) whether the payer is in the focused swap flow, so it
  // can hide the Lightning payment section while the swap deposit panel stands in for it.
  const onSwapFocusChange = props.onSwapFocusChange;
  React.useEffect(() => {
    onSwapFocusChange?.(selectedSwapAsset !== null);
    return () => onSwapFocusChange?.(false);
  }, [selectedSwapAsset, onSwapFocusChange]);
  const onLightningFocusChange = props.onLightningFocusChange;
  React.useEffect(() => {
    onLightningFocusChange?.(selection.selectedMethod === "bitcoin");
    return () => onLightningFocusChange?.(false);
  }, [selection.selectedMethod, onLightningFocusChange]);
  // Payable assets ride on the order object itself (payment_methods), so the
  // wizard lists methods straight from the polled order snapshot — no extra call.
  const swapOptions = React.useMemo<SwapOptionsResult>(() => {
    const methods = checkout?.payment_methods ?? [];
    return { enabled: methods.length > 0, options: methods };
  }, [checkout]);

  const currentSwapInvoice = React.useMemo(
    () =>
      selectCurrentSwapInvoice(checkout, {
        started: startedSwapInvoice,
        dismissedInvoiceId: dismissedSwapInvoiceId,
      }),
    [checkout, startedSwapInvoice, dismissedSwapInvoiceId],
  );
  const now = useTickingUnixSeconds(currentSwapInvoice !== undefined);
  // Enter the focused flow for a pay-in coin: Continue's handler, and the route
  // buttons'. The effect below calls the shared session, which quotes first and
  // starts only when the amount is in range.
  const selectSwapAsset = React.useCallback(
    (payInAsset: string) => {
      if (props.prefix === undefined) return;
      autoSwapAttemptedRef.current.delete(payInAsset);
      session.clearSwapStartError();
      setSelectedSwapAsset(payInAsset);
    },
    [props.prefix, session],
  );
  const swapRefund = props.swapRefund;
  const refundSwap = React.useCallback(
    async (attemptId: string, refundAddress: string, confirm: boolean) => {
      const prefix = props.prefix;
      if (prefix === undefined || reference === undefined || fetcher === undefined) {
        return;
      }
      const action = session.capture();
      try {
        // With a controller in hand (the `<Checkout>` path) the staging lives in
        // the engine, so every later poll keeps the address the payer is
        // reviewing. Standalone, the host owns the snapshot and this component's
        // own carry is the staging.
        const invoice =
          swapRefund !== undefined
            ? await (confirm ? swapRefund.confirmSwapRefund : swapRefund.stageSwapRefund).call(
                swapRefund,
                { attemptId, refundAddress },
              )
            : await requestSwapRefund({
                fetch: fetcher,
                prefix,
                ...(props.csrfHeader === undefined ? {} : { csrfHeader: props.csrfHeader }),
                reference,
                paymentHash: resolveAttemptPaymentHash(
                  [startedSwapInvoice, ...(checkout?.invoices ?? [])],
                  attemptId,
                ),
                refundAddress,
                confirm,
                ...(props.logger === undefined ? {} : { logger: props.logger }),
              });
        if (!action.isCurrent()) return;
        setStartedSwapInvoice(invoice);
        setDismissedSwapInvoiceId(null);
      } catch (error) {
        // The refund form shows the failure under its field and reports it to
        // the same `onError`. Caught and reported here, the form never heard
        // of it and the payer was shown nothing.
        if (action.isCurrent()) throw error;
      }
    },
    [
      props.prefix,
      props.csrfHeader,
      reference,
      fetcher,
      props.logger,
      swapRefund,
      startedSwapInvoice,
      checkout?.invoices,
      session,
    ],
  );
  const updateWizardSelection = React.useCallback(
    (apply: (controller: PaymentWizardController) => PaymentWizardSelection) => {
      setSelection((current) => apply(createPaymentWizardController({ selection: current })));
    },
    [],
  );
  const model = createPaymentWizardModel(selection);
  const { wizard } = model;
  // The tutorial screenshots are the one image set behind a dynamic import.
  // Opening a tutorial fetches them once; the state flip re-renders so the
  // displays below pick the images up. Until then (or if the chunk never
  // arrives) the modal draws the caption alone.
  const tutorialOpen = activeTutorial !== null;
  const [tutorialImagesReady, setTutorialImagesReady] = React.useState(false);
  React.useEffect(() => {
    if (!tutorialOpen || tutorialImagesReady) return;
    let cancelled = false;
    loadPayTutorialImages().then(
      () => {
        if (!cancelled) setTutorialImagesReady(true);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [tutorialOpen, tutorialImagesReady]);
  const routeAssetDisplays = createWizardRouteAssetDisplays(model.routeAssets, {
    selectedRoute: model.selectedRoute,
  });
  const routeDisplays = createWizardRouteDisplays(wizard.routes);
  const showRoutePicker =
    routeAssetDisplays.length > 0 && (model.selectedRoute === null || routeDisplays.length === 0);
  const activeTutorialProvider =
    activeTutorial === null
      ? undefined
      : routeDisplays
          .flatMap((route) => route.providers)
          .find((provider) => provider.id === activeTutorial.providerId);
  const copyTutorialInvoice = async (providerId: string): Promise<void> => {
    if (!props.invoice) return;
    try {
      await copyInvoiceHelper({
        invoice: props.invoice,
        clipboard: props.clipboard,
        logger: props.logger,
        logContext: props.logContext,
      });
    } catch {
      // Not an error for the host: the payer goes on, copying by hand.
      setActiveTutorial((current) =>
        current?.providerId === providerId
          ? { providerId, copied: false, copyRefused: true }
          : current,
      );
      return;
    }
    // Both handlers, matching the element (which dispatches both
    // openreceive-provider-copy and openreceive-copy for one tutorial copy).
    props.onProviderCopy?.(providerId);
    props.onCopy?.();
    setActiveTutorial((current) =>
      current?.providerId === providerId ? { providerId, copied: true } : current,
    );
  };
  const openTutorial = (providerId: string): void => {
    setActiveTutorial({ providerId, copied: false });
  };
  // Top-level swap coins, one per configured pay-in asset (e.g. ETH on Ethereum,
  // USDT on Tron). Only present once the order status reports swaps are enabled.
  const swapAssetOptions = swapOptions.enabled
    ? swapOptions.options.filter((option) => option.provider.length > 0)
    : [];
  const stickySwapInvoiceRef = React.useRef<CheckoutInvoiceSnapshot | undefined>(undefined);
  if (
    currentSwapInvoice !== undefined &&
    currentSwapInvoice.invoice_id !== dismissedSwapInvoiceId
  ) {
    stickySwapInvoiceRef.current = currentSwapInvoice;
  } else if (stickySwapInvoiceRef.current?.invoice_id === dismissedSwapInvoiceId) {
    stickySwapInvoiceRef.current = undefined;
  }
  const activeSwapForAsset =
    selectedSwapAsset === null
      ? undefined
      : currentSwapInvoice !== undefined &&
          currentSwapInvoice.swap?.pay_in_asset === selectedSwapAsset
        ? currentSwapInvoice
        : stickySwapInvoiceRef.current?.swap?.pay_in_asset === selectedSwapAsset
          ? stickySwapInvoiceRef.current
          : undefined;

  // AN ATTEMPT THE SNAPSHOT ALREADY CARRIES IS THE SCREEN THE PAYER IS ON, even
  // though this session never clicked it. The mount case is the useState
  // initializer above, so the first paint is already that screen.
  // `resumePaymentHash` can fold a remembered attempt into the snapshot only
  // after this session has rendered once; a wizard that waits for a click shows
  // the method grid over it — or, once the shadow invoice behind the swap has
  // expired, an "Invoice expired" panel over a deposit that is waiting to be
  // refunded. The money is at the provider; the invoice is bookkeeping, and
  // the refund screen has to win.
  //
  // It cannot fight the payer: backing out of a method sets
  // `dismissedSwapInvoiceId`, which removes the attempt from
  // `currentSwapInvoice`, so this does not re-adopt what they just left. The
  // auto-start effect below is a no-op for it, because `activeSwapForAsset`
  // resolves to the attempt that already exists.
  // ONCE PER MOUNT, and only before the payer has chosen anything. Re-running it
  // would fight the breadcrumb: backing out of a method is the payer saying
  // "show me the others", and an effect that re-adopts the attempt they just
  // left puts them straight back on it.
  const resumeAdoptedRef = React.useRef(selectedSwapAsset !== null);
  React.useEffect(() => {
    if (resumeAdoptedRef.current) return;
    if (selectedSwapAsset !== null) {
      // The payer picked a coin themselves; there is nothing left to adopt.
      resumeAdoptedRef.current = true;
      return;
    }
    const payInAsset = currentSwapInvoice?.swap?.pay_in_asset;
    if (payInAsset === undefined) return;
    resumeAdoptedRef.current = true;
    setSelectedSwapAsset(payInAsset);
  }, [currentSwapInvoice, selectedSwapAsset]);

  // Continuing with a coin hands the asset to the shared session, which
  // quotes it first (to confirm the amount is in range) and, when available,
  // starts the swap so the payer lands on the deposit address. A start that
  // fails leaves its entry in the attempted set, so this effect never re-POSTs
  // /swaps on its own — recovery is the payer's explicit retry button.
  React.useEffect(() => {
    if (selectedSwapAsset === null) return;
    if (props.prefix === undefined) return;
    if (activeSwapForAsset !== undefined) return;
    if (autoSwapAttemptedRef.current.has(selectedSwapAsset)) return;
    autoSwapAttemptedRef.current.add(selectedSwapAsset);
    void startSwap(selectedSwapAsset);
  }, [selectedSwapAsset, activeSwapForAsset, props.prefix, startSwap]);

  const selectedSwapOption =
    selectedSwapAsset === null
      ? undefined
      : (swapAssetOptions.find((option) => option.pay_in_asset === selectedSwapAsset) ??
        session.swapQuotes[selectedSwapAsset]);
  const selectedSwapQuote =
    selectedSwapAsset === null ? undefined : session.swapQuotes[selectedSwapAsset];
  const selectedSwapLabel = selectedSwapOption?.label ?? "this coin";

  // WHILE A REFUND IS OWED, THE BREADCRUMB STANDS DOWN. The refund screen is
  // the only screen that can claim the money back, and "switch payment method"
  // is a click that puts a method grid over it. The attempt is not dismissed by
  // that click, so the screen is recoverable — but a payer whose deposit came
  // up short must not be offered the exit as if it were the way forward.
  //
  // `refund_required` only: once the refund is pending or sent the deposit is
  // finished with, and switching method is how the payer buys after all.
  //
  // Read through the SAME builder the panel below renders from, rather than a
  // second reading of `provider_state` here — the breadcrumb and the panel
  // cannot then disagree about what state the attempt is in.
  const activeSwapState =
    activeSwapForAsset === undefined
      ? undefined
      : createSwapDisplayModel(activeSwapForAsset, {
          ...(now === undefined ? {} : { now }),
          ...(props.resumable === undefined ? {} : { resumable: props.resumable }),
        })?.state;
  const refundOwed = activeSwapState === "refund_required";
  // While a new address is being made for an expired one (or that start
  // failed), the dead panel gives way to "Preparing" or the error.
  const shownSwapForAsset =
    activeSwapState === "expired" &&
    (swapStartingAsset === selectedSwapAsset || swapStartError !== undefined)
      ? undefined
      : activeSwapForAsset;
  // Any of the three refund states: they all carry the louder "Save this before
  // you go" callout, and the quiet note below would be the same copy row on the
  // same screen twice.
  const refundStage = activeSwapState?.startsWith("refund") ?? false;

  // The way back into this payment, on every screen the wizard renders — see
  // renderKeepOrderNote. Built once here because all three returns below want it.
  const keepOrderNote = renderKeepOrderNote({
    ...(checkout?.reference === undefined ? {} : { reference: checkout.reference }),
    ...(props.resumable === undefined ? {} : { resumable: props.resumable }),
    ...(props.clipboard === undefined ? {} : { clipboard: props.clipboard }),
    ...(props.onError === undefined ? {} : { onError: props.onError }),
  });

  if (selectedSwapAsset !== null) {
    const shownDisplay =
      shownSwapForAsset === undefined
        ? undefined
        : createSwapDisplayModel(shownSwapForAsset, {
            ...(now === undefined ? {} : { now }),
          });
    return React.createElement(
      "div",
      {
        className: joinClassNames(orClasses.wizard, props.className),
      },
      // Mounted for as long as the swap is on screen, so its words are read:
      // a status that moved on, and the deposit countdown at a few marks.
      React.createElement(LiveAnnouncer, {
        key: "announcer",
        ...(shownDisplay === undefined
          ? {}
          : {
              attemptKey: shownDisplay.attemptId,
              status: shownDisplay.providerStateLabel,
              ...(shownDisplay.state === "deposit"
                ? {
                    seconds: shownDisplay.expiresInSeconds,
                    countdownText: `${checkoutLabels.swapCountdownPrefix} ${shownDisplay.countdownLabel}`,
                  }
                : {}),
            }),
      }),
      React.createElement(
        "div",
        { key: "body", className: orClasses.wizardBody },
        refundOwed
          ? null
          : renderWizardBackBreadcrumb(
              selectedSwapOption === undefined
                ? selectedSwapLabel
                : `${selectedSwapOption.label} · ${selectedSwapOption.network_label}`,
              clearSwapFocus,
            ),
        React.createElement(
          "div",
          {
            className: orClasses.wizardResults,
          },
          swapStartError !== undefined && shownSwapForAsset === undefined
            ? renderSwapStartError(swapStartError, () => {
                autoSwapAttemptedRef.current.delete(selectedSwapAsset);
                void startSwap(selectedSwapAsset);
              })
            : shownSwapForAsset !== undefined
              ? renderSwapDepositPanel({
                  invoice: shownSwapForAsset,
                  checkout,
                  now,
                  encoder: props.qrEncoder,
                  clipboard: props.clipboard,
                  logger: props.logger,
                  onError: props.onError,
                  onRefund: refundSwap,
                  onNewAddress: (payInAsset) => {
                    void startSwap(payInAsset);
                  },
                  ...(props.resumable === undefined ? {} : { resumable: props.resumable }),
                  onBackToLightning: () => {
                    setDismissedSwapInvoiceId(shownSwapForAsset.invoice_id);
                    clearSwapFocus();
                    // The payer asked for Lightning, so the invoice is what
                    // comes up next. Without the method chosen the mint ran
                    // behind the method list and its invoice was never shown.
                    updateWizardSelection((controller) => controller.selectMethod("bitcoin"));
                    // Ensure the Lightning invoice is ready (reuse or remint).
                    void props.onRequestLightning?.();
                  },
                })
              : selectedSwapQuote !== undefined && !selectedSwapQuote.available
                ? renderSwapUnavailable(selectedSwapQuote, checkout)
                : renderSwapPreparing(selectedSwapLabel),
        ),
        refundStage ? null : keepOrderNote,
      ),
    );
  }

  return React.createElement(
    "div",
    {
      className: joinClassNames(orClasses.wizard, props.className),
    },
    // The Lightning mint failed. Try again picks Bitcoin again, as the method
    // button does, so the payer does not have to walk back to the list first.
    props.lightningMintError === undefined
      ? null
      : React.createElement(
          "div",
          { key: "wizard-error", role: "alert", className: orClasses.paymentStatus },
          React.createElement(
            "div",
            { className: orClasses.paymentStatusBody },
            React.createElement(
              "p",
              { className: orClasses.paymentStatusDetail },
              props.lightningMintError,
            ),
            React.createElement(
              "button",
              {
                className: orClasses.btn,
                type: "button",
                onClick: () => {
                  updateWizardSelection((controller) => controller.selectMethod("bitcoin"));
                  void props.onRequestLightning?.();
                },
              },
              checkoutLabels.tryAgain,
            ),
          ),
        ),
    selection.selectedMethod === null
      ? renderCompactPaymentMethodSelector({
          swapAssetOptions,
          // Create-checkout snapshot has no payment_methods yet; order status fills them
          // after the provider catalog (ccies) warms. Show a loader instead of Crypto.
          // The list arrives with a status read of the checkout. Under
          // `<Checkout polling={false}>` none is made, so nothing would bring
          // it and the loader would spin for good.
          currenciesLoading:
            checkout?.payment_methods === undefined && props.statusPolling !== false,
          checkout: checkout ?? undefined,
          selectedPickerKey,
          startingAsset: swapStartingAsset,
          selectedSwapAssetByGroup,
          swapQuotes: sessionSwapQuotes,
          quotingAsset: quotingSwapAsset,
          // One resolver decides what a tile click MEANS, so the "ask the
          // network question only when it is a real question" rule is not
          // re-derived here: a single-network group comes back as review_swap
          // and a multi-network one as choose_network. Neither starts a swap.
          onSelectPicker: (key, previousKey, tile) => {
            const resolved = resolveWizardSelection({
              pickerKey: key,
              previousKey,
              entries: buildMethodGridEntries(paymentMethods, swapAssetOptions),
              selectedAssetByGroup: selectedSwapAssetByGroup,
            });
            if (resolved.kind === "none") return;
            if (resolved.kind === "select_method") {
              setSelectedPickerKey(null);
              updateWizardSelection((controller) =>
                controller.selectMethod(resolved.methodId as PaymentMethod),
              );
              if (resolved.methodId === "bitcoin") void props.onRequestLightning?.();
              return;
            }
            setSelectedPickerKey(key);
            setSelectedSwapAssetByGroup(resolved.selectedAssetByGroup);
            // Price first: the tile only opens the review step. When the asset
            // on review is already known (a one-network coin, or a network
            // carried over) ask what it costs, which opens no provider order.
            // The swap itself starts on Continue.
            if (resolved.payInAsset !== undefined) void quoteSwap(resolved.payInAsset);
            // The panel opens under the grid, which on a short window is below
            // the fold: bring it up once it is drawn, unless the payer can
            // already see it all. Searched inside this checkout's own root, so
            // a second checkout on the page with the same panel id is not it.
            cancelPanelRevealRef.current?.();
            cancelPanelRevealRef.current = revealOpenedPanel(
              tile.closest(`[${OPENRECEIVE_STYLE_ROOT_ATTRIBUTE}]`) ?? tile.ownerDocument,
              resolved.panelId,
            );
          },
          onSelectNetwork: (groupKey, payInAsset) => {
            setSelectedSwapAssetByGroup((current) => ({
              ...current,
              [groupKey]: payInAsset,
            }));
            // The chosen network is now the asset on review: show its amount
            // beside Continue. A quote, never a start.
            void quoteSwap(payInAsset);
          },
          onContinueMethod: (methodId) => {
            updateWizardSelection((controller) =>
              controller.selectMethod(methodId as PaymentMethod),
            );
            // Trigger LN mint when Bitcoin is selected. Fire-and-forget: the host
            // (CheckoutCreate) decides whether to reuse an existing invoice or mint a
            // new one. Safe to call even when already minted (idempotent reuse check).
            if (methodId === "bitcoin") {
              void props.onRequestLightning?.();
            }
          },
          onContinueSwap: selectSwapAsset,
        })
      : null,
    // On the grid the note is a section of its own, under the tiles: there is no
    // body to put it in until a method is chosen.
    selection.selectedMethod === null && keepOrderNote !== null
      ? React.createElement(
          "div",
          { key: "keep-order", className: orClasses.wizardBody },
          keepOrderNote,
        )
      : null,
    selection.selectedMethod === null
      ? null
      : React.createElement(
          "div",
          { className: orClasses.wizardBody },
          renderWizardBreadcrumbs({
            method: selection.selectedMethod,
            selectedRoute: model.selectedRoute,
            routeAssets: routeAssetDisplays,
            onChangeMethod: () => {
              updateWizardSelection((controller) => controller.changeMethod());
            },
            onChangeRoute: () => {
              updateWizardSelection((controller) => controller.update({ type: "change_route" }));
            },
          }),
          showRoutePicker && selection.selectedMethod === "bitcoin"
            ? renderRoutePicker({
                assets: routeAssetDisplays,
                method: "bitcoin",
                onSelectRoute: (route) => {
                  updateWizardSelection((controller) => controller.selectRoute(route));
                },
              })
            : null,
          React.createElement(
            "div",
            {
              className: orClasses.wizardResults,
            },
            routeDisplays.length === 0
              ? React.createElement(
                  "p",
                  {
                    className: orClasses.wizardEmpty,
                  },
                  getWizardEmptyMessage(),
                )
              : routeDisplays.map((route) => {
                  const routeSwapOptions = swapOptionsForRoute(route.key, swapOptions.options);
                  const activeSwapForRoute =
                    currentSwapInvoice !== undefined &&
                    swapAssetMatchesRoute(route.key, currentSwapInvoice.swap?.pay_in_asset)
                      ? currentSwapInvoice
                      : undefined;
                  return React.createElement(
                    "section",
                    {
                      className: orClasses.wizardRoute,
                      key: route.key,
                    },
                    React.createElement(
                      "div",
                      {
                        className: orClasses.wizardRouteHeading,
                      },
                      React.createElement(
                        "div",
                        null,
                        React.createElement("h3", null, route.title),
                      ),
                    ),
                    activeSwapForRoute === undefined
                      ? renderSwapActions({
                          options: routeSwapOptions,
                          enabled: swapOptions.enabled,
                          startingAsset: swapStartingAsset,
                          onStart: selectSwapAsset,
                          checkout,
                        })
                      : renderSwapDepositPanel({
                          invoice: activeSwapForRoute,
                          checkout,
                          now,
                          encoder: props.qrEncoder,
                          clipboard: props.clipboard,
                          logger: props.logger,
                          onError: props.onError,
                          onRefund: refundSwap,
                          onNewAddress: (payInAsset) => {
                            void startSwap(payInAsset);
                          },
                          ...(props.resumable === undefined ? {} : { resumable: props.resumable }),
                          onBackToLightning: () => {
                            setDismissedSwapInvoiceId(activeSwapForRoute.invoice_id);
                            clearSwapFocus();
                            updateWizardSelection((controller) =>
                              controller.selectMethod("bitcoin"),
                            );
                            void props.onRequestLightning?.();
                          },
                        }),
                    activeSwapForRoute === undefined
                      ? React.createElement(
                          "div",
                          {
                            className: orClasses.providerGrid,
                          },
                          route.providers.map((provider) =>
                            React.createElement(
                              "article",
                              {
                                className: orClasses.providerCard,
                                key: provider.id,
                              },
                              React.createElement(
                                "div",
                                {
                                  className: orClasses.providerHeading,
                                },
                                React.createElement("img", {
                                  alt: "",
                                  className: orClasses.providerIcon,
                                  src: provider.icon,
                                }),
                                React.createElement(
                                  "h4",
                                  { className: orClasses.providerName },
                                  provider.name,
                                ),
                              ),
                              React.createElement(
                                "p",
                                {
                                  className: orClasses.providerKind,
                                },
                                provider.kind,
                              ),
                              React.createElement(
                                "div",
                                {
                                  className: orClasses.providerActions,
                                },
                                renderProviderOpenAction(provider, () => openTutorial(provider.id)),
                              ),
                            ),
                          ),
                        )
                      : null,
                  );
                }),
          ),
          keepOrderNote,
        ),
    activeTutorialProvider === undefined || activeTutorial === null
      ? null
      : React.createElement(ProviderTutorialModal, {
          key: "provider-tutorial",
          provider: activeTutorialProvider,
          copied: activeTutorial.copied,
          copyRefused: activeTutorial.copyRefused === true,
          invoice: props.invoice ?? "",
          ...(props.decodeLinkUrl === undefined ? {} : { decodeLinkUrl: props.decodeLinkUrl }),
          onClose: () => setActiveTutorial(null),
          onCopy: () =>
            copyTutorialInvoice(activeTutorialProvider.id).catch((error) => {
              props.onError?.(error);
            }),
        }),
  );
}

function renderCompactPaymentMethodSelector(options: {
  readonly swapAssetOptions: readonly SwapOptionDisplay[];
  readonly currenciesLoading?: boolean;
  readonly checkout: CheckoutSnapshot | undefined;
  readonly selectedPickerKey: string | null;
  readonly startingAsset: string | null;
  readonly selectedSwapAssetByGroup: Readonly<Record<string, string>>;
  /** Quotes answered so far, keyed by pay-in asset; the open coin's is the amount line. */
  readonly swapQuotes: Readonly<Record<string, SwapOptionDisplay>>;
  /** The asset whose quote is in flight, so the amount line spins instead of gaping. */
  readonly quotingAsset: string | null;
  /** `tile` is the button the payer pressed: the panel it opens is found from it. */
  readonly onSelectPicker: (key: string, previousKey: string | null, tile: HTMLElement) => void;
  readonly onSelectNetwork: (groupKey: string, payInAsset: string) => void;
  readonly onContinueMethod: (methodId: string) => void;
  readonly onContinueSwap: (payInAsset: string) => void;
}): React.ReactElement {
  // One model, both renderers: which tile is open, which network each coin is
  // set to, which asset is starting, what the quotes have answered, and every
  // derivation that used to be re-done by hand on each side of the pair.
  const display = createMethodGridDisplay({
    entries: buildMethodGridEntries(paymentMethods, options.swapAssetOptions),
    selectedPickerKey: options.selectedPickerKey,
    selectedAssetByGroup: options.selectedSwapAssetByGroup,
    startingAsset: options.startingAsset,
    swapQuotes: options.swapQuotes,
    quotingAsset: options.quotingAsset,
    ...(options.checkout === undefined ? {} : { checkout: options.checkout }),
  });
  const currenciesLoading =
    options.currenciesLoading === true && options.swapAssetOptions.length === 0;
  const { gridBusy, selectedGroup, continueTarget, canContinue, offersChoice } = display;
  const continueStarting = continueTarget?.starting === true;
  const estimateWaiting = continueTarget?.amountText === undefined && continueTarget?.quoting;

  // The amount line beside Continue. Always drawn, empty until a quote answers,
  // so its height is already there and Continue does not move when it fills.
  const estimate = () =>
    React.createElement(
      "p",
      {
        "aria-live": "polite",
        "aria-busy": estimateWaiting ? "true" : undefined,
        className: methodEstimateClasses(continueTarget?.amountText),
      },
      continueTarget?.amountText ??
        (estimateWaiting
          ? React.createElement("span", {
              className: orClasses.methodEstimateSpinner,
              "aria-hidden": "true",
            })
          : null),
    );

  // The only control in the picker that starts a swap. A tile and a network
  // button only select.
  const continueButton = (className: string) =>
    React.createElement(
      "button",
      {
        type: "button",
        className,
        disabled: !canContinue,
        "aria-disabled": canContinue ? undefined : "true",
        "aria-busy": continueStarting ? "true" : undefined,
        onClick: !canContinue
          ? undefined
          : () => {
              if (continueTarget === undefined) return;
              options.onContinueSwap(continueTarget.payInAsset);
            },
      },
      continueStarting
        ? React.createElement(
            React.Fragment,
            null,
            React.createElement("span", {
              className: orClasses.continueSpinner,
              "aria-hidden": "true",
            }),
            checkoutLabels.preparingPayment,
          )
        : (continueTarget?.label ?? checkoutLabels.continue),
    );

  const renderNetworkSelector = (
    group: MethodGridGroupDisplay<SwapOptionDisplay>,
    mobile: boolean,
  ) => {
    const { accent, groupKey, panelId, headingId, selectedOption } = group;
    return React.createElement(
      "div",
      {
        id: panelId,
        role: "group",
        "aria-labelledby": headingId,
        className: mobile ? networkMobileRevealClasses(accent) : orClasses.methodNetworkReveal,
      },
      React.createElement(
        "div",
        { className: orClasses.methodNetworkLayout },
        React.createElement(
          "div",
          null,
          React.createElement(
            "h3",
            {
              id: headingId,
              className: orClasses.methodNetworkHeading,
            },
            group.heading,
          ),
          React.createElement(
            "p",
            { className: orClasses.methodNetworkHint },
            checkoutLabels.selectNetworkToContinue,
          ),
        ),
        React.createElement(
          "div",
          {
            role: "group",
            "aria-labelledby": headingId,
            className: orClasses.methodNetworkGrid,
          },
          group.options.map((option) => {
            const optionDisabled = option.available === false;
            const optionSelected = option.pay_in_asset === selectedOption?.pay_in_asset;
            const optionLimit = swapOptionLimitMessage(option, options.checkout);
            return React.createElement(
              "div",
              { key: option.pay_in_asset, className: orClasses.methodTile },
              React.createElement(
                "button",
                {
                  type: "button",
                  "aria-pressed": optionSelected,
                  disabled: optionDisabled,
                  "aria-disabled": optionDisabled ? "true" : undefined,
                  className: networkButtonClasses({
                    accent,
                    selected: optionSelected,
                    disabled: optionDisabled,
                  }),
                  onClick: optionDisabled
                    ? undefined
                    : () => options.onSelectNetwork(groupKey, option.pay_in_asset),
                },
                React.createElement(
                  "span",
                  { "aria-hidden": "true", className: "grid size-6 shrink-0 place-items-center" },
                  React.createElement("img", {
                    alt: "",
                    className: orClasses.methodNetworkIcon,
                    src: getNetworkIcon(option.network_label),
                  }),
                ),
                React.createElement(
                  "span",
                  { className: orClasses.methodNetworkLabel },
                  option.network_label,
                ),
                optionSelected
                  ? React.createElement(
                      "span",
                      {
                        "aria-hidden": "true",
                        className: networkCheckClasses(accent),
                      },
                      "✓",
                    )
                  : null,
              ),
              optionDisabled && optionLimit !== undefined
                ? React.createElement("span", { className: orClasses.methodLimitHint }, optionLimit)
                : null,
            );
          }),
        ),
        React.createElement(
          "div",
          { className: orClasses.methodConfirmStack },
          estimate(),
          continueButton(orClasses.methodConfirmDesktop),
        ),
      ),
      selectedOption !== undefined
        ? React.createElement(
            "p",
            {
              "aria-live": "polite",
              className: orClasses.methodNetworkSummary,
            },
            React.createElement(
              "span",
              {
                "aria-hidden": "true",
                className: networkSummaryIconClasses(accent),
              },
              "✓",
            ),
            formatNetworkSummary(group.label, selectedOption.network_label),
          )
        : null,
    );
  };

  // A one-network coin's review step: the amount and Continue, and nothing to
  // read. There is no network question to ask, so none is drawn.
  const renderSwapReview = (group: MethodGridGroupDisplay<SwapOptionDisplay>, mobile: boolean) =>
    React.createElement(
      "div",
      {
        id: group.panelId,
        role: "group",
        "aria-label": group.label,
        className: mobile
          ? networkMobileRevealClasses(group.accent)
          : orClasses.methodNetworkReveal,
      },
      React.createElement(
        "div",
        { className: orClasses.methodReviewLayout },
        estimate(),
        continueButton(orClasses.methodConfirmDesktop),
      ),
    );

  // `needsNetworkStep` is the rule as data: only a coin on more than one
  // network is asked which one. A one-network coin goes straight to its amount.
  const renderReviewStep = (group: MethodGridGroupDisplay<SwapOptionDisplay>, mobile: boolean) =>
    group.needsNetworkStep ? renderNetworkSelector(group, mobile) : renderSwapReview(group, mobile);

  return React.createElement(
    React.Fragment,
    null,
    React.createElement(
      "header",
      {
        className: orClasses.wizardHeader,
      },
      React.createElement(
        "h2",
        {
          id: "payment-method-heading",
          className: orClasses.wizardHeaderTitle,
        },
        checkoutLabels.wizardTitle,
      ),
      offersChoice || currenciesLoading
        ? React.createElement(
            "p",
            { className: orClasses.wizardHeaderSubtitle },
            checkoutLabels.wizardSubtitle,
          )
        : null,
    ),
    React.createElement(
      "div",
      {
        className: orClasses.methodBody,
        "aria-labelledby": "payment-method-heading",
      },
      React.createElement(
        "div",
        {
          role: "group",
          "aria-label": checkoutLabels.paymentMethod,
          className: orClasses.methodGrid,
        },
        ...display.entries.map((entry) => {
          if (entry.kind === "method") {
            const method = entry.method;
            return React.createElement(
              "button",
              {
                key: method.id,
                type: "button",
                className: assetButtonClasses({
                  accent: entry.accent,
                  selected: false,
                  disabled: entry.disabled,
                }),
                disabled: entry.disabled,
                "aria-disabled": entry.disabled ? "true" : undefined,
                onClick: entry.disabled ? undefined : () => options.onContinueMethod(method.id),
              },
              React.createElement(
                "span",
                { "aria-hidden": "true", className: orClasses.methodIconWrap },
                React.createElement("img", {
                  alt: "",
                  className: orClasses.methodIcon,
                  src: getPaymentMethodIcon(method.id),
                }),
              ),
              React.createElement(
                "span",
                { className: orClasses.methodTitleWrap },
                React.createElement("span", { className: orClasses.methodTitle }, method.title),
                // The tile's own description. A grid of five names is a grid of
                // five questions; `paymentMethods` has carried the answer all
                // along and only the mobile layout was printing it.
                React.createElement(
                  "span",
                  { className: orClasses.methodTileDetail },
                  method.detail,
                ),
              ),
            );
          }

          const group = entry.group;
          const { pickerKey, selected, displayOption, starting, disabled, accent, limitMessage } =
            group;

          return React.createElement(
            "div",
            { key: pickerKey, className: orClasses.methodTile },
            React.createElement(
              "button",
              {
                type: "button",
                "aria-pressed": starting || selected,
                "aria-expanded": selected,
                "aria-controls": group.panelId,
                "aria-busy": starting ? "true" : undefined,
                disabled: disabled || gridBusy,
                "aria-disabled": disabled || gridBusy ? "true" : undefined,
                className: assetButtonClasses({
                  accent,
                  selected: starting || selected,
                  disabled: disabled || (gridBusy && !starting),
                }),
                // A tile only SELECTS, whatever the coin: the swap starts on
                // Continue, once the payer has seen the amount. Starting here
                // opened a provider order for every coin a payer looked at.
                onClick:
                  disabled || gridBusy
                    ? undefined
                    : (event: React.MouseEvent<HTMLButtonElement>) =>
                        options.onSelectPicker(
                          pickerKey,
                          options.selectedPickerKey,
                          event.currentTarget,
                        ),
              },
              React.createElement(
                "span",
                { "aria-hidden": "true", className: orClasses.methodIconWrap },
                starting
                  ? React.createElement("span", {
                      className: orClasses.spinner,
                      "aria-hidden": "true",
                    })
                  : React.createElement("img", {
                      alt: "",
                      className: orClasses.methodIcon,
                      src: getSwapOptionIcon(displayOption),
                    }),
              ),
              React.createElement(
                "span",
                { className: orClasses.methodTitleWrap },
                React.createElement("span", { className: orClasses.methodTitle }, group.label),
                React.createElement(
                  "span",
                  { className: orClasses.methodTileDetail },
                  formatMethodNetworkDetail(group.options),
                ),
              ),
            ),
            disabled && limitMessage !== undefined
              ? React.createElement("span", { className: orClasses.methodLimitHint }, limitMessage)
              : null,
            // Below 18rem the review step opens under its own tile; wider, it
            // is the full-width panel under the grid. Both are drawn and CSS
            // shows one.
            React.createElement(
              "div",
              {
                className: joinClassNames(
                  orClasses.methodNetworkRevealAnim,
                  selected
                    ? orClasses.methodNetworkRevealAnimOpen
                    : orClasses.methodNetworkRevealAnimClosed,
                ),
              },
              React.createElement(
                "div",
                { className: orClasses.methodNetworkRevealInner },
                selected ? renderReviewStep(group, true) : null,
              ),
            ),
          );
        }),
        currenciesLoading
          ? React.createElement(
              "div",
              {
                key: "currencies-loading",
                role: "status",
                "aria-live": "polite",
                className: orClasses.methodCurrenciesLoading,
              },
              React.createElement("span", {
                className: orClasses.spinner,
                "aria-hidden": "true",
              }),
              React.createElement(
                "span",
                { className: orClasses.methodTitle },
                checkoutLabels.loadingCurrencies,
              ),
            )
          : null,
      ),
      selectedGroup !== undefined
        ? React.createElement(
            "div",
            { className: orClasses.methodNetworkRevealDesktop },
            renderReviewStep(selectedGroup, false),
          )
        : null,
    ),
  );
}

function renderWizardBackBreadcrumb(currentLabel: string, onBack: () => void): React.ReactElement {
  return React.createElement(
    "div",
    {
      className: orClasses.breadcrumbs,
    },
    React.createElement(
      "ul",
      null,
      React.createElement(
        "li",
        null,
        React.createElement(
          "button",
          {
            className: "link link-hover",
            onClick: onBack,
            type: "button",
          },
          checkoutLabels.switchPaymentMethod,
        ),
      ),
      React.createElement(
        "li",
        null,
        React.createElement("span", { className: orClasses.breadcrumbCurrent }, currentLabel),
      ),
    ),
  );
}

function renderWizardBreadcrumbs(options: {
  readonly method: PaymentMethod;
  readonly selectedRoute: string | null;
  readonly routeAssets: readonly WizardRouteAssetDisplay[];
  readonly onChangeMethod: () => void;
  readonly onChangeRoute: () => void;
}): React.ReactElement {
  const method = paymentMethods.find((candidate) => candidate.id === options.method);
  const methodLabel = method?.title ?? checkoutLabels.paymentMethod;
  const routeLabel =
    options.selectedRoute === null || options.routeAssets.length <= 1
      ? null
      : (options.routeAssets.find((asset) => asset.id === options.selectedRoute)?.label ??
        options.selectedRoute);

  return React.createElement(
    "nav",
    {
      "aria-label": "Payment path",
      className: orClasses.breadcrumbs,
    },
    React.createElement(
      "ul",
      null,
      React.createElement(
        "li",
        null,
        React.createElement(
          "button",
          {
            className: "link link-hover",
            onClick: options.onChangeMethod,
            type: "button",
          },
          checkoutLabels.switchPaymentMethod,
        ),
      ),
      routeLabel === null
        ? React.createElement(
            "li",
            null,
            React.createElement("span", { className: orClasses.breadcrumbCurrent }, methodLabel),
          )
        : React.createElement(
            React.Fragment,
            null,
            React.createElement(
              "li",
              null,
              React.createElement(
                "button",
                {
                  className: "link link-hover",
                  onClick: options.onChangeRoute,
                  type: "button",
                },
                methodLabel,
              ),
            ),
            React.createElement(
              "li",
              null,
              React.createElement("span", { className: orClasses.breadcrumbCurrent }, routeLabel),
            ),
          ),
    ),
  );
}

function swapOptionsForRoute(
  routeKey: string,
  options: readonly SwapOptionDisplay[],
): readonly SwapOptionDisplay[] {
  return options.filter((option) => swapAssetMatchesRoute(routeKey, option.pay_in_asset));
}

// The pay-in asset to auto-advance to a deposit address, or undefined when the payer
// should still choose (multi-network stablecoins, no swap configured).

/**
 * Standalone only: with a controller in hand the refund is staged through it and
 * the hash never surfaces. An attempt is addressed by
 * `swap.attempt_id ?? invoice_id`, and the route takes `payment_hash`.
 */
function resolveAttemptPaymentHash(
  invoices: readonly (CheckoutInvoiceSnapshot | null | undefined)[],
  attemptId: string,
): string {
  for (const invoice of invoices) {
    if (invoice == null) continue;
    if ((invoice.swap?.attempt_id ?? invoice.invoice_id) !== attemptId) continue;
    if (invoice.payment_hash !== undefined) return invoice.payment_hash;
  }
  throw new Error(`No swap attempt ${attemptId} in this checkout.`);
}

function renderRoutePicker(options: {
  readonly assets: readonly WizardRouteAssetDisplay[];
  readonly method: "bitcoin";
  readonly onSelectRoute: (route: string) => void;
}): React.ReactElement {
  return React.createElement(
    "div",
    {
      className: orClasses.routePicker,
      "data-method": options.method,
    },
    options.assets.map((asset) => {
      return React.createElement(
        "button",
        {
          className: asset.selected ? orClasses.routeButtonSelected : orClasses.routeButton,
          key: asset.id,
          onClick: () => options.onSelectRoute(asset.id),
          type: "button",
        },
        React.createElement("img", {
          alt: "",
          className: orClasses.methodIcon,
          src: asset.icon,
        }),
        React.createElement("span", { className: orClasses.methodTitle }, asset.label),
        React.createElement("small", { className: orClasses.methodDetail }, asset.subtitle),
      );
    }),
  );
}
