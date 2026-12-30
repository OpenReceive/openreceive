// `<Checkout refundOnly>`: the refund screens of one swap attempt, on an order
// that takes no payment any more, and nothing at all when no refund is owed.
// The custom element's `refund-only` mode is the same thing; both open through
// `openRefundOnlyCheckout`, which is where the rules of the mode live.
//
// It asks `swaps/status` and nothing else: once to open, then on a slow poll
// until the refund is sent. It never prepares or creates a checkout, never
// asks `payments/check`, and never reports a payment.

import {
  type CheckoutController,
  type CheckoutInvoiceSnapshot,
  type CheckoutSnapshot,
  createCheckoutController,
  createSwapDisplayModel,
  isSwapRefundState,
  OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES,
  OPENRECEIVE_REFUND_ONLY_POLL_INTERVAL_MS,
  OPENRECEIVE_STYLE_ROOT_ATTRIBUTE,
  openRefundOnlyCheckout,
  orClasses,
  selectCurrentSwapInvoice,
} from "@openreceive/browser/headless";
import * as React from "react";
import { LiveAnnouncer } from "./components.ts";
import { useStepFocus } from "./hooks.ts";
import { renderSwapDepositPanel } from "./swap.ts";
import { useTheme } from "./theme.ts";
import type { CheckoutProps } from "./types.ts";
import { joinClassNames } from "./utils.ts";

type RefundOnlyProps = CheckoutProps & {
  readonly reference: string;
  readonly prefix: string;
  readonly resumePaymentHash: string;
};

/**
 * The attempt a refund-only checkout may show: the one it opened, while its
 * provider state is a refund to request, one on its way, or one that was sent.
 */
function refundInvoice(snapshot: CheckoutSnapshot | null): CheckoutInvoiceSnapshot | undefined {
  if (snapshot === null) return undefined;
  const invoice = selectCurrentSwapInvoice(snapshot);
  return isSwapRefundState(invoice?.swap?.provider_state) ? invoice : undefined;
}

/**
 * Opens the attempt with one `swaps/status` request and renders nothing until
 * that answer says a refund is owed, on its way or sent. A failed request and
 * a swap in any other state render nothing either: no error, no retry.
 *
 * Keyed by the caller on order, mount and attempt, so each of those is read
 * once here.
 */
export function CheckoutRefundOnly(props: RefundOnlyProps): React.ReactElement | null {
  const { reference, prefix, resumePaymentHash, csrfHeader } = props;
  const [opened, setOpened] = React.useState<CheckoutSnapshot | null>(null);
  // `createFetch` is the deprecated name of `fetch`; either one carries every request.
  const hostFetch = props.fetch ?? props.createFetch;
  const fetchRef = React.useRef(hostFetch);
  fetchRef.current = hostFetch;
  React.useEffect(() => {
    const abort = new AbortController();
    void openRefundOnlyCheckout({
      signal: abort.signal,
      fetch: (input, init) => (fetchRef.current ?? globalThis.fetch)(input, init),
      prefix,
      ...(csrfHeader === undefined ? {} : { csrfHeader }),
      reference,
      paymentHash: resumePaymentHash,
    }).then((snapshot) => {
      if (!abort.signal.aborted) setOpened(snapshot);
    });
    return () => abort.abort();
  }, [reference, prefix, resumePaymentHash, csrfHeader]);
  const close = React.useCallback(() => setOpened(null), []);
  if (opened === null) return null;
  return React.createElement(CheckoutRefundOnlyView, { ...props, opened, onClose: close });
}

/**
 * The refund screen and its poll. Mounted only while there is a screen, so the
 * root it focuses within exists from its first render.
 */
function CheckoutRefundOnlyView(
  props: RefundOnlyProps & {
    readonly opened: CheckoutSnapshot;
    /** The swap left the refund states: there is nothing to show any more. */
    readonly onClose: () => void;
  },
): React.ReactElement | null {
  const {
    opened,
    onClose,
    prefix,
    csrfHeader,
    polling,
    pollIntervalMs,
    logger,
    onError,
    qrEncoder,
    resumable,
    theme: lockedTheme,
    defaultTheme,
    storageKey,
    className,
    classNames,
  } = props;
  const [snapshot, setSnapshot] = React.useState(opened);
  const rootRef = React.useRef<HTMLElement | null>(null);
  useStepFocus(rootRef);
  const theme = useTheme({ defaultTheme, storageKey, theme: lockedTheme });
  // Inline host callbacks are read through refs so they cannot restart the poll.
  const hostFetch = props.fetch ?? props.createFetch;
  const fetchRef = React.useRef(hostFetch);
  fetchRef.current = hostFetch;
  const onErrorRef = React.useRef(onError);
  onErrorRef.current = onError;
  const loggerRef = React.useRef(logger);
  loggerRef.current = logger;
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;
  // What a rebuilt poll starts from: the latest answer, not the first.
  const snapshotRef = React.useRef(snapshot);
  snapshotRef.current = snapshot;
  const controllerRef = React.useRef<CheckoutController | null>(null);

  // The poll. No status read opens it: the snapshot it starts from IS that
  // read. Each refund-only poll is answered from the swap provider, so the
  // default pace is the slow one.
  React.useEffect(() => {
    const controller = createCheckoutController({
      snapshot: snapshotRef.current,
      prefix,
      ...(csrfHeader === undefined ? {} : { csrfHeader }),
      ...(polling === undefined ? {} : { polling }),
      pollIntervalMs: pollIntervalMs ?? OPENRECEIVE_REFUND_ONLY_POLL_INTERVAL_MS,
      fetch: (input, init) => (fetchRef.current ?? globalThis.fetch)(input, init),
      ...(loggerRef.current === false
        ? { logger: false as const }
        : loggerRef.current === undefined
          ? {}
          : {
              logger: (entry) => {
                const current = loggerRef.current;
                if (typeof current === "function") current(entry);
              },
            }),
      onError: (error) => onErrorRef.current?.(error),
      onSnapshot: (next) => {
        if (refundInvoice(next) === undefined) {
          // The provider took the swap out of the refund states: nothing to
          // show, and nothing more to ask.
          controller.stop();
          onCloseRef.current();
          return;
        }
        setSnapshot(next);
      },
    });
    controllerRef.current = controller;
    controller.start();
    return () => {
      controller.stop();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [prefix, csrfHeader, polling, pollIntervalMs]);

  // The same two requests as in a checkout: a review asks `swaps/status`, a
  // confirm posts `swaps/refunds`. A failure is thrown to the form, which
  // shows it under the field and reports it to `onError`.
  const refund = React.useCallback(
    async (attemptId: string, refundAddress: string, confirm: boolean) => {
      const controller = controllerRef.current;
      if (controller === null) return;
      if (!confirm) {
        await controller.stageSwapRefund({ attemptId, refundAddress });
        return;
      }
      await controller.confirmSwapRefund({ attemptId, refundAddress });
      // The confirmed refund reaches the screen with the next status read, and
      // the poll is far apart: ask now, while the form still holds its button.
      await controller.reloadState().catch(() => undefined);
    },
    [],
  );

  const invoice = refundInvoice(snapshot);
  if (invoice === undefined) return null;
  const display = createSwapDisplayModel(invoice);
  return React.createElement(
    "section",
    {
      ref: rootRef,
      className: joinClassNames(className, orClasses.root, classNames?.root),
      [OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.root]: "",
      [OPENRECEIVE_STYLE_ROOT_ATTRIBUTE]: "",
      "data-openreceive-refund-only": "",
      // As in the checkout: stamped here whether or not a ThemeScope is above.
      ...(theme.fromScope ? { "data-theme": theme.resolvedTheme } : theme.attributes),
    },
    React.createElement(
      "div",
      { className: orClasses.wizard },
      // Mounted for as long as the screen is, so a status that moves on is read out.
      React.createElement(LiveAnnouncer, {
        key: "announcer",
        ...(display === undefined
          ? {}
          : { attemptKey: display.attemptId, status: display.providerStateLabel }),
      }),
      React.createElement(
        "div",
        { key: "body", className: orClasses.wizardBody },
        React.createElement(
          "div",
          { className: orClasses.wizardResults },
          renderSwapDepositPanel({
            invoice,
            checkout: snapshot,
            encoder: qrEncoder,
            logger,
            onError,
            onRefund: refund,
            // No refund screen has a way back to Lightning; the panel's other
            // screens, which do, are never rendered here.
            onBackToLightning: () => undefined,
            // This screen is on the order's own page, which is there tomorrow:
            // that page is the address to return to unless the host says not.
            resumable: resumable ?? true,
          }),
        ),
      ),
    ),
  );
}
