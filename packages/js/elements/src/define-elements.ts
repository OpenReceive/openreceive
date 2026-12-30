import {
  type BrowserLoggerOption,
  buildMethodGridEntries,
  type CheckoutController,
  type CheckoutInvoiceSnapshot,
  type CheckoutSnapshot,
  type CheckoutState,
  checkoutLabels,
  copyInvoice,
  copyTextToClipboard,
  countdownAnnouncementDue,
  createCheckoutActionEvent,
  createCheckoutController,
  createCheckoutErrorEvent,
  createCheckoutProviderCopyEvent,
  createCheckoutSnapshotFromInvoice,
  createCheckoutStateEvent,
  createCheckoutStatusModel,
  createPaymentWizardSelection,
  createQrPayloadSvg,
  createQrSvg,
  createSwapDisplayModel,
  createThemeChangeEvent,
  createThemeModel,
  deriveStatus,
  enterCheckoutResumePath,
  focusCheckoutStep,
  getSwapRefundFormError,
  isSwapRefundState,
  loadPayTutorialImages,
  OPENRECEIVE_CHECKOUT_DATA_SELECTORS,
  OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES,
  OPENRECEIVE_CHECKOUT_ELEMENT_EVENTS,
  OPENRECEIVE_CHECKOUT_ELEMENT_PART_SELECTORS,
  OPENRECEIVE_CHECKOUT_ELEMENT_TAG_NAME,
  OPENRECEIVE_DEFAULT_PREFIX,
  OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES,
  OPENRECEIVE_PAYMENT_WIZARD_SELECTORS,
  OPENRECEIVE_REFUND_ONLY_POLL_INTERVAL_MS,
  OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES,
  OPENRECEIVE_THEME_TOGGLE_ELEMENT_PART_SELECTORS,
  OPENRECEIVE_THEME_TOGGLE_ELEMENT_TAG_NAME,
  openCheckoutModal,
  orClasses,
  parseBooleanAttribute,
  parseOptionalInteger,
  parsePaymentMethod,
  parseResolvedTheme,
  parseThemePreference,
  payerErrorMessage,
  paymentMethods,
  resolveWizardSelection,
  revealOpenedPanel,
  selectCurrentSwapInvoice,
  syncStoredThemeControls,
  toggleStoredThemeControls,
  updatePaymentWizardSelection,
} from "@openreceive/browser/headless";
import {
  parseElementRail,
  readElementAmountMsats,
  readElementExpiresAt,
  readElementFiatQuote,
  showElementCopyFeedback,
  wireSwapSelectAllInputs,
  writeShadowHtml,
} from "./dom-helpers.ts";
import { createElementCheckoutSession } from "./element-checkout-session.ts";
import { adoptCheckoutStyles } from "./element-styles.ts";
import {
  renderCheckoutCreateErrorHtml,
  renderCheckoutCreatingHtml,
  renderCheckoutHtml,
  renderCheckoutRefundOnlyHtml,
  renderThemeToggleHtml,
} from "./render-checkout.ts";
import {
  type DefineElementsOptions,
  type ElementsSwapOption,
  parseElementInvoiceId,
  parseElementStatus,
  transactionStateFromStatus,
} from "./views.ts";

const DEFAULT_TAG_NAME = OPENRECEIVE_CHECKOUT_ELEMENT_TAG_NAME;

function markElementConfirmButtonBusy(button: HTMLButtonElement): void {
  button.disabled = true;
  button.setAttribute("aria-disabled", "true");
  button.setAttribute("aria-busy", "true");
  if (button.querySelector('[part="spinner"]') !== null) return;
  const spinner = button.ownerDocument.createElement("span");
  spinner.setAttribute("part", "spinner");
  spinner.className = orClasses.continueSpinner;
  spinner.setAttribute("aria-hidden", "true");
  button.prepend(spinner);
}

/**
 * The picker's controls, most specific first: Continue, a network button, a
 * coin tile. A rebuild of the shadow tree must not take keyboard focus from
 * whichever of them holds it.
 */
const PICKER_FOCUS_ATTRIBUTES = [
  OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.pickerContinue,
  OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapNetworkValue,
  OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.pickerSelect,
] as const;

interface PickerFocus {
  readonly attribute: string;
  readonly value: string;
  /**
   * Which of the matching controls: the review step is drawn twice (under its
   * tile for narrow layouts, under the grid otherwise) and CSS shows one.
   */
  readonly index: number;
}

function pickerControls(root: ShadowRoot, attribute: string, value: string): Element[] {
  return [...root.querySelectorAll(`[${attribute}]`)].filter(
    (control) => control.getAttribute(attribute) === value,
  );
}

/**
 * Display-affecting snapshot fields only, so a poll that changes nothing visible skips a
 * render. Everything is keyed verbatim except `active` (already one of `invoices`),
 * `paid_at` (`status` flips whenever it appears), and each invoice's own amount/fiat
 * quote (the rendered amount rides on the snapshot itself).
 */
function checkoutSnapshotDisplayKey(snapshot: CheckoutSnapshot): string {
  const { active: _active, paid_at: _paidAt, invoices, ...display } = snapshot;
  return JSON.stringify({
    ...display,
    invoices: invoices.map(
      ({ amount_msats: _amountMsats, fiat_quote: _fiatQuote, ...invoice }) => invoice,
    ),
  });
}

/**
 * Register the OpenReceive custom elements with the browser's element
 * registry. Until this runs, `<openreceive-checkout>` and
 * `<openreceive-theme-toggle>` are unknown tags the browser renders as
 * nothing; once it runs, every such tag on the page — already in the HTML or
 * added later — upgrades into the live checkout / theme toggle. Call it once
 * from your page's JS; order relative to the markup does not matter, and
 * calling it again skips tags that are already defined.
 */
export function defineElements(options: DefineElementsOptions = {}): void {
  const registry = options.registry ?? globalThis.customElements;
  const HTMLElementCtor = globalThis.HTMLElement;
  const tagName = options.tagName ?? DEFAULT_TAG_NAME;
  const themeToggleTagName =
    options.themeToggleTagName ?? OPENRECEIVE_THEME_TOGGLE_ELEMENT_TAG_NAME;

  if (registry === undefined || HTMLElementCtor === undefined) {
    throw new Error("Custom elements are unavailable in this environment.");
  }

  class CheckoutElement extends HTMLElementCtor {
    private selection = createPaymentWizardSelection();
    private activeTutorialProviderId: string | null = null;
    private activeTutorialCopied = false;
    private activeTutorialCopyRefused = false;
    private swapOptions: readonly ElementsSwapOption[] = [];
    private swapOptionsLoaded = false;
    private selectedSwapAssetByGroup: Record<string, string> = {};
    private selectedPickerKey: string | null = null;
    /** Cancels a pending scroll to the panel a coin tile just opened. */
    private cancelPanelReveal: (() => void) | undefined;
    private selectedSwapAsset: string | null = null;
    private startedSwapInvoice: CheckoutInvoiceSnapshot | undefined;
    private latestCheckoutSnapshot: CheckoutSnapshot | undefined;
    /** Skip full shadow rebuilds when a poll returns the same payable UI. */
    private lastSnapshotDisplayKey: string | undefined;
    private dismissedSwapInvoiceId: string | null = null;
    /** Set by Start over: the fresh start must not reopen the expired attempt. */
    private ignoreResumePaymentHash = false;
    private controller: CheckoutController | undefined;
    private announcedSettledReference: string | undefined;
    /** Last applied state, used to detect countdown-only ticks (partial DOM update). */
    private lastCheckoutState: CheckoutState | undefined;
    /** Refund-address draft survives poll rebuilds of the shadow tree. */
    private refundAddressDraft = "";
    private refundAddressDraftFocused = false;
    private refundAddressDraftSelectionStart: number | null = null;
    private refundAddressDraftSelectionEnd: number | null = null;
    /** A refund review or confirmation is in flight; its button stays locked. */
    private refundSubmitting = false;
    /** Why the last refund request failed, shown under the address field. */
    private refundError: string | undefined;
    /** The step (`data-openreceive-step`) last on screen; see focusCheckoutStep. */
    private stepOnScreen: string | undefined;
    /**
     * The one live region that survives every rebuild of the shadow tree: it
     * reads swap status changes and a few countdown marks, never every tick.
     */
    private announcer: HTMLElement | undefined;
    /** The announcement waiting to be read out; see announce(). */
    private pendingAnnouncement: ReturnType<typeof setTimeout> | undefined;
    /** `attemptId|label` of the swap status last on screen. */
    private swapStatusOnScreen: string | undefined;
    /** Tutorial provider whose dialog was last focused, so re-renders don't re-steal focus. */
    private focusedTutorialProviderId: string | null = null;
    /** Undoes what `openCheckoutModal` set up for the open walkthrough. */
    private closeTutorialModal: (() => void) | undefined;
    private tutorialImagesRequested = false;
    /**
     * Create mode's whole request lifecycle — prepare-once, the deferred
     * Lightning mint, the swap start — plus the guard that keeps attributes the
     * element writes itself out of attributeChangedCallback. Every one of those
     * is a double-POST guard, which is why they live together.
     */
    private readonly session = createElementCheckoutSession({
      element: this,
      logger: options.logger,
      swapSelection: {
        started: () => this.startedSwapInvoice,
        setStarted: (invoice) => {
          this.startedSwapInvoice = invoice;
        },
        dismissedInvoiceId: () => this.dismissedSwapInvoiceId,
        setDismissedInvoiceId: (invoiceId) => {
          this.dismissedSwapInvoiceId = invoiceId;
        },
        setSelectedAsset: (payInAsset) => {
          this.selectedSwapAsset = payInAsset;
        },
      },
      isCreateMode: () => this.isCreateMode(),
      showRefundOnly: (snapshot) => {
        this.showRefundOnly(snapshot);
      },
      render: () => {
        this.render();
      },
      startCheckoutController: () => {
        this.startCheckoutController();
      },
      handleControllerSnapshot: (snapshot) => {
        this.handleControllerSnapshot(snapshot);
      },
      latestCheckoutSnapshot: () => this.latestCheckoutSnapshot,
      currentCheckoutSnapshot: () => this.currentCheckoutSnapshot(),
      currentThemeOption: () => this.currentThemeOption(),
      createMetadata: () => this.createMetadata(),
      syncResumePath: (reference) => {
        this.syncResumePath(reference);
      },
      resumePaymentHash: () => this.resumePaymentHash(),
      resumePaymentRail: () =>
        this.getAttribute("resume-payment-rail") === "lightning" ? "lightning" : "swap",
      focusLightning: () => {
        this.selection = updatePaymentWizardSelection(this.selection, {
          type: "select_method",
          method: "bitcoin",
        });
      },
      resolvePollPrefix: (reference) => this.resolvePollPrefix(reference),
      dispatchError: (error) => {
        this.dispatchError(error);
      },
    });
    /** When `theme` is unset, follow the nearest ancestor `[data-theme]` (e.g. ThemeScope). */
    private themeAncestorObserver: MutationObserver | undefined;
    /** The system colour scheme, listened to while `theme="system"`. */
    private systemThemeQuery: MediaQueryList | undefined;
    private readonly onSystemThemeChange = (): void => {
      this.render();
    };
    private observedThemeAncestor: Element | null = null;

    static get observedAttributes() {
      return [
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.reference,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.prefix,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.csrfHeader,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.invoiceId,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.invoice,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.rail,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.paymentHash,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.amountMsats,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.fiatCurrency,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.fiatValue,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.status,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.expiresAt,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.theme,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.paymentWizard,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.syncUrl,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumePathPrefix,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.routeReference,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumePaymentHash,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumePaymentRail,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.refundOnly,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumable,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.polling,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.pollIntervalMs,
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.decodeLinkUrl,
      ];
    }

    connectedCallback() {
      this.render();
      this.syncThemeAncestorObserver();
      if (this.isRefundOnly() || this.isCreateMode()) {
        this.scheduleCreate();
        return;
      }
      this.startCheckoutController();
    }

    private createScheduled = false;

    /**
     * Prepare once the caller has finished writing attributes: on the next
     * microtask, with whatever `reference` and `prefix` the element has by
     * then. A host that sets them one at a time on a connected element (the
     * Angular wrapper, DOM code that appends before it configures) used to
     * prepare under the default prefix as soon as `reference` arrived, then
     * abort that and prepare again when `prefix` followed.
     *
     * Which start runs is read then too: `refund-only` may be the last
     * attribute to arrive, and a prepare sent before it did would be the one
     * request that mode must never make.
     */
    private scheduleCreate(): void {
      if (this.createScheduled) return;
      this.createScheduled = true;
      queueMicrotask(() => {
        this.createScheduled = false;
        if (!this.isConnected) return;
        if (this.isRefundOnly()) {
          void this.session.openRefundOnly();
          return;
        }
        if (!this.isCreateMode()) return;
        void this.session.createCheckout();
      });
    }

    attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null) {
      if (this.session.applyingOwnAttributes) return;
      const identityChanged =
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.reference ||
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.prefix;
      // `refund-only` picks the start path, and in that mode
      // `resume-payment-hash` is the attempt on screen. Like the order itself
      // they are heard while detached too: what the element learned in one
      // mode, or about one attempt, must not come back on screen in another.
      const refundOnlyChanged =
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.refundOnly ||
        (name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumePaymentHash && this.isRefundOnly());
      if (!this.isConnected && !identityChanged && !refundOnlyChanged) return;
      if (oldValue === newValue) return;
      if (
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.prefix &&
        oldValue?.replace(/\/+$/, "") === newValue?.replace(/\/+$/, "")
      )
        return;
      // An identity callback that still names the order this element prepared,
      // or is preparing, changes nothing: starting over would abort that
      // prepare and send a second for the same order (#137). An upgrade, whose
      // callbacks arrive once per attribute while connected, is held off by
      // scheduleCreate instead.
      if (identityChanged && this.session.preparedCurrentKey) return;

      // The resume attributes name the attempt to reopen when the checkout
      // OPENS: the prepare reads them, and nothing reads them after. A host
      // that saves the attempt from `openreceive-state` and writes it straight
      // back used to rebuild the poll here, one more status request each time.
      // React's resume props are read the same way (CheckoutCreate's resumeRef).
      if (
        !refundOnlyChanged &&
        (name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumePaymentHash ||
          name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumePaymentRail)
      )
        return;

      // Display-only attributes (theme, the resume-path trio) never change what is
      // polled: rebuilding the controller for them fired an extra POST
      // /payments/check on every cosmetic theme flip.
      const displayOnly =
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.theme ||
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.syncUrl ||
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumePathPrefix ||
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.routeReference ||
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumable ||
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.decodeLinkUrl;
      if (displayOnly) {
        this.render();
        this.syncThemeAncestorObserver();
        return;
      }

      // Polling attributes change WHAT the controller does, in both modes: a
      // create-mode element that returned before startCheckoutController here
      // ignored polling="false" until the next snapshot re-key. `csrf-header`
      // is in the same bucket: the session reads it at call time, but the
      // controller's status fetcher captured it when it was built.
      const pollingChanged =
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.polling ||
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.pollIntervalMs ||
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.csrfHeader;
      if (pollingChanged) {
        this.render();
        this.syncThemeAncestorObserver();
        this.startCheckoutController();
        return;
      }

      const createInputChanged =
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.reference ||
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.prefix ||
        name === OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.invoice ||
        refundOnlyChanged;
      if (createInputChanged) {
        this.ignoreResumePaymentHash = false;
        this.forgetCheckout({
          clearOwnAttributes: name !== OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.invoice,
        });
      }

      if (!this.isConnected) return;
      if (this.isRefundOnly()) {
        this.render();
        this.syncThemeAncestorObserver();
        if (createInputChanged) this.scheduleCreate();
        return;
      }
      if (this.isCreateMode()) {
        this.render();
        this.syncThemeAncestorObserver();
        // Theme/status attrs must not re-prepare; only create inputs may.
        if (createInputChanged) {
          this.scheduleCreate();
        }
        return;
      }
      this.render();
      this.syncThemeAncestorObserver();
      this.startCheckoutController();
    }

    /**
     * Drop everything this element learned about the current checkout, so the
     * next create starts from the method grid. `clearOwnAttributes` also removes
     * the snapshot attributes the element wrote itself in create mode.
     */
    private forgetCheckout({ clearOwnAttributes }: { clearOwnAttributes: boolean }): void {
      const managed = this.latestCheckoutSnapshot !== undefined;
      this.stopCheckoutController();
      this.session.forgetCreateKey();
      this.latestCheckoutSnapshot = undefined;
      this.lastCheckoutState = undefined;
      this.lastSnapshotDisplayKey = undefined;
      this.startedSwapInvoice = undefined;
      this.dismissedSwapInvoiceId = null;
      this.selectedSwapAsset = null;
      this.selectedPickerKey = null;
      this.selectedSwapAssetByGroup = {};
      this.selection = createPaymentWizardSelection();
      this.swapOptions = [];
      this.swapOptionsLoaded = false;
      this.clearRefundAddressDraft();
      // The failure under the refund field was about the order being left.
      this.refundError = undefined;
      if (managed && clearOwnAttributes) {
        this.session.writeOwnAttributes(() => {
          for (const key of [
            "invoice",
            "invoiceId",
            "paymentHash",
            "rail",
            "amountMsats",
            "fiatCurrency",
            "fiatValue",
            "status",
            "expiresAt",
          ] as const) {
            this.removeAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES[key]);
          }
        });
      }
    }

    /**
     * Start over's default action: prepare the same order again, the path a
     * page reload takes. Only for a checkout this element created from its
     * `reference`; a snapshot host owns creation.
     */
    private startOver(): void {
      if (!this.isConnected || !this.session.created) return;
      this.ignoreResumePaymentHash = true;
      this.forgetCheckout({ clearOwnAttributes: true });
      this.render();
      void this.session.createCheckout();
    }

    disconnectedCallback() {
      this.cancelPanelReveal?.();
      this.cancelPanelReveal = undefined;
      this.session.dispose();
      this.stopCheckoutController();
      this.stopThemeAncestorObserver();
      this.syncSystemThemeListener();
      this.resetTutorial();
      this.closeTutorialModal?.();
      this.closeTutorialModal = undefined;
      this.focusedTutorialProviderId = null;
    }

    /**
     * The tutorial screenshots are the one image set behind a dynamic import.
     * The first tutorial open fetches them and re-renders; until then (or if
     * the chunk never arrives) the dialog draws the steps alone.
     */
    private loadTutorialImages(): void {
      if (this.tutorialImagesRequested) return;
      this.tutorialImagesRequested = true;
      loadPayTutorialImages().then(
        () => {
          if (!this.isConnected) return;
          this.render();
          // The rebuild dropped the focus the dialog took when it opened.
          this.shadowRoot
            ?.querySelector<HTMLElement>('[part="tutorial"]')
            ?.focus({ preventScroll: true });
        },
        () => undefined,
      );
    }

    private resetTutorial(): void {
      this.activeTutorialProviderId = null;
      this.activeTutorialCopied = false;
      this.activeTutorialCopyRefused = false;
    }

    // Create mode: a `reference` is set but no `invoice` snapshot is provided. The element
    // owns the whole lifecycle — it prepares the checkout against
    // `${prefix}/checkouts/prepare` (locking the amount without minting), mints a Lightning
    // invoice only when the payer picks Bitcoin, then polls status against
    // `${prefix}/payments/check` and drives swaps under the prefix.
    private isCreateMode(): boolean {
      const invoice = this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.invoice);
      const reference = this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.reference);
      return (invoice === null || invoice === "") && reference !== null && reference.length > 0;
    }

    /**
     * Refund-only mode: the element shows the refund screens of the swap
     * attempt `resume-payment-hash` names and nothing else, on an order that
     * takes no payment any more. It asks `swaps/status` alone, and while it
     * has no refund screen to show it is empty and `hidden`. In this mode the
     * element owns its `hidden` attribute.
     */
    private isRefundOnly(): boolean {
      return (
        parseBooleanAttribute(
          this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.refundOnly),
        ) === true
      );
    }

    /** Refund-only mode set `hidden`; the next ordinary render takes it off. */
    private hiddenByRefundOnly = false;

    /**
     * The attempt a refund-only element has on screen: the one it opened,
     * while its provider state is a refund to request, one on its way, or one
     * that was sent.
     */
    private refundOnlyInvoice(): CheckoutInvoiceSnapshot | undefined {
      const invoice = this.currentSwapInvoice();
      return isSwapRefundState(invoice?.swap?.provider_state) ? invoice : undefined;
    }

    /** What the one `swaps/status` request of a refund-only start found. */
    private showRefundOnly(snapshot: CheckoutSnapshot | null): void {
      if (snapshot === null) {
        this.render();
        return;
      }
      // The announcer reads a status change of the swap that is "selected".
      this.selectedSwapAsset = snapshot.active?.swap?.pay_in_asset ?? null;
      this.handleControllerSnapshot(snapshot);
      // The poll, without the status read a start usually opens with: this
      // snapshot IS that read.
      this.startCheckoutController({ reload: false });
    }

    /**
     * Refund-only mode's screen, or none. Nothing is written back onto the
     * element here but `hidden`, which says whether there is a screen.
     */
    private renderRefundOnly(focusWasInside: boolean): void {
      const invoice = this.refundOnlyInvoice();
      if (invoice === undefined) {
        // Not known yet, not owed, or not ours to show: the page looks as if
        // the element were not there.
        this.shadowRoot?.replaceChildren();
        this.setAttributeIfChanged("hidden", "");
        this.hiddenByRefundOnly = true;
        return;
      }
      const { root, inlineStyles } = this.prepareShadowRoot();
      writeShadowHtml(
        root,
        renderCheckoutRefundOnlyHtml(invoice, {
          theme: this.resolveTheme(),
          inlineStyles,
          wizard: {
            resumable: this.isResumable(),
            refundSubmitting: this.refundSubmitting,
            ...(this.refundError === undefined ? {} : { refundError: this.refundError }),
          },
        }),
      );
      this.removeAttribute("hidden");
      this.hiddenByRefundOnly = false;
      // Binds what the panel holds: the copy buttons and the refund form.
      this.bindWizard(root, "", options.logger);
      this.attachAnnouncer(root);
      this.announceSwapStatus();
      const dropped = focusWasInside && root.activeElement === null;
      this.stepOnScreen = focusCheckoutStep(
        root,
        dropped ? undefined : this.stepOnScreen,
        focusWasInside,
      );
    }

    /**
     * After each status read in refund-only mode. The read itself reached the
     * screen through the snapshot; the state is not mirrored onto attributes
     * and no event reports it, because its invoice side is closed by
     * construction and a page that reloads on `openreceive-settled` or reads
     * `openreceive-state` is listening to the order's own checkout.
     */
    private afterRefundOnlyStatus(): void {
      if (this.refundOnlyInvoice() !== undefined) return;
      // The provider took the swap out of the refund states: nothing to show,
      // and nothing more to ask.
      this.stopCheckoutController();
      this.latestCheckoutSnapshot = undefined;
      this.lastSnapshotDisplayKey = undefined;
      this.startedSwapInvoice = undefined;
      this.render();
    }

    /**
     * Create-time metadata from the JSON `metadata` attribute.
     *
     * Read lazily, at mint time — which is why `metadata` is deliberately NOT a
     * create input: a host that changes it after mount is picked up by the next
     * mint, and re-keying the prepared checkout for it would orphan the
     * prepared attempt for nothing.
     *
     * Host-authored like `poll-interval-ms`, and ruled the same way: a value
     * that is not a JSON object is a host typo and must be heard, not silently
     * dropped from the create request.
     */
    private createMetadata(): Record<string, unknown> | undefined {
      const raw = this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.metadata);
      if (raw === null || raw.length === 0) return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new TypeError(
          `metadata must be a JSON object: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new TypeError("metadata must be a JSON object");
      }
      return parsed as Record<string, unknown>;
    }

    /**
     * Whether a payer who closes this tab has a URL to come back to. Only
     * `sync-url` puts one there — the refund screen's copy has to say the true
     * thing either way, so this is read rather than assumed.
     */
    private isResumable(): boolean {
      // Explicit wins — only the host knows about a per-order route of its own.
      // Otherwise infer it: `sync-url` puts the reference in the URL, and
      // `route-reference` says the app router already did.
      const declared = parseBooleanAttribute(
        this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumable),
      );
      if (declared !== undefined) return declared;
      // A refund-only checkout is printed on the order's own page, which is
      // there tomorrow: that page is the address to return to.
      if (this.isRefundOnly()) return true;
      const routeReference = this.getAttribute(
        OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.routeReference,
      );
      if (routeReference !== null && routeReference.length > 0) return true;
      return (
        parseBooleanAttribute(
          this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.syncUrl),
        ) === true
      );
    }

    /**
     * The swap attempt this order already has in flight, if the host named one.
     *
     * Read from the attribute at prepare time rather than captured at
     * construction, so a host may set it any time before the prepare runs and
     * a new order opens on the current value. Changing it on an open checkout
     * restarts nothing (see attributeChangedCallback), as in React.
     */
    private resumePaymentHash(): string | undefined {
      if (this.ignoreResumePaymentHash) return undefined;
      const value = this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumePaymentHash);
      return value === null || value.length === 0 ? undefined : value;
    }

    /** Order data belongs to the host; this only performs optional History API sync. */
    private syncResumePath(reference: string): void {
      const syncUrl =
        parseBooleanAttribute(
          this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.syncUrl),
        ) === true;
      if (syncUrl) {
        const resumePathPrefix =
          this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.resumePathPrefix) ??
          "/checkout";
        const routeReference =
          this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.routeReference) ?? undefined;
        enterCheckoutResumePath(reference, {
          pathPrefix: resumePathPrefix,
          ...(routeReference === undefined || routeReference.length === 0
            ? {}
            : { routeReference }),
        });
      }
    }

    private handleControllerSnapshot(snapshot: CheckoutSnapshot): void {
      this.latestCheckoutSnapshot = snapshot;
      // Payable assets ride on the order object itself (payment_methods).
      // Undefined means status has not returned yet (catalog may still be warming).
      if (snapshot.payment_methods !== undefined) {
        this.swapOptions = snapshot.payment_methods;
        this.swapOptionsLoaded = true;
      }
      const swapInvoice = snapshot.invoices.find(
        (invoice) => invoice.rail === "swap" && invoice.swap !== undefined,
      );
      // The snapshot is the fresher copy of an attempt this element started;
      // the staged refund address it may be missing was already folded back in
      // by the controller, so there is nothing to re-apply here.
      if (swapInvoice !== undefined) {
        this.startedSwapInvoice = swapInvoice;
      }
      const displayKey = checkoutSnapshotDisplayKey(snapshot);
      if (this.lastSnapshotDisplayKey === displayKey) return;
      this.lastSnapshotDisplayKey = displayKey;
      this.render();
    }

    render() {
      this.captureRefundAddressDraft();
      const pickerFocus = this.capturePickerFocus();
      const focusWasInside = (this.shadowRoot?.activeElement ?? null) !== null;
      if (this.isRefundOnly()) {
        this.renderRefundOnly(focusWasInside);
        return;
      }
      if (this.hiddenByRefundOnly) {
        // The mode that hid the element is over; the checkout it becomes shows.
        this.hiddenByRefundOnly = false;
        this.removeAttribute("hidden");
      }
      const invoiceAttr = this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.invoice);
      const deferredReady =
        this.isCreateMode() &&
        this.latestCheckoutSnapshot !== undefined &&
        (invoiceAttr === null || invoiceAttr === "");
      if ((invoiceAttr === null || invoiceAttr === "") && !deferredReady) {
        if (this.isCreateMode()) {
          const { root, inlineStyles } = this.prepareShadowRoot();
          if (this.session.createError !== undefined) {
            writeShadowHtml(
              root,
              renderCheckoutCreateErrorHtml(this.session.createError, {
                theme: this.resolveTheme(),
                inlineStyles,
              }),
            );
            root
              .querySelector('[part="retry"]')
              ?.addEventListener("click", () => this.session.retryCreateCheckout());
            return;
          }
          writeShadowHtml(
            root,
            renderCheckoutCreatingHtml({ theme: this.resolveTheme(), inlineStyles }),
          );
          return;
        }
        // Nothing to show yet: clear the rendered checkout, which lives in the
        // shadow root. The light DOM belongs to the host (slot="order"
        // content); a wrapper that inserts the element before setting its
        // attributes (Angular) would otherwise lose that content here.
        this.shadowRoot?.replaceChildren();
        return;
      }

      const invoiceId = parseElementInvoiceId(
        this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.invoiceId),
      );

      const invoice = invoiceAttr ?? "";
      const lightningRequested =
        !this.isCreateMode() || this.session.lightningRequested || invoice.length > 0;
      const decodeLinkUrl =
        this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.decodeLinkUrl) ?? undefined;
      // The shared session quotes before it starts, so an out-of-range amount
      // arrives here as an unavailable quote — the same pane React shows.
      const selectedQuote =
        this.selectedSwapAsset === null
          ? undefined
          : this.session.swapQuotes[this.selectedSwapAsset];
      const unavailableSwapQuote = selectedQuote?.available === false ? selectedQuote : undefined;
      const { root, inlineStyles } = this.prepareShadowRoot();
      const html = renderCheckoutHtml({
        inlineStyles,
        ...(decodeLinkUrl === undefined ? {} : { decodeLinkUrl }),
        invoice_id: invoiceId,
        invoice,
        rail: parseElementRail(this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.rail)),
        payment_hash:
          this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.paymentHash) ?? undefined,
        amount_msats: readElementAmountMsats(this),
        fiat_quote: readElementFiatQuote(this),
        status: parseElementStatus(
          this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.status),
        ),
        expires_at: readElementExpiresAt(this),
        // Host-owned order context, straight off the polled snapshot: the
        // element has no attribute for it because the payer must never be able
        // to write the copy next to the amount.
        ...(this.latestCheckoutSnapshot?.description === undefined
          ? {}
          : { description: this.latestCheckoutSnapshot.description }),
        theme: this.resolveTheme(),
        payment_wizard: parseBooleanAttribute(
          this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.paymentWizard),
        ),
        lightningRequested: this.session.mintingLightning ? false : lightningRequested,
        mintingLightning: this.session.mintingLightning,
        wizard: {
          selectedMethod: this.selection.selectedMethod,
          selectedBitcoinRoute: this.selection.selectedBitcoinRoute,
          swapOptions: this.swapOptions,
          // The list of coins arrives with a status read. `polling="false"`
          // makes none, so there the spinner would never end.
          currenciesLoading:
            !this.swapOptionsLoaded &&
            parseBooleanAttribute(
              this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.polling),
            ) !== false,
          selectedSwapAssetByGroup: this.selectedSwapAssetByGroup,
          selectedPickerKey: this.selectedPickerKey,
          startingSwapAsset: this.session.startingSwapAsset,
          swapQuotes: this.session.swapQuotes,
          quotingSwapAsset: this.session.quotingSwapAsset,
          selectedSwapAsset: this.selectedSwapAsset,
          resumable: this.isResumable(),
          ...(this.latestCheckoutSnapshot?.amount_msats === undefined
            ? {}
            : { amountMsats: this.latestCheckoutSnapshot.amount_msats }),
          ...(this.latestCheckoutSnapshot?.fiat === undefined
            ? {}
            : { fiat: this.latestCheckoutSnapshot.fiat }),
          ...(this.latestCheckoutSnapshot?.reference === undefined
            ? {}
            : { reference: this.latestCheckoutSnapshot.reference }),
          ...(this.latestCheckoutSnapshot?.checkout_id === undefined
            ? {}
            : { checkoutId: this.latestCheckoutSnapshot.checkout_id }),
          lightningInvoice: invoice,
          ...(decodeLinkUrl === undefined ? {} : { decodeLinkUrl }),
          ...(this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.paymentHash) === null
            ? {}
            : {
                paymentHash:
                  this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.paymentHash) ??
                  undefined,
              }),
          swapInvoice: this.currentSwapInvoice(),
          activeTutorialProviderId: this.activeTutorialProviderId,
          activeTutorialCopied: this.activeTutorialCopied,
          activeTutorialCopyRefused: this.activeTutorialCopyRefused,
          ...(this.session.swapStartError === undefined
            ? {}
            : { swapStartError: this.session.swapStartError }),
          ...(unavailableSwapQuote === undefined ? {} : { unavailableSwapQuote }),
          ...(this.latestCheckoutSnapshot === undefined
            ? {}
            : { swapLimitContext: this.latestCheckoutSnapshot }),
          ...(this.session.wizardError === undefined
            ? {}
            : { wizardError: this.session.wizardError }),
          refundSubmitting: this.refundSubmitting,
          ...(this.refundError === undefined ? {} : { refundError: this.refundError }),
        },
        ...(this.lastCheckoutState === undefined ? {} : { liveState: this.lastCheckoutState }),
      });
      writeShadowHtml(root, html);

      const copyButton = root.querySelector(OPENRECEIVE_CHECKOUT_ELEMENT_PART_SELECTORS.copy);
      if (invoice.length > 0) {
        copyButton?.addEventListener("click", () => {
          void (this.controller?.copyInvoice() ?? copyInvoice({ invoice, logger: options.logger }))
            .then(() => {
              showElementCopyFeedback(copyButton);
              this.dispatchEvent(
                createCheckoutActionEvent(OPENRECEIVE_CHECKOUT_ELEMENT_EVENTS.copy),
              );
            })
            .catch((error) => {
              // Said on the button too: a click that changes nothing reads as
              // a copy that worked.
              showElementCopyFeedback(copyButton, checkoutLabels.copyFailed);
              this.dispatchError(error);
            });
        });
      }

      root
        .querySelector(OPENRECEIVE_CHECKOUT_ELEMENT_PART_SELECTORS.startOver)
        ?.addEventListener("click", () => {
          // A payer back at an expired QR must not be stuck: unless a host
          // listener calls preventDefault(), the element starts over itself.
          const proceed = this.dispatchEvent(
            createCheckoutActionEvent(OPENRECEIVE_CHECKOUT_ELEMENT_EVENTS.startOver),
          );
          if (proceed) this.startOver();
        });

      const qrTarget = root.querySelector(OPENRECEIVE_CHECKOUT_DATA_SELECTORS.qr);
      if (qrTarget !== null && invoice.length > 0) {
        void createQrSvg(invoice, {
          encoder: options.qrEncoder,
          width: 256,
        })
          .then((svg) => {
            // Write to the node this render created, and only while it is still
            // the current invoice: re-querying at resolve time let a slow encode
            // paint an old invoice's QR over a newer one.
            if (this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.invoice) !== invoice) {
              return;
            }
            qrTarget.innerHTML = svg;
          })
          .catch((error) => this.dispatchError(error));
      }

      this.bindWizard(root, invoice, options.logger);
      this.restorePickerFocus(root, pickerFocus);
      this.renderSwapQrCodes(root);
      this.attachAnnouncer(root);
      this.announceSwapStatus();
      // A new step takes focus when the payer was working in the checkout; the
      // open walkthrough keeps it. Focus a rebuild dropped lands on the step
      // too, rather than at the top of the page.
      if (this.activeTutorialProviderId === null) {
        const dropped = focusWasInside && root.activeElement === null;
        this.stepOnScreen = focusCheckoutStep(
          root,
          dropped ? undefined : this.stepOnScreen,
          focusWasInside,
        );
      }
    }

    private attachAnnouncer(root: ShadowRoot): void {
      if (this.announcer === undefined) {
        const node = root.ownerDocument.createElement("span");
        node.setAttribute("part", "announcer");
        node.className = orClasses.srOnly;
        node.setAttribute("role", "status");
        node.setAttribute("aria-live", "polite");
        node.setAttribute("aria-atomic", "true");
        this.announcer = node;
      }
      root.append(this.announcer);
    }

    /**
     * Read `text` out once, politely. Cleared first so a repeat is read again.
     * One announcement waits at a time and the latest wins: a swap that settles
     * asked for "Payment complete" and "Payment received" in the same moment.
     */
    private announce(text: string): void {
      const node = this.announcer;
      if (node === undefined) return;
      node.textContent = "";
      globalThis.clearTimeout(this.pendingAnnouncement);
      this.pendingAnnouncement = globalThis.setTimeout(() => {
        this.pendingAnnouncement = undefined;
        if (this.announcer === node) node.textContent = text;
      }, 100);
    }

    /** A swap that moved on (waiting, confirming, converting…) is read out. */
    private announceSwapStatus(): void {
      const swapInvoice = this.selectedSwapAsset === null ? undefined : this.currentSwapInvoice();
      const display =
        swapInvoice === undefined
          ? undefined
          : createSwapDisplayModel(swapInvoice, { resumable: this.isResumable() });
      const previous = this.swapStatusOnScreen;
      this.swapStatusOnScreen =
        display === undefined ? undefined : `${display.attemptId}|${display.providerStateLabel}`;
      if (
        display === undefined ||
        previous === undefined ||
        previous === this.swapStatusOnScreen ||
        !previous.startsWith(`${display.attemptId}|`)
      ) {
        return;
      }
      this.announce(display.providerStateLabel);
    }

    /**
     * The picker control that holds keyboard focus, so the rebuilt shadow tree
     * can hand it back. The review step re-renders when its quote lands; a
     * payer who had tabbed to Continue by then would otherwise be dropped back
     * at the top of the page with the amount newly on screen.
     */
    private capturePickerFocus(): PickerFocus | undefined {
      const root = this.shadowRoot;
      const active = root?.activeElement;
      if (root === null || active === null || active === undefined) return undefined;
      for (const attribute of PICKER_FOCUS_ATTRIBUTES) {
        const value = active.getAttribute(attribute);
        if (value === null) continue;
        return { attribute, value, index: pickerControls(root, attribute, value).indexOf(active) };
      }
      return undefined;
    }

    private restorePickerFocus(root: ShadowRoot, focus: PickerFocus | undefined): void {
      if (focus === undefined) return;
      const controls = pickerControls(root, focus.attribute, focus.value);
      const control = controls[focus.index] ?? controls[0];
      if (!(control instanceof HTMLButtonElement) || control.disabled) return;
      control.focus({ preventScroll: true });
    }

    /**
     * Shadow root plus the shared compiled stylesheet. `inlineStyles` is true only
     * where constructable stylesheets are unavailable and the markup must carry a
     * `<style>` of its own.
     */
    private prepareShadowRoot(): { root: ShadowRoot; inlineStyles: boolean } {
      const root = this.shadowRoot ?? this.attachShadow({ mode: "open" });
      return { root, inlineStyles: !adoptCheckoutStyles(root) };
    }

    private captureRefundAddressDraft(): void {
      const root = this.shadowRoot;
      if (root === null) return;
      const input = root.querySelector(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapRefundAddress);
      if (!(input instanceof HTMLInputElement) || input.type === "hidden") return;
      this.refundAddressDraft = input.value;
      this.refundAddressDraftFocused = root.activeElement === input;
      this.refundAddressDraftSelectionStart = input.selectionStart;
      this.refundAddressDraftSelectionEnd = input.selectionEnd;
    }

    private clearRefundAddressDraft(): void {
      this.refundAddressDraft = "";
      this.refundAddressDraftFocused = false;
      this.refundAddressDraftSelectionStart = null;
      this.refundAddressDraftSelectionEnd = null;
      // The field still on screen would hand its text straight back: the next
      // render reads the draft from it before it rebuilds.
      const input = this.shadowRoot?.querySelector(
        OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapRefundAddress,
      );
      if (input instanceof HTMLInputElement && input.type !== "hidden") input.value = "";
    }

    private startCheckoutController(start: { readonly reload?: boolean } = {}): void {
      // Refund-only mode polls the attempt it opened and never an invoice the
      // attributes describe.
      const refundOnly = this.isRefundOnly();
      const attributeSnapshot = refundOnly ? undefined : this.currentCheckoutSnapshot();
      const latest = this.latestCheckoutSnapshot;
      // After a swap starts, the merged snapshot (swap active) must drive
      // polling — the attribute snapshot still describes the pre-swap
      // Lightning attempt.
      const chosen = latest?.active?.rail === "swap" ? latest : (attributeSnapshot ?? latest);
      // The element has no `description` attribute on purpose, so the snapshot
      // rebuilt from attributes after the mint cannot carry the host's order
      // copy. Hand it back to the controller here, or the restart blanks it.
      const snapshot =
        chosen !== undefined &&
        chosen.description === undefined &&
        latest?.description !== undefined &&
        latest.reference === chosen.reference
          ? { ...chosen, description: latest.description }
          : chosen;
      const prefix = this.resolvePollPrefix(snapshot?.reference);
      if (snapshot === undefined) {
        this.stopCheckoutController();
        return;
      }

      // `polling="false"` renders the snapshot (countdown included) without ever
      // POSTing /payments/check, matching React's `polling` prop.
      const polling =
        parseBooleanAttribute(
          this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.polling),
        ) !== false;
      // The one attribute still read STRICTLY, and the only one left that may
      // be: `createCheckoutElementAttributes` writes it from its caller's own
      // `options.pollIntervalMs` and never from a server field, so a value that
      // is not a poll interval is a host typo and must be heard. See
      // `readElementNumberAttribute` in ./dom-helpers.ts for the per-attribute
      // ruling.
      const pollIntervalMs = parseOptionalInteger(
        this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.pollIntervalMs),
        { label: "poll-interval-ms" },
      );
      const csrfHeader = this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.csrfHeader);
      // Each refund-only poll is answered from the swap provider, so that mode
      // asks less often unless the host set a pace of its own.
      const intervalMs =
        pollIntervalMs ?? (refundOnly ? OPENRECEIVE_REFUND_ONLY_POLL_INTERVAL_MS : undefined);
      this.stopCheckoutController();
      const controller = createCheckoutController({
        snapshot,
        ...(prefix === undefined ? {} : { prefix }),
        ...(csrfHeader === null || csrfHeader.length === 0 ? {} : { csrfHeader }),
        polling,
        ...(intervalMs === undefined ? {} : { pollIntervalMs: intervalMs }),
        logger: options.logger,
        onError: (error) => this.dispatchError(error),
        onState: (nextState) => {
          if (refundOnly) this.afterRefundOnlyStatus();
          else this.applyCheckoutState(nextState);
        },
        onSnapshot: (snapshot) => this.handleControllerSnapshot(snapshot),
      });
      this.controller = controller;
      controller.start();
      if (start.reload === false || this.controller !== controller) return;
      // The controller reports a failed reload through `onError` above; this
      // catch only keeps the rejection handled. Dispatching here as well sent
      // two `openreceive-error` events for one failed request.
      void controller.reloadState().catch(() => undefined);
    }

    private stopCheckoutController(): void {
      this.controller?.stop();
      this.controller = undefined;
    }

    /**
     * The mount every server route is derived from, matching React snapshot
     * mode: the `prefix` attribute, default `/openreceive`. Answers `undefined`
     * when there is no order to act on — nothing to poll, nothing to swap.
     */
    private resolvePollPrefix(reference?: string): string | undefined {
      const id = reference ?? this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.reference);
      if (id === null || id === undefined || id.length === 0) return undefined;
      return (
        this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.prefix) ??
        OPENRECEIVE_DEFAULT_PREFIX
      );
    }

    private currentCheckoutSnapshot(): CheckoutSnapshot | undefined {
      const reference = this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.reference);
      const invoiceId = parseElementInvoiceId(
        this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.invoiceId),
      );
      const invoice = this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.invoice);
      // The same create-mode discriminator render() applies: with no invoice-id
      // there is no attempt to build a snapshot from, and undefined simply
      // leaves the poll controller with nothing to poll.
      if (invoiceId === undefined || invoice === null) return undefined;
      const amountMsats = readElementAmountMsats(this);
      const expiresAt = readElementExpiresAt(this);
      const fiatQuote = readElementFiatQuote(this);
      const paymentHash = this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.paymentHash);
      // The ONLY path from raw HTML attributes to a snapshot (declarative / SSR
      // usage). The attributes describe one attempt; the checkout around it is
      // invented by createCheckoutSnapshotFromInvoice.
      return createCheckoutSnapshotFromInvoice(
        {
          invoice_id: invoiceId,
          invoice,
          rail: parseElementRail(this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.rail)),
          ...(paymentHash === null ? {} : { payment_hash: paymentHash }),
          ...(amountMsats === undefined ? {} : { amount_msats: amountMsats }),
          ...(fiatQuote === undefined ? {} : { fiat_quote: fiatQuote }),
          transaction_state: transactionStateFromStatus(
            parseElementStatus(this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.status)) ??
              "pending",
          ),
          ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
        },
        { ...(reference === null ? {} : { reference: reference }) },
      );
    }

    private applyCheckoutState(state: CheckoutState): void {
      const previous = this.lastCheckoutState;
      this.lastCheckoutState = state;
      // These mirror the controller's state back onto the element. Left
      // unsuppressed, every real transition re-entered attributeChangedCallback
      // and rebuilt the shadow tree, replaced the controller, and fired another
      // POST /payments/check for a change that had just arrived from one.
      this.session.writeOwnAttributes(() => {
        this.setAttributeIfChanged(
          OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.status,
          deriveStatus(state),
        );
        if (state.expires_at !== undefined) {
          this.setAttributeIfChanged(
            OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.expiresAt,
            String(state.expires_at),
          );
        }
      });
      // A countdown tick only moves the remaining-time text. Rebuilding the
      // whole shadow DOM every second destroyed focus, collapsed open
      // pickers, wiped "Copied!" feedback, and re-encoded the QR — so ticks
      // patch the countdown text nodes in place instead.
      if (previous !== undefined && this.isCountdownOnlyTick(previous, state)) {
        this.updateCountdownText(state);
      } else {
        this.render();
      }
      this.announcePaymentStatus(previous, state);
      this.dispatchEvent(
        createCheckoutStateEvent(OPENRECEIVE_CHECKOUT_ELEMENT_EVENTS.state, state),
      );
      if (state.settled && state.reference !== this.announcedSettledReference) {
        this.announcedSettledReference = state.reference;
        this.dispatchEvent(
          createCheckoutStateEvent(OPENRECEIVE_CHECKOUT_ELEMENT_EVENTS.settled, state),
        );
      }
    }

    /**
     * "Payment received", "Invoice expired" and "Invoice no longer valid" are
     * read out when the checkout gets there. The status region is rebuilt
     * with the screen, and a live region that arrives already filled is not
     * read: a payer whose focus was elsewhere on the page heard nothing.
     */
    private announcePaymentStatus(previous: CheckoutState | undefined, state: CheckoutState): void {
      if (previous === undefined) return;
      const status = createCheckoutStatusModel(state);
      if (status.phase !== "settled" && status.phase !== "expired" && status.phase !== "failed") {
        return;
      }
      if (createCheckoutStatusModel(previous).phase === status.phase) return;
      // Only what the screen says: a focused swap panel has its own words.
      const shown = [...(this.shadowRoot?.querySelectorAll('[part="status"] strong') ?? [])];
      if (shown.some((title) => title.textContent === status.title)) this.announce(status.title);
    }

    private isCountdownOnlyTick(previous: CheckoutState, next: CheckoutState): boolean {
      return (
        previous.checkout_id === next.checkout_id &&
        previous.invoice_id === next.invoice_id &&
        previous.invoice === next.invoice &&
        previous.rail === next.rail &&
        previous.payment_hash === next.payment_hash &&
        previous.transaction_state === next.transaction_state &&
        previous.workflow_state === next.workflow_state &&
        previous.phase === next.phase &&
        previous.settled === next.settled &&
        previous.terminal === next.terminal &&
        previous.paid === next.paid &&
        previous.expires_at === next.expires_at &&
        previous.swap?.provider_state === next.swap?.provider_state &&
        previous.swap?.attention_reason === next.swap?.attention_reason
      );
    }

    /** Patch the countdown text nodes without rebuilding the shadow DOM. */
    private updateCountdownText(state: CheckoutState): void {
      const root = this.shadowRoot;
      if (root === null) return;
      const model = createCheckoutStatusModel(state);
      const countdown = root.querySelector('[part="countdown"] strong');
      if (countdown !== null && model.countdownLabel !== undefined) {
        countdown.textContent = model.countdownLabel;
        if (countdownAnnouncementDue(model.expires_in_seconds ?? 0)) {
          this.announce(`${model.countdownPrefix} ${model.countdownLabel}`);
        }
      }
      const swapInvoice = this.currentSwapInvoice();
      if (swapInvoice !== undefined) {
        const display = createSwapDisplayModel(swapInvoice, { resumable: this.isResumable() });
        const swapCountdown = root.querySelector('[part="swap-countdown"]');
        if (swapCountdown !== null && display !== undefined) {
          swapCountdown.textContent = display.countdownLabel;
          if (countdownAnnouncementDue(display.expiresInSeconds)) {
            this.announce(`${checkoutLabels.swapCountdownPrefix} ${display.countdownLabel}`);
          }
        }
      }
    }

    private setAttributeIfChanged(name: string, value: string): void {
      if (this.getAttribute(name) !== value) this.setAttribute(name, value);
    }

    private bindWizard(
      root: ShadowRoot,
      invoice: string,
      logger: BrowserLoggerOption | undefined,
    ): void {
      root.querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.method).forEach((button) => {
        button.addEventListener("click", () => {
          if (button.hasAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.pickerContinue)) return;
          if (button.hasAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.pickerSelect)) return;
          const method = parsePaymentMethod(
            button.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.method),
          );
          if (method === null) return;
          this.selectedPickerKey = null;
          this.selection = updatePaymentWizardSelection(this.selection, {
            type: "select_method",
            method,
          });
          if (method === "bitcoin") {
            void this.session.ensureLightning();
          }
          this.render();
        });
      });

      root.querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.pickerSelect).forEach((button) => {
        button.addEventListener("click", () => {
          if (!(button instanceof HTMLButtonElement) || button.disabled) return;
          const key = button.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.pickerSelect);
          if (key === null || key.length === 0) return;
          // One resolver decides what a tile click MEANS, so the "ask the
          // network question only when it is a real question" rule is not
          // re-derived here: a single-network group comes back as review_swap
          // and a multi-network one as choose_network. Neither starts a swap.
          const selection = resolveWizardSelection({
            pickerKey: key,
            previousKey: this.selectedPickerKey,
            entries: buildMethodGridEntries(paymentMethods, this.swapOptions),
            selectedAssetByGroup: this.selectedSwapAssetByGroup,
          });
          if (selection.kind === "none") return;
          if (selection.kind === "select_method") {
            const method = parsePaymentMethod(selection.methodId);
            if (method === null) return;
            this.selectedPickerKey = null;
            this.selection = updatePaymentWizardSelection(this.selection, {
              type: "select_method",
              method,
            });
            if (method === "bitcoin") {
              void this.session.ensureLightning();
            }
            this.render();
            return;
          }
          this.selectedPickerKey = key;
          this.selectedSwapAssetByGroup = selection.selectedAssetByGroup;
          // Price first: the tile only opens the review step. When the asset
          // on review is already known (a one-network coin, or a network
          // carried over) ask what it costs, which opens no provider order.
          // The swap itself starts on Continue.
          if (selection.payInAsset !== undefined) {
            void this.session.quoteSwap(selection.payInAsset);
          }
          this.render();
          // The panel opens under the grid, which on a short window is below
          // the fold: bring it up, unless the payer can already see it all.
          this.cancelPanelReveal?.();
          this.cancelPanelReveal = revealOpenedPanel(root, selection.panelId);
        });
      });

      root
        .querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.pickerContinue)
        .forEach((button) => {
          button.addEventListener("click", () => {
            if (!(button instanceof HTMLButtonElement) || button.disabled) return;
            const method = parsePaymentMethod(
              button.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.method),
            );
            if (method !== null) {
              this.selection = updatePaymentWizardSelection(this.selection, {
                type: "select_method",
                method,
              });
              this.render();
              return;
            }
            const payInAsset = button.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapStart);
            if (payInAsset === null) return;
            markElementConfirmButtonBusy(button);
            void this.session.startSwap(payInAsset);
          });
        });

      root.querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.breadcrumb).forEach((button) => {
        button.addEventListener("click", () => {
          const target = button.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.breadcrumb);
          if (target === "swap-asset") {
            this.session.clearSwapStartError();
            this.selectedSwapAsset = null;
            this.selectedPickerKey = null;
            this.selectedSwapAssetByGroup = {};
            this.render();
            return;
          }
          if (target === "method") {
            this.selection = updatePaymentWizardSelection(this.selection, {
              type: "change_method",
            });
            this.render();
            return;
          }
          if (target === "route") {
            this.selection = updatePaymentWizardSelection(this.selection, {
              type: "change_route",
            });
            this.render();
          }
        });
      });

      root.querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.route).forEach((button) => {
        button.addEventListener("click", () => {
          const route = button.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.route);
          if (route === null) return;
          this.selection = updatePaymentWizardSelection(this.selection, {
            type: "select_route",
            route,
          });
          this.render();
        });
      });

      root.querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapStart).forEach((button) => {
        button.addEventListener("click", () => {
          if (button.hasAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.pickerContinue)) return;
          const payInAsset = button.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapStart);
          if (payInAsset === null) return;
          if (button instanceof HTMLButtonElement) markElementConfirmButtonBusy(button);
          void this.session.startSwap(payInAsset);
        });
      });

      root
        .querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapNetworkValue)
        .forEach((button) => {
          button.addEventListener("click", () => {
            if (!(button instanceof HTMLButtonElement) || button.disabled) return;
            const groupKey = button.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapNetwork);
            const payInAsset = button.getAttribute(
              OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapNetworkValue,
            );
            if (groupKey === null || groupKey.length === 0 || payInAsset === null) return;
            const details = button.closest("details");
            if (details instanceof HTMLDetailsElement) details.open = false;
            this.selectedSwapAssetByGroup = {
              ...this.selectedSwapAssetByGroup,
              [groupKey]: payInAsset,
            };
            // The chosen network is now the asset on review: show its amount
            // beside Continue. A quote, never a start.
            void this.session.quoteSwap(payInAsset);
            this.render();
          });
        });

      root
        .querySelector(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapBack)
        ?.addEventListener("click", () => {
          const current = this.currentSwapInvoice();
          this.session.clearSwapStartError();
          this.dismissedSwapInvoiceId = current?.invoice_id ?? null;
          this.selectedSwapAsset = null;
          this.selectedPickerKey = null;
          this.selectedSwapAssetByGroup = {};
          this.clearRefundAddressDraft();
          // Leaving the swap for Lightning is the one exit that is not a
          // submitted refund, so the staged address goes with it.
          this.controller?.clearSwapRefundStaging();
          // The payer asked for Lightning, so the invoice is what comes up
          // next. Without the method chosen the mint ran behind the method
          // list and the invoice it made was never shown.
          this.selection = updatePaymentWizardSelection(this.selection, {
            type: "select_method",
            method: "bitcoin",
          });
          void this.session.ensureLightning();
          this.render();
        });

      wireSwapSelectAllInputs(root);
      root.querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapCopy).forEach((button) => {
        button.addEventListener("click", () => {
          const value = button.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapCopy);
          if (value === null) return;
          void copyTextToClipboard(value)
            .then(() => showElementCopyFeedback(button))
            .catch((error) => this.dispatchError(error));
        });
      });

      root.querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapRefundForm).forEach((form) => {
        const input = form.querySelector(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapRefundAddress);
        const errorEl = form.querySelector(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapRefundError);
        const submitButton = form.querySelector('button[type="submit"]');
        // The confirm step holds the reviewed address in the field's own
        // value attribute; an address edited away from it is reviewed again.
        const staged =
          form.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundConfirm) === "true" &&
          input instanceof HTMLInputElement
            ? input.defaultValue.trim()
            : undefined;
        const confirming = () =>
          staged !== undefined &&
          input instanceof HTMLInputElement &&
          input.value.trim() === staged;
        const syncSubmitLabel = () => {
          if (!(submitButton instanceof HTMLButtonElement) || this.refundSubmitting) return;
          submitButton.textContent = confirming()
            ? checkoutLabels.confirmRefund
            : checkoutLabels.reviewRefundAddress;
        };
        const payInAsset =
          form.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundPayInAsset) ?? "";
        const networkLabel =
          form.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundNetworkLabel) ??
          "refund";
        const setRefundAddressError = (message: string | undefined) => {
          if (input instanceof HTMLInputElement) {
            input.className =
              message === undefined ? orClasses.swapRefundInput : orClasses.swapRefundInputInvalid;
            if (message === undefined) input.removeAttribute("aria-invalid");
            else input.setAttribute("aria-invalid", "true");
          }
          if (errorEl instanceof HTMLElement) {
            if (message === undefined) {
              errorEl.textContent = "";
              errorEl.hidden = true;
            } else {
              errorEl.textContent = message;
              errorEl.hidden = false;
            }
          }
        };
        const validateRefundAddress = (address: string, showEmpty: boolean): string | undefined => {
          if (address.length === 0 && !showEmpty) return undefined;
          return getSwapRefundFormError(payInAsset, address, networkLabel);
        };
        if (input instanceof HTMLInputElement && input.type !== "hidden") {
          if (this.refundAddressDraft.length > 0) {
            input.value = this.refundAddressDraft;
          }
          input.addEventListener("input", () => {
            this.refundAddressDraft = input.value;
            this.refundError = undefined;
            syncSubmitLabel();
            const address = input.value.trim();
            if (address.length === 0) {
              setRefundAddressError(undefined);
              return;
            }
            setRefundAddressError(validateRefundAddress(address, false));
          });
          input.addEventListener("blur", () => {
            const address = input.value.trim();
            if (address.length === 0) return;
            setRefundAddressError(validateRefundAddress(address, false));
          });
          if (this.refundAddressDraftFocused) {
            input.focus();
            const start = this.refundAddressDraftSelectionStart ?? input.value.length;
            const end = this.refundAddressDraftSelectionEnd ?? input.value.length;
            input.setSelectionRange(start, end);
          }
          syncSubmitLabel();
          const restoredError =
            this.refundError ?? validateRefundAddress(input.value.trim(), false);
          if (restoredError !== undefined) setRefundAddressError(restoredError);
        }
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          // One request at a time: Enter pressed twice, or a second click
          // before the first answer, must not post the refund twice.
          if (this.refundSubmitting) return;
          const attemptId = form.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundForm);
          const refundAllowed =
            form.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapRefundAllowed) === "true";
          const confirm = confirming();
          const refundAddress = input instanceof HTMLInputElement ? input.value.trim() : "";
          if (attemptId === null || !refundAllowed) return;
          const error = validateRefundAddress(refundAddress, true);
          if (error !== undefined) {
            setRefundAddressError(error);
            return;
          }
          setRefundAddressError(undefined);
          void this.refundSwap(attemptId, refundAddress, confirm);
        });
      });

      const copyTutorialInvoice = async (providerId: string): Promise<void> => {
        try {
          await copyInvoice({ invoice, logger });
        } catch {
          // Not an error for the host: the payer goes on, copying by hand.
          if (this.activeTutorialProviderId !== providerId) return;
          this.activeTutorialCopyRefused = true;
          this.render();
          const field = this.shadowRoot?.querySelector<HTMLInputElement>(
            '[part="tutorial-invoice"]',
          );
          field?.focus();
          field?.select();
          return;
        }
        this.dispatchEvent(createCheckoutProviderCopyEvent(providerId));
        this.dispatchEvent(createCheckoutActionEvent(OPENRECEIVE_CHECKOUT_ELEMENT_EVENTS.copy));
        if (this.activeTutorialProviderId !== providerId) return;
        this.activeTutorialCopied = true;
        this.render();
        // The rebuild dropped the dialog's focus.
        this.shadowRoot
          ?.querySelector<HTMLElement>('[part="tutorial"]')
          ?.focus({ preventScroll: true });
      };

      root
        .querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.providerTutorial)
        .forEach((button) => {
          button.addEventListener("click", () => {
            const providerId = button.getAttribute(
              OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.providerTutorial,
            );
            if (providerId === null) return;
            if (providerId === "") {
              this.resetTutorial();
              this.render();
              return;
            }
            this.activeTutorialProviderId = providerId;
            this.activeTutorialCopied = false;
            this.activeTutorialCopyRefused = false;
            this.loadTutorialImages();
            this.render();
          });
        });

      root.querySelector('[part="tutorial-copy"]')?.addEventListener("click", () => {
        if (this.activeTutorialProviderId === null) return;
        copyTutorialInvoice(this.activeTutorialProviderId).catch((error) =>
          this.dispatchError(error),
        );
      });

      const tutorial = root.querySelector('[part="tutorial"]');
      tutorial?.addEventListener("click", (event) => {
        if (event.target !== event.currentTarget) return;
        this.resetTutorial();
        this.render();
      });
      tutorial?.addEventListener("keydown", (event) => {
        if (!(event instanceof KeyboardEvent)) return;
        if (event.key !== "Escape" || this.activeTutorialProviderId === null) return;
        this.resetTutorial();
        this.render();
      });
      // Focus the tutorial dialog only when it OPENS. Focusing on every
      // render yanked keyboard focus back to the dialog once per countdown
      // tick while it was open.
      if (
        tutorial instanceof HTMLElement &&
        this.activeTutorialProviderId !== null &&
        this.focusedTutorialProviderId !== this.activeTutorialProviderId
      ) {
        this.focusedTutorialProviderId = this.activeTutorialProviderId;
        // Focus, bring the box into view, and close on Android's Back.
        this.closeTutorialModal?.();
        this.closeTutorialModal = openCheckoutModal(tutorial, () => {
          if (this.activeTutorialProviderId === null) return;
          this.resetTutorial();
          this.render();
        });
      }
      // The walkthrough went off the screen with the wizard: the payment
      // settled, or the invoice expired, under it. That is a close. Left
      // counted as open, its Back-button watcher stayed armed (the next Back on
      // an Android phone did nothing), and the dialog came back by itself with
      // the next wizard.
      if (tutorial === null && this.activeTutorialProviderId !== null) this.resetTutorial();
      if (this.activeTutorialProviderId === null) {
        // Closed: focus goes back to the button that opened the walkthrough.
        const opener = this.focusedTutorialProviderId;
        if (opener !== null && this.closeTutorialModal !== undefined) {
          [
            ...root.querySelectorAll<HTMLElement>(
              OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.providerTutorial,
            ),
          ]
            .find(
              (button) =>
                button.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.providerTutorial) ===
                opener,
            )
            ?.focus({ preventScroll: true });
        }
        this.focusedTutorialProviderId = null;
        this.closeTutorialModal?.();
        this.closeTutorialModal = undefined;
      }
    }

    private async refundSwap(
      attemptId: string,
      refundAddress: string,
      confirm: boolean,
    ): Promise<void> {
      // The controller owns the staging: it resolves the attempt's payment hash
      // from the snapshot it already holds, and folds the staged address back
      // into every poll result so a review cannot be wiped mid-typing.
      const controller = this.controller;
      if (controller === undefined) return;

      const action = this.session.capture();
      this.refundSubmitting = true;
      this.refundError = undefined;
      // Locked in place rather than by a rebuild, so the button keeps the
      // focus it has; a poll that rebuilds meanwhile draws it locked too.
      const button = this.shadowRoot?.querySelector(
        `${OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapRefundForm} button[type="submit"]`,
      );
      if (button instanceof HTMLButtonElement) {
        button.setAttribute("aria-disabled", "true");
        button.textContent = checkoutLabels.submitting;
      }
      try {
        const invoice = confirm
          ? await controller.confirmSwapRefund({ attemptId, refundAddress })
          : await controller.stageSwapRefund({ attemptId, refundAddress });
        if (!action.isCurrent() || this.controller !== controller) return;
        // The confirmed refund reaches the screen with the next status read.
        // Refund-only polls are far apart, so ask now and keep the button
        // locked until then: left alone it stood open for a second Confirm,
        // which the server refuses.
        if (confirm && this.isRefundOnly()) {
          await controller.reloadState().catch(() => undefined);
          if (!action.isCurrent() || this.controller !== controller) return;
        }
        this.refundSubmitting = false;
        this.startedSwapInvoice = invoice;
        this.dismissedSwapInvoiceId = null;
        this.render();
      } catch (error) {
        if (!action.isCurrent() || this.controller !== controller) return;
        this.refundSubmitting = false;
        // Under the field, in the payer's words; the original still reaches
        // the host's openreceive-error listener.
        this.refundError = payerErrorMessage(error, checkoutLabels.paymentRequestFailed, {
          action: confirm ? "swap.refund.confirm" : "swap.refund.review",
          ...(options.logger === undefined ? {} : { logger: options.logger }),
        });
        this.render();
        this.dispatchError(error);
      } finally {
        // A checkout that moved on under the request leaves no locked button.
        this.refundSubmitting = false;
      }
    }

    private currentSwapInvoice(): CheckoutInvoiceSnapshot | undefined {
      return selectCurrentSwapInvoice(this.latestCheckoutSnapshot, {
        started: this.startedSwapInvoice,
        dismissedInvoiceId: this.dismissedSwapInvoiceId,
      });
    }

    private renderSwapQrCodes(root: ShadowRoot): void {
      root.querySelectorAll(OPENRECEIVE_PAYMENT_WIZARD_SELECTORS.swapQr).forEach((target) => {
        const payload = target.getAttribute(OPENRECEIVE_PAYMENT_WIZARD_ATTRIBUTES.swapQr);
        if (payload === null) return;
        void createQrPayloadSvg(payload, {
          encoder: options.qrEncoder,
          width: 220,
        })
          .then((svg) => {
            target.innerHTML = svg;
          })
          .catch((error) => this.dispatchError(error));
      });
    }

    private currentThemeOption(): { readonly theme?: "light" | "dark" } {
      const theme = parseResolvedTheme(
        this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.theme),
      );
      return theme === undefined ? {} : { theme };
    }

    /**
     * Explicit `theme` attr wins, and `theme="system"` is the browser's
     * `prefers-color-scheme` alone; otherwise inherit nearest ancestor
     * `[data-theme]`.
     */
    private resolveTheme(): "light" | "dark" {
      const attr = parseThemePreference(
        this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.theme),
      );
      if (attr !== undefined) return createThemeModel(attr).resolvedTheme;
      const ancestor = this.closest("[data-theme]");
      const inherited = parseResolvedTheme(ancestor?.getAttribute("data-theme"));
      if (inherited !== undefined) return inherited;
      return "light";
    }

    /**
     * `theme="system"` follows the system while the element is on the page: a
     * payer whose device turns dark at dusk gets the dark checkout without a
     * reload.
     */
    private syncSystemThemeListener(): void {
      const follows =
        this.isConnected &&
        this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.theme) === "system";
      if (follows === (this.systemThemeQuery !== undefined)) return;
      if (!follows) {
        this.systemThemeQuery?.removeEventListener("change", this.onSystemThemeChange);
        this.systemThemeQuery = undefined;
        return;
      }
      const query = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
      if (query === undefined || typeof query.addEventListener !== "function") return;
      query.addEventListener("change", this.onSystemThemeChange);
      this.systemThemeQuery = query;
    }

    private syncThemeAncestorObserver(): void {
      this.syncSystemThemeListener();
      const hasOwnTheme =
        parseThemePreference(this.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.theme)) !==
        undefined;
      if (hasOwnTheme) {
        this.stopThemeAncestorObserver();
        return;
      }
      const ancestor = this.closest("[data-theme]");
      if (ancestor === this.observedThemeAncestor && this.themeAncestorObserver !== undefined) {
        return;
      }
      this.stopThemeAncestorObserver();
      if (ancestor === null) return;
      const MutationObserverCtor = globalThis.MutationObserver;
      if (MutationObserverCtor === undefined) return;
      this.observedThemeAncestor = ancestor;
      this.themeAncestorObserver = new MutationObserverCtor(() => {
        this.render();
        this.syncThemeAncestorObserver();
      });
      this.themeAncestorObserver.observe(ancestor, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
    }

    private stopThemeAncestorObserver(): void {
      this.themeAncestorObserver?.disconnect();
      this.themeAncestorObserver = undefined;
      this.observedThemeAncestor = null;
    }

    private dispatchError(error: unknown): void {
      this.dispatchEvent(createCheckoutErrorEvent(error));
    }
  }

  class ThemeToggleElement extends HTMLElementCtor {
    private observer: MutationObserver | undefined;
    private observedTarget: Element | null = null;

    static get observedAttributes() {
      return [
        OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES.rootSelector,
        OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES.checkoutSelector,
        OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES.defaultTheme,
        OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES.storageKey,
      ];
    }

    connectedCallback() {
      this.render();
      this.startObserver();
    }

    attributeChangedCallback() {
      if (!this.isConnected) return;
      this.render();
      this.startObserver();
    }

    disconnectedCallback() {
      this.stopObserver();
    }

    render() {
      const root = this.shadowRoot ?? this.attachShadow({ mode: "open" });
      const inlineStyles = !adoptCheckoutStyles(root);
      const theme = this.syncTheme();
      writeShadowHtml(root, renderThemeToggleHtml(theme.toggleLabel, { inlineStyles }));
      root
        .querySelector(OPENRECEIVE_THEME_TOGGLE_ELEMENT_PART_SELECTORS.button)
        ?.addEventListener("click", () => {
          const nextTheme = toggleStoredThemeControls(this.themeTargets(), this.themeOptions());
          this.dispatchEvent(createThemeChangeEvent(nextTheme));
          this.render();
        });
    }

    private syncTheme() {
      return syncStoredThemeControls(this.themeTargets(), this.themeOptions());
    }

    /**
     * Watch only what can invalidate the toggle: the theme attributes it mirrors,
     * and children arriving under the same wrapper (a checkout element mounted
     * after the toggle). Observing the whole page body with `subtree` ran a
     * querySelector sweep on every unrelated DOM mutation on the host page.
     */
    private startObserver(): void {
      const MutationObserverCtor = globalThis.MutationObserver;
      if (MutationObserverCtor === undefined) return;
      const target = this.themeTargets().root ?? this.ownerDocument.documentElement;
      if (target === null || target === undefined) return;
      if (this.observer !== undefined && this.observedTarget === target) return;
      this.stopObserver();
      this.observedTarget = target;
      this.observer = new MutationObserverCtor(() => {
        this.syncTheme();
      });
      this.observer.observe(target, {
        attributes: true,
        attributeFilter: ["data-theme", "data-openreceive-theme"],
        childList: true,
      });
    }

    private stopObserver(): void {
      this.observer?.disconnect();
      this.observer = undefined;
      this.observedTarget = null;
    }

    private themeTargets() {
      const rootSelector = this.getAttribute(
        OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES.rootSelector,
      );
      const checkoutSelector = this.getAttribute(
        OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES.checkoutSelector,
      );
      const button =
        this.shadowRoot?.querySelector(OPENRECEIVE_THEME_TOGGLE_ELEMENT_PART_SELECTORS.button) ??
        null;
      // Default targets: the nearest wrapper section (it carries data-theme /
      // data-openreceive-theme from the shell binding). Without this, a toggle
      // inside a wrapper only rewrote explicitly configured selectors and the
      // wrapper's own data-theme went stale after the payer toggled; the
      // checkout element then keeps following its ancestor's updated
      // data-theme via its own observer.
      const defaultRoot = this.closest("[data-openreceive-theme]");
      return {
        root:
          rootSelector === null
            ? (defaultRoot ?? undefined)
            : (this.ownerDocument.querySelector(rootSelector) ?? undefined),
        // This wrapper's own checkout first. A wrapper names its checkout by
        // tag, and looked up in the whole document that is the FIRST checkout
        // on the page: a second checkout's toggle changed the first one.
        checkout:
          checkoutSelector === null
            ? (defaultRoot?.querySelector(tagName) ?? undefined)
            : (defaultRoot?.querySelector(checkoutSelector) ??
              this.ownerDocument.querySelector(checkoutSelector) ??
              undefined),
        toggle: button,
      };
    }

    private themeOptions() {
      const defaultTheme = parseThemePreference(
        this.getAttribute(OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES.defaultTheme),
      );
      return {
        ...(defaultTheme === undefined ? {} : { defaultTheme }),
        ...(this.getAttribute(OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES.storageKey) === null
          ? {}
          : {
              storageKey:
                this.getAttribute(OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES.storageKey) ??
                undefined,
            }),
      };
    }
  }

  if (registry.get(tagName) === undefined) {
    registry.define(tagName, CheckoutElement);
  }
  if (registry.get(themeToggleTagName) === undefined) {
    registry.define(themeToggleTagName, ThemeToggleElement);
  }
}
