// The create-mode lifecycle of the checkout element, lifted out of the element
// class: prepare-once bookkeeping, the "these attributes are ours" re-entrancy
// guard, and the element's half of the shared checkout session.
//
// The mint and the swap start themselves are NOT here — they are the same
// decision React makes, so they live once in
// @openreceive/browser/headless's `createCheckoutSession` and this
// file supplies the element's answers to the two questions that genuinely
// differ: how a new snapshot reaches the screen (attributes + a shadow rebuild
// + a re-keyed poll controller) and where a failure is shown (an inline panel
// plus an `openreceive:error` event).
//
// Every piece of state left here is a DOUBLE-POST GUARD. A second click, a
// poll-driven re-render or an attribute the element wrote itself must not
// become a second request; the comments on each field say which bug that was.
// tests/element-lifecycle.test.mjs pins them.
//
// The element passes itself in as `host`: the session owns the request
// lifecycle and its error strings, the class keeps DOM, attributes and
// rendering.
//
// Refund-only mode (`refund-only`) has its own start here, `openRefundOnly`:
// one `swaps/status` request in place of the prepare, under the same
// once-per-key bookkeeping.

import {
  applyCheckoutElementAttributes,
  type BrowserLoggerOption,
  type CheckoutPaymentMethod,
  type CheckoutSnapshot,
  checkoutLabels,
  createCheckoutElementAttributes,
  createCheckoutSession,
  mergeAttemptIntoCheckout,
  OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES,
  OPENRECEIVE_DEFAULT_PREFIX,
  openRefundOnlyCheckout,
  payerErrorMessage,
  prepareCheckout,
  requestCheckout,
  resumeCheckoutAttempt,
  type SwapSelection,
} from "@openreceive/browser/headless";

/** What the session needs back from the element it drives. */
export interface ElementCheckoutSessionHost {
  /** The custom element: its attributes are the create-mode inputs. */
  readonly element: HTMLElement;
  readonly logger: BrowserLoggerOption | undefined;
  readonly swapSelection: SwapSelection;
  isCreateMode(): boolean;
  /**
   * Refund-only mode's first answer: the snapshot to render and poll, or
   * `null` when there is nothing to show.
   */
  showRefundOnly(snapshot: CheckoutSnapshot | null): void;
  render(): void;
  startCheckoutController(): void;
  handleControllerSnapshot(snapshot: CheckoutSnapshot): void;
  latestCheckoutSnapshot(): CheckoutSnapshot | undefined;
  currentCheckoutSnapshot(): CheckoutSnapshot | undefined;
  currentThemeOption(): { readonly theme?: "light" | "dark" };
  createMetadata(): Record<string, unknown> | undefined;
  syncResumePath(reference: string): void;
  /** The payment hash of a swap attempt the host says this order already has. */
  resumePaymentHash(): string | undefined;
  resumePaymentRail(): "lightning" | "swap";
  focusLightning(): void;
  /** The mount every server route is derived from, or undefined when there is no order. */
  resolvePollPrefix(reference?: string): string | undefined;
  dispatchError(error: unknown): void;
}

export interface ElementCheckoutSession {
  /** Create-mode prepare failure shown inline with a retry button. */
  readonly createError: string | undefined;
  /** Lightning mint failure shown inline in the wizard. */
  readonly wizardError: string | undefined;
  /** Swap-start failure shown inline in the deposit slot with a retry button. */
  readonly swapStartError: string | undefined;
  /** Create-mode: Lightning QR is deferred until the payer selects Bitcoin. */
  readonly lightningRequested: boolean;
  readonly mintingLightning: boolean;
  /** In-flight swap create; a second click must not mint a colliding attempt. */
  readonly startingSwapAsset: string | null;
  /** The asset whose picker quote is in flight, for the amount line's spinner. */
  readonly quotingSwapAsset: string | null;
  /**
   * Quotes observed per pay-in asset: the picker's amount line reads them, and
   * an unavailable one drives the range pane.
   */
  readonly swapQuotes: Readonly<Record<string, CheckoutPaymentMethod>>;
  /** True while the element is writing attributes it owns. */
  readonly applyingOwnAttributes: boolean;
  /**
   * The element prepared this checkout from its `reference` (create mode). Stays
   * true after the element writes the minted invoice onto itself, which
   * `isCreateMode()` alone can no longer tell from a host snapshot.
   */
  readonly created: boolean;
  createCheckout(): Promise<void>;
  /** Refund-only mode's start: one `swaps/status` request, never a prepare. */
  openRefundOnly(): Promise<void>;
  retryCreateCheckout(): void;
  ensureLightning(): Promise<void>;
  /** Ask for the amount in one pay-in asset. Starts nothing; never rejects. */
  quoteSwap(payInAsset: string): Promise<void>;
  startSwap(payInAsset: string): Promise<void>;
  clearSwapStartError(): void;
  /** Write attributes the element owns without re-entering attributeChangedCallback. */
  applyOwnAttributes(attributes: Parameters<typeof applyCheckoutElementAttributes>[1]): void;
  /** Run a block of self-writes under the same guard, for conditional writes. */
  writeOwnAttributes(write: () => void): void;
  /**
   * This element already prepared, or is preparing, the `${prefix}::${reference}`
   * its attributes name right now.
   */
  readonly preparedCurrentKey: boolean;
  /** A create input changed: the next connect/render may prepare again. */
  forgetCreateKey(): void;
  dispose(): void;
  capture(): { isCurrent(): boolean };
}

export function createElementCheckoutSession(
  host: ElementCheckoutSessionHost,
): ElementCheckoutSession {
  // Create-mode bookkeeping: `createdKey` is `${prefix}::${reference}` so prepare runs once
  // per reference/prefix and re-runs when either changes; `creating` guards against overlap.
  // Keep `createdKey` after prepare failure so theme/error DOM churn cannot storm
  // `/checkouts/prepare`.
  let creating = false;
  let createdKey: string | undefined;
  let createError: string | undefined;
  /**
   * Depth of the "these attributes are ours" guard. Attributes the element writes
   * back to itself (the created snapshot, every status/expiry transition) must not
   * re-enter attributeChangedCallback: that rebuilt the shadow tree, replaced the
   * controller and fired another status request for a change the element just made.
   */
  let applyingOwnAttributes = 0;

  /** The prefix the element would act under right now. */
  function currentPrefix(): string {
    return (
      host.element.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.prefix) ??
      OPENRECEIVE_DEFAULT_PREFIX
    );
  }

  /**
   * The header name the `csrf-token` meta value rides under, or undefined for
   * the engine default (`X-CSRF-Token`). Read at call time, like the prefix.
   */
  function currentCsrfHeader(): string | undefined {
    const name = host.element.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.csrfHeader);
    return name === null || name.length === 0 ? undefined : name;
  }

  /** The order the element would act on right now, or undefined. */
  function currentReference(): string | undefined {
    const reference = host.element.getAttribute(OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES.reference);
    return reference === null || reference.length === 0 ? undefined : reference;
  }

  /** `${prefix}::${reference}` the element would prepare right now, or undefined. */
  function currentCreateKey(): string | undefined {
    const reference = currentReference();
    return reference === undefined ? undefined : `${currentPrefix()}::${reference}`;
  }

  function writeOwnAttributes(write: () => void): void {
    applyingOwnAttributes += 1;
    try {
      write();
    } finally {
      applyingOwnAttributes -= 1;
    }
  }

  function applyOwnAttributes(
    attributes: Parameters<typeof applyCheckoutElementAttributes>[1],
  ): void {
    writeOwnAttributes(() => {
      applyCheckoutElementAttributes(host.element, attributes);
    });
  }

  /**
   * How a new snapshot reaches the screen in an element: it becomes attributes
   * the element owns, the shadow tree is rebuilt from them, and the poll
   * controller is re-keyed onto the attempt they describe.
   */
  function publishSnapshot(snapshot: CheckoutSnapshot): void {
    host.handleControllerSnapshot(snapshot);
    const prefix = currentPrefix();
    applyOwnAttributes(
      createCheckoutElementAttributes(snapshot, {
        prefix,
        ...host.currentThemeOption(),
      }),
    );
    host.render();
    host.startCheckoutController();
  }

  const session = createCheckoutSession({
    snapshot: () => host.latestCheckoutSnapshot(),
    reference: currentReference,
    prefix: currentPrefix,
    requestCheckout: (reference, signal) => {
      const metadata = host.createMetadata();
      const csrfHeader = currentCsrfHeader();
      return requestCheckout({
        prefix: currentPrefix(),
        signal,
        reference,
        ...(metadata === undefined ? {} : { metadata }),
        ...(csrfHeader === undefined ? {} : { csrfHeader }),
        fetch: globalThis.fetch,
      });
    },
    onSnapshot: publishSnapshot,
    swap: {
      selection: host.swapSelection,
      prefix: () => host.resolvePollPrefix(currentReference()),
      fetch: () => globalThis.fetch,
      csrfHeader: currentCsrfHeader,
      // A swap attempt is NOT written back as attributes: a bolt11 attribute
      // would take the element out of create mode. It re-keys the poll
      // controller onto the merged snapshot and nothing else.
      onStarted: (invoice) => {
        const reference = currentReference();
        if (reference === undefined) return;
        const previous = host.latestCheckoutSnapshot() ?? host.currentCheckoutSnapshot();
        host.handleControllerSnapshot(mergeAttemptIntoCheckout(invoice, previous, reference));
        host.startCheckoutController();
      },
    },
    logger: host.logger,
    onError: (error) => host.dispatchError(error),
    onChange: () => host.render(),
  });

  async function createCheckout(): Promise<void> {
    const reference = currentReference();
    if (reference === undefined) return;
    const prefix = currentPrefix();
    const csrfHeader = currentCsrfHeader();
    const key = `${prefix}::${reference}`;
    if (creating) return;
    if (createdKey === key) {
      // Already prepared for this key — a re-mount (framework re-parenting,
      // appendChild moves) reaches this path after disconnectedCallback stopped
      // the controller, so restart polling instead of returning silently. An
      // active swap is never written back as an invoice attribute: without this
      // a paid deposit would never be confirmed after the move.
      host.startCheckoutController();
      return;
    }
    creating = true;
    createdKey = key;
    session.resetLightningRequest();
    const action = session.capture();

    try {
      createError = undefined;
      host.syncResumePath(reference);
      // Lock amount without minting a payer Lightning invoice. Bitcoin selection mints later.
      const prepared = await prepareCheckout({
        signal: action.signal,
        prefix,
        reference,
        ...(csrfHeader === undefined ? {} : { csrfHeader }),
        fetch: globalThis.fetch,
      });
      // Prepare returns NO attempts, so a checkout rebuilt from a reference
      // alone opens on the method grid — the wrong screen for a payer who was
      // told to bookmark a refund. A host that remembered the attempt names it;
      // `resumeCheckoutAttempt` swallows a stale hash, leaving the method grid.
      if (!action.isCurrent()) return;
      const resumeHash = host.resumePaymentHash();
      const checkout =
        resumeHash === undefined
          ? prepared
          : await resumeCheckoutAttempt({
              signal: action.signal,
              fetch: globalThis.fetch,
              prefix,
              ...(csrfHeader === undefined ? {} : { csrfHeader }),
              reference,
              paymentHash: resumeHash,
              rail: host.resumePaymentRail(),
              snapshot: prepared,
            });
      // The host may have re-pointed reference/prefix while this was in flight;
      // applying an older order's attributes here would silently show, and poll,
      // the wrong order. The finally block re-runs for whatever is current.
      if (!action.isCurrent()) return;
      if (checkout.active?.swap !== undefined) {
        host.swapSelection.setSelectedAsset(checkout.active.swap.pay_in_asset);
        host.swapSelection.setDismissedInvoiceId(null);
      }
      host.handleControllerSnapshot(checkout);
      // Only for a Lightning invoice the resume actually reopened. A paid order
      // and a refused resume both come back as the prepared snapshot, and a
      // mint for either is a second request the server refuses.
      if (
        resumeHash !== undefined &&
        host.resumePaymentRail() === "lightning" &&
        checkout.status !== "paid" &&
        checkout.active?.rail === "lightning"
      ) {
        host.focusLightning();
        await session.ensureLightning();
        // The mint may have waited on the network, and the host may have
        // re-pointed the element meanwhile.
        if (!action.isCurrent()) return;
        // `ensureLightning` has published the invoice: the one the resume
        // reopened, or a fresh one when that had under a minute left. The
        // attributes and the poll are on it already. Writing `checkout` again
        // here put the older invoice back and started a second poll.
        if (session.lightningRequested) return;
      }
      // Apply routing attrs only (no invoice) so render stays in deferred wizard mode.
      // Preserve the host theme attribute so shadow data-theme cannot fall through.
      applyOwnAttributes(
        createCheckoutElementAttributes(checkout, {
          prefix,
          ...host.currentThemeOption(),
        }),
      );
      host.render();
      host.startCheckoutController();
    } catch (error) {
      if (!action.isCurrent()) return;
      // Leave createdKey set so theme sync / host error DOM updates cannot retry-storm.
      // The payer sees an inline error with a retry button instead of an
      // infinite "Creating checkout…" spinner.
      // Payer words, not the server's developer text; the original reaches
      // `openreceive-error` and one console warning.
      createError = payerErrorMessage(error, checkoutLabels.startCheckoutFailedDetail, {
        action: "checkout.prepare",
        ...(host.logger === undefined ? {} : { logger: host.logger }),
      });
      host.dispatchError(error);
      host.render();
    } finally {
      if (action.isCurrent()) {
        creating = false;
        const current = currentCreateKey();
        if (
          host.element.isConnected &&
          current !== undefined &&
          current !== key &&
          host.isCreateMode()
        ) {
          void createCheckout();
        }
      }
    }
  }

  /**
   * Refund-only mode's whole start: ask `swaps/status` for the attempt the
   * host named, once per `${prefix}::${reference}`, and hand the element what
   * came back. No prepare, no create, and no error screen: a request that
   * fails, and a swap with no refund to show, both come back as `null`.
   */
  async function openRefundOnly(): Promise<void> {
    const reference = currentReference();
    const paymentHash = host.resumePaymentHash();
    if (reference === undefined || paymentHash === undefined) {
      host.showRefundOnly(null);
      return;
    }
    const prefix = currentPrefix();
    const csrfHeader = currentCsrfHeader();
    const key = `${prefix}::${reference}`;
    if (creating) return;
    if (createdKey === key) {
      // A re-mount: the poll stopped with the disconnect, so start it again
      // on the screen this element already has (nothing, when it has none).
      host.startCheckoutController();
      return;
    }
    creating = true;
    createdKey = key;
    const action = session.capture();
    try {
      const snapshot = await openRefundOnlyCheckout({
        signal: action.signal,
        fetch: globalThis.fetch,
        prefix,
        ...(csrfHeader === undefined ? {} : { csrfHeader }),
        reference,
        paymentHash,
      });
      // Re-pointed, or taken off the page, while the request was out.
      if (!action.isCurrent()) return;
      host.showRefundOnly(snapshot);
    } finally {
      // A change of order or mode meanwhile went through forgetCreateKey,
      // which cleared the flag itself and left the restart to the element.
      if (action.isCurrent()) creating = false;
    }
  }

  /** Explicit payer retry after a failed prepare. */
  function retryCreateCheckout(): void {
    createdKey = undefined;
    createError = undefined;
    host.render();
    void createCheckout();
  }

  return {
    get createError() {
      return createError;
    },
    get wizardError() {
      return session.wizardError;
    },
    get swapStartError() {
      return session.swapStartError;
    },
    get lightningRequested() {
      return session.lightningRequested;
    },
    get mintingLightning() {
      return session.mintingLightning;
    },
    get startingSwapAsset() {
      return session.startingSwapAsset;
    },
    get quotingSwapAsset() {
      return session.quotingSwapAsset;
    },
    get swapQuotes() {
      return session.swapQuotes;
    },
    get applyingOwnAttributes() {
      return applyingOwnAttributes > 0;
    },
    get created() {
      return createdKey !== undefined;
    },
    get preparedCurrentKey() {
      return createdKey !== undefined && createdKey === currentCreateKey();
    },
    createCheckout,
    openRefundOnly,
    retryCreateCheckout,
    ensureLightning: () => session.ensureLightning(),
    quoteSwap: (payInAsset) => session.quoteSwap(payInAsset),
    startSwap: (payInAsset) => session.startSwap(payInAsset),
    clearSwapStartError: () => session.clearSwapStartError(),
    applyOwnAttributes,
    writeOwnAttributes,
    capture: () => session.capture(),
    dispose() {
      session.dispose();
      if (creating) createdKey = undefined;
      creating = false;
    },
    forgetCreateKey() {
      session.reset();
      creating = false;
      createError = undefined;
      createdKey = undefined;
    },
  };
}
