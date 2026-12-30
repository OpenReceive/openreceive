import * as React from "react";
import {
  OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES,
  copyInvoice as copyInvoiceHelper,
  countdownAnnouncementDue,
  createCheckoutStatusModel,
  createQrSvgController,
  formatAmountCaption,
  checkoutLabels,
  orClasses,
  type CheckoutPhase,
  type CheckoutStatusModel,
} from "@openreceive/browser/headless";
import { useTransientValue } from "./hooks.ts";
import { joinClassNames } from "./utils.ts";
import type {
  CopyInvoiceButtonProps,
  InvoiceSummaryProps,
  PaymentStateProps,
  QRCodeProps,
  SatsDetailProps,
} from "./types.ts";

export function ClipboardIcon(): React.ReactElement {
  return React.createElement(
    "svg",
    {
      className: orClasses.copyIcon,
      width: 16,
      height: 16,
      viewBox: "0 0 16 16",
      fill: "none",
      "aria-hidden": "true",
      focusable: "false",
    },
    React.createElement("rect", {
      x: 5,
      y: 5,
      width: 8,
      height: 9,
      rx: 1.5,
      stroke: "currentColor",
      strokeWidth: 1.5,
    }),
    React.createElement("path", {
      d: "M3.5 11V3.5A1.5 1.5 0 0 1 5 2h5.5",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinecap: "round",
    }),
  );
}

/** Shown in place of the copy icon for a moment after a copy worked. */
export function CopiedIcon(): React.ReactElement {
  return React.createElement(
    "svg",
    {
      className: orClasses.copyIcon,
      width: 16,
      height: 16,
      viewBox: "0 0 16 16",
      fill: "none",
      "aria-hidden": "true",
      focusable: "false",
      "data-or-copied-icon": "",
    },
    React.createElement("path", {
      d: "M3 8.5 6.5 12 13 4.5",
      stroke: "currentColor",
      strokeWidth: 1.8,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
  );
}

/**
 * The checkout's one polite live region. It stays mounted while the screens
 * around it change, so what it says is read out: a swap status that moved on
 * (`statusKey` changes within the same `attemptKey`), and the countdown at a few
 * marks (`countdownAnnouncementDue`), never every second. When the countdown
 * leaves the screen its last reading leaves the region too: "expires in 15:00"
 * is not left standing under an invoice that is paid, expired or failed.
 */
export function LiveAnnouncer(props: {
  readonly attemptKey?: string;
  readonly status?: string;
  readonly seconds?: number;
  readonly countdownText?: string;
}): React.ReactElement {
  const [message, setMessage] = React.useState("");
  const previous = React.useRef<{ attemptKey?: string; status?: string }>({});
  /** The region holds a countdown reading, not a status. */
  const holdsCountdown = React.useRef(false);
  const { attemptKey, status, seconds, countdownText } = props;
  React.useEffect(() => {
    const last = previous.current;
    previous.current = {
      ...(attemptKey === undefined ? {} : { attemptKey }),
      ...(status === undefined ? {} : { status }),
    };
    if (
      status === undefined ||
      last.status === undefined ||
      last.attemptKey !== attemptKey ||
      last.status === status
    ) {
      return;
    }
    holdsCountdown.current = false;
    setMessage(status);
  }, [attemptKey, status]);
  React.useEffect(() => {
    if (seconds === undefined || countdownText === undefined) {
      if (holdsCountdown.current) {
        holdsCountdown.current = false;
        setMessage("");
      }
      return;
    }
    if (countdownAnnouncementDue(seconds)) {
      holdsCountdown.current = true;
      setMessage(countdownText);
    }
  }, [seconds, countdownText]);
  return React.createElement(
    "span",
    {
      className: orClasses.srOnly,
      role: "status",
      "aria-live": "polite",
      "aria-atomic": "true",
    },
    // A countdown that left the screen is not read in the render that removed
    // it either: the effect above empties the region one render later.
    holdsCountdown.current && (seconds === undefined || countdownText === undefined) ? "" : message,
  );
}

export function QRCode(props: QRCodeProps): React.ReactElement {
  const { invoice, encoder, width = 256, onError, ...divProps } = props;
  const [svg, setSvg] = React.useState("");
  // Read through a ref: an inline onError would re-encode the QR on every parent render.
  const onErrorRef = React.useRef(onError);
  onErrorRef.current = onError;

  // The supersede rule — a slow encode that lands after the invoice changed
  // must not paint the old QR — lives in the controller, not here. React
  // supplies what is React's: where the SVG lands, and when the effect ends.
  React.useEffect(() => {
    const controller = createQrSvgController({
      onValue: setSvg,
      onError: (error) => onErrorRef.current?.(error),
      ...(encoder === undefined ? {} : { encoder }),
      width,
    });
    controller.show(invoice);
    return () => {
      controller.stop();
    };
  }, [invoice, encoder, width]);

  return React.createElement("div", {
    ...divProps,
    [OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.qr]: "",
    dangerouslySetInnerHTML: {
      __html: svg,
    },
  });
}

export function CopyInvoiceButton(props: CopyInvoiceButtonProps): React.ReactElement {
  const {
    invoice,
    copyInvoice,
    clipboard,
    logger,
    onCopied,
    onError,
    onClick,
    copiedLabel = checkoutLabels.copied,
    ButtonComponent = "button",
    children,
    type = "button",
    className,
    ...buttonProps
  } = props;
  const [feedback, showFeedback] = useTransientValue<"copied" | "failed" | null>(null);
  const copied = feedback === "copied";

  return React.createElement(
    ButtonComponent,
    {
      ...buttonProps,
      className: joinClassNames(orClasses.btn, className),
      type,
      onClick: async (event: React.MouseEvent<HTMLButtonElement>) => {
        onClick?.(event);
        if (event.defaultPrevented) return;

        try {
          if (copyInvoice === undefined) {
            await copyInvoiceHelper({ invoice, clipboard, logger });
          } else {
            await copyInvoice();
          }
          showFeedback("copied");
          onCopied?.();
        } catch (error) {
          // Said on the button too: a click that changes nothing reads as a
          // copy that worked.
          showFeedback("failed");
          onError?.(error);
        }
      },
    },
    children ??
      React.createElement(
        React.Fragment,
        null,
        React.createElement(copied ? CopiedIcon : ClipboardIcon),
        copied
          ? copiedLabel
          : feedback === "failed"
            ? checkoutLabels.copyFailed
            : checkoutLabels.copyInvoice,
      ),
  );
}

export function PaymentState(props: PaymentStateProps): React.ReactElement {
  const { state = "pending", className, ...spanProps } = props;

  return React.createElement(
    "span",
    {
      ...spanProps,
      className: joinClassNames(
        state === "settled" ? orClasses.stateSettled : orClasses.statePending,
        className,
      ),
      [OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.state]: state,
    },
    checkoutLabels.paymentState[state] ?? state,
  );
}

export function SettledCheckIcon(): React.ReactElement {
  return React.createElement(
    "svg",
    {
      className: orClasses.settledIcon,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.8,
      "aria-hidden": "true",
      focusable: "false",
    },
    React.createElement("path", {
      strokeLinecap: "round",
      strokeLinejoin: "round",
      d: "M9 12.75 11.25 15 15 9.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
    }),
  );
}

export function WaitingState(props: {
  readonly waiting?: boolean;
  readonly phase?: CheckoutPhase;
  readonly status?: CheckoutStatusModel;
  readonly statusTitle?: string;
  readonly statusDetail?: string;
  readonly countdownLabel?: string;
  readonly settled?: boolean;
  readonly className?: string;
  /** Marks the title as this step's focus target (`data-openreceive-step`). */
  readonly step?: string;
}): React.ReactElement {
  const status =
    props.status ??
    createCheckoutStatusModel({
      phase: props.phase,
      waiting: props.waiting ?? false,
    });
  const title = props.statusTitle ?? status.title;
  const titleProps = {
    className: orClasses.paymentStatusTitle,
    ...(props.step === undefined
      ? {}
      : { [OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.step]: props.step, tabIndex: -1 }),
  };
  const titleRow =
    props.countdownLabel === undefined
      ? React.createElement("strong", titleProps, title)
      : React.createElement(
          "div",
          { className: orClasses.swapWaitingTitle },
          React.createElement("strong", titleProps, title),
          // Hidden from the live region around it, which would read the time
          // every second; LiveAnnouncer reads it at a few marks instead.
          React.createElement(
            "strong",
            { className: orClasses.swapCountdown, "aria-hidden": "true" },
            props.countdownLabel,
          ),
        );

  return React.createElement(
    "div",
    {
      // Settlement and status transitions are announced to assistive tech.
      role: "status",
      "aria-live": "polite",
      className: joinClassNames(orClasses.paymentStatus, props.className),
    },
    status.waiting
      ? React.createElement("span", {
          className: orClasses.spinner,
          "aria-hidden": "true",
        })
      : null,
    (props.settled ?? status.phase === "settled")
      ? React.createElement(SettledCheckIcon, { key: "settled-icon" })
      : null,
    React.createElement(
      "div",
      {
        className: orClasses.paymentStatusBody,
      },
      titleRow,
      React.createElement(
        "span",
        { className: orClasses.paymentStatusDetail },
        props.statusDetail ?? status.detail,
      ),
    ),
  );
}

export function InvoiceSummary(props: InvoiceSummaryProps): React.ReactElement {
  const {
    amountLabel,
    fiatLabel,
    paymentHashLabel,
    status,
    PaymentStateComponent = PaymentState,
    classNames,
    className,
    ...divProps
  } = props;

  return React.createElement(
    "div",
    {
      ...divProps,
      className: joinClassNames(orClasses.meta, className),
      [OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.meta]: "",
    },
    amountLabel === undefined
      ? null
      : React.createElement(
          "span",
          {
            className: joinClassNames(orClasses.metaItem, classNames?.amount),
          },
          amountLabel,
        ),
    fiatLabel === undefined
      ? null
      : React.createElement(
          "span",
          {
            className: joinClassNames(orClasses.metaItem, classNames?.fiat),
          },
          fiatLabel,
        ),
    paymentHashLabel === undefined
      ? null
      : React.createElement(
          "span",
          {
            className: joinClassNames(orClasses.metaItem, classNames?.paymentHash),
          },
          paymentHashLabel,
        ),
    status === undefined
      ? null
      : React.createElement(PaymentStateComponent, {
          state: status,
          className: classNames?.paymentState,
        }),
  );
}

export function SatsDetail(props: SatsDetailProps): React.ReactElement | null {
  const { amountLabel, fiatLabel, fiatCurrency, className, ...divProps } = props;
  const caption = formatAmountCaption({ amountLabel, fiatLabel, fiatCurrency });

  if (caption === undefined) return null;

  return React.createElement(
    "div",
    {
      ...divProps,
      className: joinClassNames(orClasses.satsDetail, className),
    },
    caption,
  );
}
