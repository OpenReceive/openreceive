import { nonEmptyString, recordOrEmpty } from "@openreceive/core";
import { mergeAttemptIntoSnapshot } from "./checkout-merge.ts";
import { optionalSafeInteger } from "./checkout-read.ts";
import { createCheckoutSnapshotFromInvoice } from "./checkout-state.ts";
import { isSwapRefundState } from "./checkout-swap-view.ts";
import {
  fetchJsonWithin,
  OPENRECEIVE_REQUEST_TIMEOUT_MS,
  requestCheckout,
  retryOnceOnConflict,
} from "./checkout-transport.ts";
import { resolveBrowserLogger, sanitizeBrowserLogEntry } from "./console-logger.ts";
import { requestHeaders } from "./request-headers.ts";
import { checkoutRoutes, type Routes } from "./routes.ts";
import type {
  BrowserLoggerOption,
  BrowserLogLevel,
  CheckoutInvoiceSnapshot,
  CheckoutSnapshot,
} from "./ui.ts";

/**
 * What every swap call needs: the fetch to use, and the mount `prefix` its
 * route is derived from (see {@link checkoutRoutes}). `prefix` is the only
 * URL input — no call in this module takes a route of its own.
 */
export interface SwapRequestOptions {
  readonly signal?: AbortSignal;
  readonly fetch: typeof globalThis.fetch;
  readonly prefix: string;
  readonly logger?: BrowserLoggerOption;
  readonly headers?: Readonly<Record<string, string>>;
  /** Header name the page's `<meta name="csrf-token">` is sent under — see {@link requestHeaders}. */
  readonly csrfHeader?: string;
}

/**
 * POST JSON through the mounted swap route set.
 *
 * `action` selects the route client-side and is never sent: the shipped schemas
 * are `additionalProperties: false`, so an extra key is a 400. Only the actions
 * listed here are routed — an unrecognized one throws rather than silently
 * posting to `${prefix}/payments/check`. Swap starts go through
 * `startSwapRequest`, which owns the /swaps route and its audit events.
 */
export async function postJson(
  options: SwapRequestOptions & { readonly body: Record<string, unknown> },
): Promise<unknown> {
  const { body } = options;
  const routes = checkoutRoutes(options.prefix);
  const reference = nonEmptyString(body.reference);
  const action = nonEmptyString(body.action);
  if (action !== undefined && action !== "swap_quote" && action !== "refund_swap") {
    throw new Error(`Unrecognized checkout action ${action}.`);
  }
  emitSwapActionLog(options.logger, "requested", body);

  try {
    const result =
      action === "swap_quote"
        ? await requestJson(options, routes.swapsQuote, {
            reference: reference,
            pay_in_asset: body.pay_in_asset,
          })
        : action === "refund_swap"
          ? await refundRequest(options, routes, body, reference)
          : await requestJson(options, routes.paymentsCheck, withoutAction(body));
    if (action === "refund_swap") {
      emitSwapActionLog(options.logger, "succeeded", body, swapActionResultFields(result));
    }
    return result;
  } catch (error) {
    emitSwapActionLog(options.logger, "failed", body, {
      error_message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export function normalizeSwapStartInvoice(body: unknown): CheckoutInvoiceSnapshot {
  const outer = recordOrEmpty(body);
  const swap = recordOrEmpty(outer.swap ?? body);
  const checkout = recordOrEmpty(swap.checkout);
  const paymentHash = nonEmptyString(swap.payment_hash ?? checkout.payment_hash);
  if (
    paymentHash === undefined ||
    nonEmptyString(swap.provider) === undefined ||
    nonEmptyString(swap.pay_in_asset) === undefined ||
    nonEmptyString(swap.deposit_address) === undefined ||
    nonEmptyString(swap.deposit_amount) === undefined ||
    nonEmptyString(swap.provider_state) === undefined ||
    typeof swap.provider_expires_at !== "number"
  ) {
    throw new Error("Swap response did not include provider instructions.");
  }
  // Optional echo of the checkout's own amount, which the client already knows.
  const amountMsats = optionalSafeInteger(checkout.amount_msats, "amount_msats");
  // The host's fiat amount, which the deposit panel's Total row shows rather
  // than the provider's own rounding of it.
  const fiat = recordOrEmpty(recordOrEmpty(checkout.fiat_quote).fiat);
  const fiatCurrency = nonEmptyString(fiat.currency);
  const fiatValue = nonEmptyString(fiat.value);
  return {
    invoice_id: paymentHash,
    rail: "swap",
    payment_hash: paymentHash,
    ...(amountMsats === undefined ? {} : { amount_msats: amountMsats }),
    ...(fiatCurrency === undefined || fiatValue === undefined
      ? {}
      : { fiat_quote: { fiat: { currency: fiatCurrency, value: fiatValue } } }),
    transaction_state: "pending",
    workflow_state: "invoice_created",
    expires_at: swap.provider_expires_at,
    swap: {
      provider: swap.provider as string,
      pay_in_asset: swap.pay_in_asset as string,
      deposit_address: swap.deposit_address as string,
      deposit_amount: swap.deposit_amount as string,
      provider_state: swap.provider_state as NonNullable<
        CheckoutInvoiceSnapshot["swap"]
      >["provider_state"],
      provider_expires_at: swap.provider_expires_at,
      ...copyOptionalSwapFields(swap),
    },
  };
}

/**
 * Start a swap on the mounted /swaps route. This is the only swap-start path,
 * so the swap.start.* audit events are emitted here — routing it through
 * postJson would log a start while posting somewhere else.
 */
export async function startSwapRequest(
  options: SwapRequestOptions & {
    readonly reference: string;
    readonly payInAsset: string;
  },
): Promise<CheckoutInvoiceSnapshot> {
  const logBody = {
    action: "start_swap",
    reference: options.reference,
    pay_in_asset: options.payInAsset,
  };
  emitSwapActionLog(options.logger, "requested", logBody);
  try {
    const body = await retryOnceOnConflict(() =>
      requestJson(options, checkoutRoutes(options.prefix).swaps, {
        reference: options.reference,
        pay_in_asset: options.payInAsset,
      }),
    );
    emitSwapActionLog(options.logger, "succeeded", logBody, swapActionResultFields(body));
    return normalizeSwapStartInvoice(body);
  } catch (error) {
    emitSwapActionLog(options.logger, "failed", logBody, {
      error_message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * Read one swap attempt by payment hash, as a normalized invoice snapshot.
 *
 * THIS IS THE ONLY WAY BACK TO AN ATTEMPT THE BROWSER NO LONGER HOLDS.
 * `POST /checkouts/prepare` answers with the amount and the pay-in catalog and
 * NO attempts, so a checkout rebuilt from a reference alone opens on the
 * payment-method grid — and re-selecting the same asset only re-serves the
 * committed attempt while it is still live and comfortably before expiry, after
 * which it mints a second deposit address. `/swaps/status` selects one attempt
 * and applies no reuse test, so it still answers for a deposit that stopped
 * being payable hours ago. That is what a payer told to bookmark a refund
 * screen actually needs; see docs/guides/swap-refunds.md.
 *
 * Rejects like its siblings — a `BrowserRequestError` carrying `status`, so a
 * caller can tell an unknown attempt (404) from an outage. {@link
 * resumeSwapAttempt} is the forgiving wrapper the renderers use.
 */
export async function requestSwapStatus(
  options: SwapRequestOptions & {
    readonly reference: string;
    readonly paymentHash: string;
  },
): Promise<CheckoutInvoiceSnapshot> {
  const body = await requestJson(options, checkoutRoutes(options.prefix).swapsStatus, {
    reference: options.reference,
    payment_hash: options.paymentHash,
  });
  return normalizeSwapStartInvoice(body);
}

/**
 * A prepared snapshot, with the host's remembered swap attempt folded back in.
 *
 * A FAILURE IS SILENCE, NOT AN ERROR. The payment hash comes from the host's
 * own storage, which can hold a stale note — an attempt on another visitor's
 * order, or one the server will no longer serve. Neither is a reason to put an
 * error screen in front of a payer who can still start a fresh payment, so the
 * prepared snapshot is returned unchanged and the checkout opens on the method
 * grid exactly as it would have.
 *
 * Shared rather than written twice: React and the custom element both need it
 * for `resumePaymentHash`, and the rule above is the part that would drift.
 */
export async function resumeSwapAttempt(
  options: SwapRequestOptions & {
    readonly reference: string;
    readonly paymentHash: string;
    readonly snapshot: CheckoutSnapshot;
  },
): Promise<CheckoutSnapshot> {
  if (options.paymentHash.length === 0) return options.snapshot;
  try {
    const invoice = await requestSwapStatus(options);
    return mergeAttemptIntoSnapshot(invoice, options.snapshot);
  } catch {
    return options.snapshot;
  }
}

/**
 * Open a refund-only checkout: ONE `swaps/status` request for the attempt,
 * answered with a snapshot to render and poll, or `null` when there is
 * nothing to show.
 *
 * `null` covers every case but a refund: a swap nobody deposited to, one that
 * completed, an attempt the server will not serve, an outage. None of them is
 * an error on a page whose order is closed, so the caller renders nothing.
 *
 * THE SNAPSHOT'S INVOICE SIDE IS CLOSED ON PURPOSE (`transaction_state:
 * "expired"`). A swap whose provider is refunding will not pay its Lightning
 * invoice, and the order around it may be paid through another attempt:
 * `payments/check` would answer `paid` and the stock status fetcher would put
 * that order's receipt over the refund screen. With the invoice side closed
 * the fetcher skips `payments/check` and asks `swaps/status` alone, and the
 * watcher stops at `refunded`. tests/browser-status.test.mjs pins both.
 */
export async function openRefundOnlyCheckout(
  options: SwapRequestOptions & {
    readonly reference: string;
    readonly paymentHash: string;
  },
): Promise<CheckoutSnapshot | null> {
  if (options.reference.length === 0 || options.paymentHash.length === 0) return null;
  let invoice: CheckoutInvoiceSnapshot;
  try {
    invoice = await requestSwapStatus(options);
  } catch {
    return null;
  }
  if (!isSwapRefundState(invoice.swap?.provider_state)) return null;
  return createCheckoutSnapshotFromInvoice(
    { ...invoice, transaction_state: "expired" },
    { reference: options.reference },
  );
}

/**
 * Resume the host-selected rail; old callers continue to use swap recovery.
 *
 * Like {@link resumeSwapAttempt}, a Lightning resume never rejects: what comes
 * back is the prepared snapshot when there is nothing to reopen.
 */
export async function resumeCheckoutAttempt(
  options: SwapRequestOptions & {
    readonly reference: string;
    readonly paymentHash: string;
    readonly rail?: "lightning" | "swap";
    readonly snapshot: CheckoutSnapshot;
  },
): Promise<CheckoutSnapshot> {
  if (options.rail !== "lightning") return resumeSwapAttempt(options);
  if (options.paymentHash.length === 0) return options.snapshot;
  // The host rendered the hash from a row that was still pending, and prepare
  // has since found the payment: the prepared snapshot is the receipt. A create
  // for a paid order is refused (409), which put an error screen in front of a
  // payer who had just paid.
  if (options.snapshot.status === "paid") return options.snapshot;
  // The host only supplies a pending, unexpired Lightning attempt. The normal
  // serialized create path reuses it and preserves the prepared method catalog.
  try {
    return await requestCheckout({ ...options, previous: options.snapshot });
  } catch {
    // The payment can land, or the wallet can be away, between prepare and
    // here. The payer keeps the checkout that prepare opened: the method grid.
    return options.snapshot;
  }
}

/**
 * Review-or-confirm a swap refund for one attempt, and return the normalized
 * swap invoice — carrying the staged refund address on review.
 *
 * `paymentHash` is what the route takes, so it is what this takes. Resolving an
 * attempt id to a hash is the job of whoever holds the snapshot: the controller
 * does it in {@link CheckoutController.stageSwapRefund}, which is what an
 * integration should be calling.
 */
export async function requestSwapRefund(
  options: SwapRequestOptions & {
    readonly reference?: string;
    readonly paymentHash: string;
    readonly refundAddress: string;
    readonly confirm: boolean;
  },
): Promise<CheckoutInvoiceSnapshot> {
  const body = await postJson({
    fetch: options.fetch,
    prefix: options.prefix,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(options.csrfHeader === undefined ? {} : { csrfHeader: options.csrfHeader }),
    body: {
      ...(options.reference === undefined ? {} : { reference: options.reference }),
      payment_hash: options.paymentHash,
      action: "refund_swap",
      refund_address: options.refundAddress,
      confirm: options.confirm,
    },
  });
  return normalizeSwapStartInvoice(body);
}

async function refundRequest(
  options: SwapRequestOptions,
  routes: Routes,
  body: Record<string, unknown>,
  reference: string | undefined,
): Promise<unknown> {
  if (reference === undefined) throw new Error("Swap refund requires reference.");
  const refundAddress = nonEmptyString(body.refund_address);
  if (refundAddress === undefined) throw new Error("Swap refund requires refund_address.");
  const paymentHash = nonEmptyString(body.payment_hash);
  if (paymentHash === undefined) throw new Error("Swap refund requires payment_hash.");
  if (body.confirm === true) {
    const status = recordOrEmpty(
      await requestJson(options, routes.swapsRefunds, {
        reference: reference,
        payment_hash: paymentHash,
        refund_address: refundAddress,
      }),
    );
    return { swap: status };
  }
  const status = recordOrEmpty(
    await requestJson(options, routes.swapsStatus, {
      reference: reference,
      payment_hash: paymentHash,
    }),
  );
  // Review, not submit: the staged address rides back on the snapshot so the
  // panel can show it for confirmation. Confirmation is a browser UX step —
  // authorization and provider-state refresh happen on the host when the
  // confirmed refund request is submitted.
  return { swap: { ...status, refund_address: refundAddress } };
}

function withoutAction(body: Record<string, unknown>): Record<string, unknown> {
  const { action: _action, ...rest } = body;
  return rest;
}

async function requestJson(
  options: SwapRequestOptions,
  url: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  // Bare call on a local, never `options.fetch(...)`: invoking window.fetch as
  // a method of the options object rebinds `this` and the browser throws
  // "Illegal invocation".
  const fetcher = options.fetch;
  return fetchJsonWithin(
    fetcher,
    url,
    {
      method: "POST",
      signal: options.signal,
      headers: requestHeaders(options.headers, options.csrfHeader),
      body: JSON.stringify(body),
    },
    { timeoutMs: OPENRECEIVE_REQUEST_TIMEOUT_MS, fallbackMessage: "OpenReceive request failed." },
  );
}

function copyOptionalSwapFields(
  swap: Record<string, unknown>,
): Partial<NonNullable<CheckoutInvoiceSnapshot["swap"]>> {
  const output: Record<string, unknown> = {};
  for (const key of [
    "deposit_memo",
    "deposit_tx_id",
    "payout_tx_id",
    "refund_tx_id",
    "refund_reason",
    "refund_amount",
    "attention",
    "attempt_id",
    "provider_order_id",
    "refund_address",
    "attention_reason",
    "deposit_received_amount",
    "fee",
  ]) {
    if (swap[key] !== undefined) output[key] = swap[key];
  }
  return output as Partial<NonNullable<CheckoutInvoiceSnapshot["swap"]>>;
}

function emitSwapActionLog(
  logger: BrowserLoggerOption | undefined,
  outcome: "requested" | "succeeded" | "failed",
  body: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): void {
  const sink = resolveBrowserLogger(logger);
  if (sink === undefined) return;
  const action = nonEmptyString(body.action);
  if (action !== "start_swap" && action !== "refund_swap") return;
  const event = action === "start_swap" ? `swap.start.${outcome}` : `swap.refund.${outcome}`;
  const level: BrowserLogLevel =
    outcome === "failed" ? "warn" : outcome === "requested" ? "debug" : "info";
  try {
    sink(
      sanitizeBrowserLogEntry({
        level,
        event,
        message: `${action === "start_swap" ? "Swap start" : "Swap refund"} ${outcome}.`,
        reference: nonEmptyString(body.reference),
        pay_in_asset: nonEmptyString(body.pay_in_asset),
        ...(action === "refund_swap" ? { confirm: body.confirm === true } : {}),
        ...extra,
      }),
    );
  } catch {
    // Diagnostics never affect payer actions.
  }
}

function swapActionResultFields(body: unknown): Record<string, unknown> {
  const swap = recordOrEmpty(recordOrEmpty(body).swap ?? body);
  return {
    payment_hash: nonEmptyString(swap.payment_hash),
    provider_state: nonEmptyString(swap.provider_state),
    attention: typeof swap.attention === "boolean" ? swap.attention : undefined,
  };
}
