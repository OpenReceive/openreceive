// Everything that talks to the mounted OpenReceive routes: the request error
// type, the JSON response reader, prepare/create calls, the status fetcher and
// its polling merge, and the parsers that turn a response body into a
// CheckoutSnapshot. Every URL comes from ./routes.ts, derived from the caller's
// `prefix` — this module never accepts a route of its own.

import { isRecord, nonEmptyString, recordOrEmpty } from "@openreceive/core";
import { assertDisplayInvoice } from "./checkout-invoice.ts";
import { mergeMintedCheckout } from "./checkout-merge.ts";
import {
  optionalRecord,
  optionalSafeInteger,
  requiredSafeInteger,
  requiredString,
} from "./checkout-read.ts";
import { checkoutMonitoring } from "./checkout-state.ts";
import { SWAP_STATUS_UNAVAILABLE } from "./checkout-swap-view.ts";
import { requestHeaders } from "./request-headers.ts";
import { checkoutRoutes, type Routes } from "./routes.ts";
import type {
  CheckoutInvoiceSnapshot,
  CheckoutPaymentMethod,
  CheckoutSnapshot,
  CheckoutStatusRefresh,
  CreateOpenReceiveStatusFetcherOptions,
  PrepareCheckoutOptions,
  RequestCheckoutOptions,
} from "./ui.ts";

/**
 * Typed transport error for OpenReceive browser requests. Carries the server's
 * error semantics (status, shared error code, retryable hint, Retry-After) so
 * callers can back off instead of blind fixed-interval retries — and so hosts
 * can distinguish "retry" from "bug".
 */
/**
 * Consecutive /swaps/status failures before the swap panel says so. One or two
 * blips are ordinary; a run of them means the payer is looking at frozen
 * provider state.
 */
const SWAP_STATUS_FAILURE_LIMIT = 3 as const;

export class BrowserRequestError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryable?: boolean;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    options: {
      readonly status: number;
      readonly code?: string;
      readonly retryable?: boolean;
      readonly retryAfterSeconds?: number;
    },
  ) {
    super(message);
    this.name = "BrowserRequestError";
    this.status = options.status;
    if (options.code !== undefined) this.code = options.code;
    if (options.retryable !== undefined) this.retryable = options.retryable;
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/**
 * Read a fetch Response as JSON with error semantics preserved: non-OK
 * responses throw BrowserRequestError (even when the body is not
 * JSON — a proxy's HTML 502 must not surface as a SyntaxError), and the
 * Retry-After header is captured when present.
 */
export async function readJsonResponse(
  response: {
    readonly ok: boolean;
    readonly status: number;
    readonly headers?: { get(name: string): string | null };
    json(): Promise<unknown>;
  },
  fallbackMessage: string,
): Promise<unknown> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    // Only a NON-OK body may be non-JSON: that is the proxy HTML 502 case this
    // tolerance exists for. An OK response from our own server that is not JSON
    // is a real failure, and swallowing it here resurfaced downstream as a
    // mislabeled "checkout response requires payment_hash".
    if (response.ok) {
      throw new BrowserRequestError(`${fallbackMessage} The server returned a non-JSON body.`, {
        status: response.status,
        retryable: false,
      });
    }
    body = undefined;
  }
  if (!response.ok) {
    const record =
      body !== null && typeof body === "object" ? (body as Record<string, unknown>) : undefined;
    const retryAfterRaw = Number(response.headers?.get?.("retry-after") ?? Number.NaN);
    throw new BrowserRequestError(
      typeof record?.message === "string" ? record.message : fallbackMessage,
      {
        status: response.status,
        ...(typeof record?.code === "string" ? { code: record.code } : {}),
        ...(typeof record?.retryable === "boolean" ? { retryable: record.retryable } : {}),
        ...(Number.isFinite(retryAfterRaw) && retryAfterRaw > 0
          ? { retryAfterSeconds: retryAfterRaw }
          : {}),
      },
    );
  }
  return body;
}

/**
 * How long a status poll may take. The shop cuts its own wallet scan at 9 s, so
 * a healthy answer comes well inside this; polls run one at a time, so one that
 * never answers must not hold back the next.
 */
export const OPENRECEIVE_STATUS_TIMEOUT_MS = 15_000;

/**
 * How long prepare, a new invoice or a swap start may take before the payer is
 * offered Try again. The shop's own worst case is a 9 s wallet scan followed by
 * the wallet or the swap provider answering; past this, nothing is coming.
 */
export const OPENRECEIVE_REQUEST_TIMEOUT_MS = 25_000;

/**
 * POST and read one JSON answer, giving up after `timeoutMs`.
 *
 * Without a limit a request that gets no answer (a mobile network that lost its
 * route, a proxy holding the socket) waits as long as the browser does, and none
 * of Chromium, Firefox or WebKit gave up within 20 s in the browser lab: the
 * payer sat on a spinner, and a stuck status poll stopped all polling. Past the
 * limit the request fails as a retryable 504, which the checkout already words
 * as "try again". The race, not only the abort, enforces it, so a host `fetch`
 * that ignores its signal is held to the limit too. A caller's own abort wins.
 */
export async function fetchJsonWithin(
  fetcher: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  limit: { readonly timeoutMs: number; readonly fallbackMessage: string },
): Promise<unknown> {
  const controller = new AbortController();
  const outer = init.signal ?? undefined;
  const forward = () => controller.abort(outer?.reason);
  if (outer?.aborted) forward();
  else outer?.addEventListener("abort", forward, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new BrowserRequestError(`${limit.fallbackMessage} The server did not answer in time.`, {
          status: 504,
          retryable: true,
        }),
      );
      controller.abort();
    }, limit.timeoutMs);
  });
  try {
    return await Promise.race([
      (async () =>
        readJsonResponse(
          await fetcher(url, { ...init, signal: controller.signal }),
          limit.fallbackMessage,
        ))(),
      late,
    ]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", forward);
  }
}

/**
 * A new invoice or swap start that answers 409 is sent once more.
 *
 * A payer who reloads while the shop is still minting, and picks again, sends a
 * second request that mints too; whichever commits second is refused with 409,
 * because the order already has a live attempt for that method. Asked again,
 * the shop re-serves the attempt that won, so the payer sees it instead of an
 * error. The losing invoice or provider order is never shown to anyone and
 * expires unused. A second 409 (the order was paid meanwhile, say) is the
 * answer, and the picker's status poll brings up the receipt.
 */
export async function retryOnceOnConflict<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof BrowserRequestError) || error.status !== 409) throw error;
    return send();
  }
}

interface NormalizedRequestCheckoutOptions {
  readonly signal?: AbortSignal;
  readonly routes: Routes;
  readonly reference: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly csrfHeader?: string;
  readonly memo?: string;
  readonly metadata?: Record<string, unknown>;
}

function normalizeRequestCheckoutOptions(
  options: RequestCheckoutOptions,
): NormalizedRequestCheckoutOptions {
  const reference = nonEmptyString(options.reference);
  const metadata = optionalRecord(options.metadata);
  return {
    signal: options.signal,
    routes: checkoutRoutes(options.prefix),
    reference: reference ?? "",
    fetch: options.fetch,
    headers: options.headers,
    csrfHeader: options.csrfHeader,
    ...(options.memo === undefined ? {} : { memo: options.memo }),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

export async function requestCheckout(options: RequestCheckoutOptions): Promise<CheckoutSnapshot> {
  const request = normalizeRequestCheckoutOptions(options);
  if (request.reference.length === 0) {
    throw new Error("OpenReceive checkout creation requires reference.");
  }

  const fetcher = request.fetch ?? globalThis.fetch;
  if (fetcher === undefined) {
    throw new Error("OpenReceive checkout creation requires fetch.");
  }

  if (request.memo !== undefined && request.memo.length > 500) {
    throw new Error("OpenReceive memo must be 500 characters or fewer.");
  }

  const requestBody = {
    reference: request.reference,
    ...(request.memo === undefined ? {} : { memo: request.memo }),
    ...(request.metadata === undefined ? {} : { metadata: structuredClone(request.metadata) }),
  };

  const headers = request.headers === undefined ? {} : request.headers;
  const body = (await retryOnceOnConflict(() =>
    fetchJsonWithin(
      fetcher,
      request.routes.checkouts,
      {
        method: "POST",
        signal: request.signal,
        headers: requestHeaders(headers, request.csrfHeader),
        body: JSON.stringify(requestBody),
      },
      { timeoutMs: OPENRECEIVE_REQUEST_TIMEOUT_MS, fallbackMessage: "Could not create checkout." },
    ),
  )) as Record<string, unknown> | undefined;

  const snapshot = checkoutSnapshotFromResponseBody(body);
  const responseInvoice = snapshot.active;
  if (isRecord(responseInvoice) && typeof responseInvoice.invoice === "string") {
    assertDisplayInvoice(responseInvoice.invoice);
  }

  // The mint response carries the bolt11 and nothing else. Folding it into the
  // snapshot the caller already had is what keeps `payment_methods` (and any
  // sibling swap attempt) alive across the mint — see `previous` on
  // RequestCheckoutOptions. With no `previous`, this is the bare snapshot.
  return options.previous === undefined
    ? snapshot
    : mergeMintedCheckout(snapshot, options.previous);
}

/**
 * Lock the host order amount and load payment methods without minting Lightning.
 * Bitcoin selection later calls {@link requestCheckout} to mint (or reuse) a bolt11.
 */
export async function prepareCheckout(options: PrepareCheckoutOptions): Promise<CheckoutSnapshot> {
  const request = normalizeRequestCheckoutOptions(options);
  if (request.reference.length === 0) {
    throw new Error("OpenReceive checkout prepare requires reference.");
  }

  const fetcher = request.fetch ?? globalThis.fetch;
  if (fetcher === undefined) {
    throw new Error("OpenReceive checkout prepare requires fetch.");
  }

  const headers = request.headers === undefined ? {} : request.headers;
  const body = await fetchJsonWithin(
    fetcher,
    request.routes.checkoutsPrepare,
    {
      method: "POST",
      signal: request.signal,
      headers: requestHeaders(headers, request.csrfHeader),
      body: JSON.stringify({ reference: request.reference }),
    },
    { timeoutMs: OPENRECEIVE_REQUEST_TIMEOUT_MS, fallbackMessage: "Could not prepare checkout." },
  );

  return checkoutLockSnapshotFromPrepareBody(body, request.reference);
}

export function createStatusFetcher(
  options: CreateOpenReceiveStatusFetcherOptions,
): CheckoutStatusRefresh {
  // Track the latest refreshed snapshot so repeated calls on the same fetcher
  // (headless polling loops) see current swap state, not the creation snapshot —
  // otherwise the terminal-state guard below never fires and every tick keeps
  // hitting /swaps/status after the provider is already terminal.
  let snapshot = options.snapshot;
  // Consecutive /swaps/status failures on this fetcher. Reset by any success.
  let swapStatusFailures = 0;
  const routes = checkoutRoutes(options.prefix);
  return async (reference) => {
    if (reference.length === 0) {
      throw new Error("OpenReceive status refresh requires reference.");
    }

    const fetcher = options.fetch ?? globalThis.fetch;
    if (fetcher === undefined) {
      throw new Error("OpenReceive status refresh requires fetch.");
    }

    const headers = options.headers === undefined ? {} : options.headers;
    const check = async (paymentHash: string): Promise<Record<string, unknown>> =>
      recordOrEmpty(
        await fetchJsonWithin(
          fetcher,
          routes.paymentsCheck,
          {
            method: "POST",
            headers: requestHeaders(headers, options.csrfHeader),
            body: JSON.stringify({ reference, payment_hash: paymentHash }),
          },
          {
            timeoutMs: OPENRECEIVE_STATUS_TIMEOUT_MS,
            fallbackMessage: "Could not refresh invoice status.",
          },
        ),
      );
    // The method picker has no attempt of its own. When the order has one
    // (the page was reloaded, or reopened from the background, after a pick),
    // prepare names it and the picker watches it, so a payer who paid just
    // before the page came back is shown the receipt without picking again.
    if (snapshot.active?.rail === "checkout_lock") {
      const watched = snapshot.pending_payment_hash;
      if (watched === undefined || !PAYMENT_HASH.test(watched)) return snapshot;
      const paid = paidSnapshotFromCheck(await check(watched), snapshot);
      if (paid === undefined) return null;
      snapshot = paid;
      return snapshot;
    }
    const activePaymentHash =
      nonEmptyString(snapshot.active?.payment_hash) ?? nonEmptyString(snapshot.active?.invoice_id);
    if (activePaymentHash === undefined || !PAYMENT_HASH.test(activePaymentHash)) {
      return snapshot;
    }
    const next = structuredClone(snapshot);
    if (next.active === undefined) return next;
    let active = next.active;
    let payment: Record<string, unknown> = {};
    let paymentError: unknown;
    // Whether this tick learned anything: an answer from either endpoint, or
    // the swap panel's "status unavailable" flag going up. See the throw below.
    let answered = false;
    let swapStatusError: unknown;
    let flaggedUnavailable = false;
    if (checkoutMonitoring(active).payment) {
      try {
        payment = await check(activePaymentHash);
        answered = true;
        // Paid by another attempt: a swap deposit open while its Lightning
        // invoice was paid, or a second invoice for an order paid by the first.
        // The receipt replaces the screen; asking for more money does not.
        const paidElsewhere = paidSnapshotFromCheck(payment, snapshot);
        if (
          paidElsewhere !== undefined &&
          paidElsewhere.active?.payment_hash !== activePaymentHash.toLowerCase()
        ) {
          snapshot = paidElsewhere;
          return snapshot;
        }
        const state = nonEmptyString(payment.status) ?? "pending";
        const paidAt = optionalSafeInteger(payment.paid_at, "paid_at");
        active = {
          ...active,
          transaction_state: state === "not_found" ? "pending" : state,
          ...(paidAt === undefined ? {} : { settled_at: paidAt }),
        };
      } catch (error) {
        // Provider recovery must remain reachable during wallet outages too.
        paymentError = error;
      }
    }
    if (active.rail === "swap" && checkoutMonitoring(active).provider) {
      try {
        const swapStatus = await fetchJsonWithin(
          fetcher,
          routes.swapsStatus,
          {
            method: "POST",
            headers: requestHeaders(headers, options.csrfHeader),
            body: JSON.stringify({ reference, payment_hash: activePaymentHash }),
          },
          {
            timeoutMs: OPENRECEIVE_STATUS_TIMEOUT_MS,
            fallbackMessage: "Could not refresh swap status.",
          },
        );
        active = mergeSwapStatusIntoInvoice(active, recordOrEmpty(swapStatus));
        swapStatusFailures = 0;
        answered = true;
      } catch (error) {
        swapStatusError = error;
        swapStatusFailures += 1;
        const definitive = error instanceof BrowserRequestError && error.retryable === false;
        if (
          active.swap !== undefined &&
          (definitive || swapStatusFailures >= SWAP_STATUS_FAILURE_LIMIT)
        ) {
          flaggedUnavailable = active.swap.attention_reason !== SWAP_STATUS_UNAVAILABLE;
          active = {
            ...active,
            swap: { ...active.swap, attention: true, attention_reason: SWAP_STATUS_UNAVAILABLE },
          };
        }
        if (paymentError === undefined && !checkoutMonitoring(active).payment) paymentError = error;
      }
    }
    // A swap keeps its snapshot through a failure on ONE side: the provider's
    // recovery screens must stay readable through a wallet outage, and the
    // wallet's answer through a provider outage. When every request of the
    // tick failed and the snapshot gained nothing, there is nothing to hand
    // back, and returning the old snapshot told the poll all was well: it never
    // backed off, never waited the Retry-After the server sent, and the host's
    // `onError` never heard of an outage. The tick that raises the "status
    // unavailable" flag is the exception: that snapshot is news, so it is
    // delivered, and the ticks after it fail like any other.
    const failure = paymentError ?? swapStatusError;
    if (active.swap !== undefined && failure !== undefined && !answered && !flaggedUnavailable) {
      throw failure;
    }
    const state = active.transaction_state;
    const paymentMethods = normalizePaymentMethods(payment.payment_methods);
    // Sibling attempts stay in the snapshot: an order can hold a live swap next
    // to a still-valid Lightning invoice, and dropping the sibling forced a
    // fresh POST /checkouts when the payer switched back to Lightning.
    const others = next.invoices.filter(
      (entry) => entry.invoice_id !== active.invoice_id && entry.rail !== "checkout_lock",
    );
    snapshot = {
      ...next,
      active,
      invoices: [active, ...others],
      status:
        state === "settled"
          ? "paid"
          : state === "expired" || state === "failed"
            ? "expired"
            : "open",
      ...(paymentMethods === undefined ? {} : { payment_methods: paymentMethods }),
    };
    if (paymentError !== undefined && active.swap === undefined) throw paymentError;
    return snapshot;
  };
}

/** Fold a bare PublicSwap status body into the invoice's swap snapshot. */
function mergeSwapStatusIntoInvoice<
  Invoice extends Pick<CheckoutInvoiceSnapshot, "swap" | "expires_at">,
>(invoice: Invoice, status: Record<string, unknown>): Invoice {
  const swap = invoice.swap;
  if (swap === undefined) return invoice;
  const merged: Record<string, unknown> = { ...swap };
  // A status that answered clears the flag this checkout set when it could not
  // read one; the server's own attention fields below still win.
  if (swap.attention_reason === SWAP_STATUS_UNAVAILABLE) {
    delete merged.attention;
    delete merged.attention_reason;
  }
  const providerState = nonEmptyString(status.provider_state);
  if (providerState !== undefined) merged.provider_state = providerState;
  const providerExpiresAt = optionalSafeInteger(status.provider_expires_at, "provider_expires_at");
  if (providerExpiresAt !== undefined) merged.provider_expires_at = providerExpiresAt;
  for (const key of [
    "deposit_tx_id",
    "payout_tx_id",
    "refund_tx_id",
    "refund_reason",
    "refund_amount",
    "deposit_received_amount",
    "refund_address",
    "attention_reason",
  ]) {
    if (typeof status[key] === "string") merged[key] = status[key];
  }
  if (typeof status.attention === "boolean") merged.attention = status.attention;
  return {
    ...invoice,
    swap: merged as unknown as NonNullable<CheckoutInvoiceSnapshot["swap"]>,
    ...(providerExpiresAt === undefined ? {} : { expires_at: providerExpiresAt }),
  };
}

function checkoutLockSnapshotFromPrepareBody(
  body: unknown,
  fallbackReference: string,
): CheckoutSnapshot {
  const record = recordOrEmpty(body);
  // One reader style for one response from our own server: the prepare body's
  // own reference is authoritative, and the caller's value is the fallback only
  // when the server omitted it entirely.
  const reference = requiredString(record.reference ?? fallbackReference, "reference");
  const amountMsats = requiredSafeInteger(record.amount_msats, "amount_msats");
  const lockId = `lock:${reference}`;
  const lockInvoice: CheckoutInvoiceSnapshot = {
    invoice_id: lockId,
    rail: "checkout_lock",
    amount_msats: amountMsats,
    transaction_state: "pending",
    workflow_state: "invoice_created",
  };
  // No String() coercion of our own wire fields: the pair is included only when
  // BOTH halves are really there, so a malformed quote cannot paper itself over
  // as an empty-string currency that the spread below then silently drops.
  const fiatQuote = record.fiat_quote;
  const fiatRecord = isRecord(fiatQuote) && isRecord(fiatQuote.fiat) ? fiatQuote.fiat : undefined;
  const fiatCurrency = nonEmptyString(fiatRecord?.currency);
  const fiatValue = nonEmptyString(fiatRecord?.value);
  const fiat =
    fiatCurrency === undefined || fiatValue === undefined
      ? undefined
      : { currency: fiatCurrency, value: fiatValue };
  const paymentMethods = normalizePaymentMethods(record.payment_methods);
  const description = nonEmptyString(record.description);
  if (isRecord(record.paid)) {
    return paidSnapshotFromPrepare(record.paid, {
      reference,
      amountMsats,
      fiat,
      paymentMethods,
      description,
    });
  }
  const pending = nonEmptyString(record.pending_payment_hash)?.toLowerCase();
  return {
    checkout_id: lockId,
    reference: reference,
    status: "open",
    amount_msats: amountMsats,
    ...(fiat === undefined ? {} : { fiat }),
    active: lockInvoice,
    invoices: [lockInvoice],
    ...(paymentMethods === undefined ? {} : { payment_methods: paymentMethods }),
    ...(description === undefined ? {} : { description }),
    ...(pending === undefined || !PAYMENT_HASH.test(pending)
      ? {}
      : { pending_payment_hash: pending }),
  };
}

const PAYMENT_HASH = /^[0-9a-f]{64}$/i;

/**
 * The receipt, when a `payments/check` answer says the order is paid (its
 * `paid` object names the attempt that paid it). Undefined while it is not.
 */
function paidSnapshotFromCheck(
  payment: Record<string, unknown>,
  current: CheckoutSnapshot,
): CheckoutSnapshot | undefined {
  if (!isRecord(payment.paid)) return undefined;
  const paymentMethods = normalizePaymentMethods(payment.payment_methods);
  return paidSnapshotFromPrepare(payment.paid, {
    reference: current.reference,
    amountMsats: current.amount_msats,
    fiat: current.fiat,
    paymentMethods: paymentMethods ?? current.payment_methods,
    description: current.description,
  });
}

/**
 * The reference was paid on an earlier visit, so the checkout opens on the
 * receipt. Without this the payer who already paid was offered the methods,
 * and the first one they picked answered an error.
 */
function paidSnapshotFromPrepare(
  paid: Record<string, unknown>,
  order: {
    readonly reference: string;
    readonly amountMsats: number;
    readonly fiat: CheckoutSnapshot["fiat"];
    readonly paymentMethods: CheckoutSnapshot["payment_methods"];
    readonly description: string | undefined;
  },
): CheckoutSnapshot {
  const paymentHash = requiredString(paid.payment_hash, "paid.payment_hash");
  const paidAt = optionalSafeInteger(paid.paid_at, "paid.paid_at");
  const bolt11 = nonEmptyString(paid.bolt11);
  const receipt: CheckoutInvoiceSnapshot = {
    invoice_id: paymentHash,
    rail: paid.rail === "swap" ? "swap" : "lightning",
    payment_hash: paymentHash,
    amount_msats: order.amountMsats,
    transaction_state: "settled",
    workflow_state: "paid",
    ...(bolt11 === undefined ? {} : { invoice: bolt11 }),
    ...(paidAt === undefined ? {} : { settled_at: paidAt }),
  };
  return {
    checkout_id: paymentHash,
    reference: order.reference,
    status: "paid",
    amount_msats: order.amountMsats,
    ...(order.fiat === undefined ? {} : { fiat: order.fiat }),
    ...(paidAt === undefined ? {} : { paid_at: paidAt }),
    active: receipt,
    invoices: [receipt],
    ...(order.paymentMethods === undefined ? {} : { payment_methods: order.paymentMethods }),
    ...(order.description === undefined ? {} : { description: order.description }),
  };
}

function checkoutSnapshotFromResponseBody(body: unknown): CheckoutSnapshot {
  const record = recordOrEmpty(body);
  const wrapped = recordOrEmpty(record.checkout);
  // `payment_methods` is a SIBLING of `checkout` in the create response, the
  // way it is in prepare and payments/check. Reading it here is what lets a
  // mint carry the pay-in catalog on its own; `previous` then only has to
  // carry snapshot continuity (sibling attempts), not rescue the catalog.
  const paymentMethods = normalizePaymentMethods(record.payment_methods);
  // A SIBLING of `checkout`, like `payment_methods`: the display string belongs
  // to the checkout call, not to the `Checkout` object the swap routes share.
  const description = nonEmptyString(record.description);
  return {
    ...checkoutSnapshot(wrapped),
    ...(paymentMethods === undefined ? {} : { payment_methods: paymentMethods }),
    ...(description === undefined ? {} : { description }),
  };
}

function checkoutSnapshot(checkout: Record<string, unknown>): CheckoutSnapshot {
  const paymentHash = requiredString(checkout.payment_hash, "payment_hash");
  const reference = requiredString(checkout.reference, "reference");
  const amountMsats = requiredSafeInteger(checkout.amount_msats, "amount_msats");
  const invoice: CheckoutInvoiceSnapshot = {
    invoice_id: paymentHash,
    rail: "lightning",
    invoice: requiredString(checkout.bolt11, "bolt11"),
    payment_hash: paymentHash,
    amount_msats: amountMsats,
    transaction_state: "pending",
    workflow_state: "invoice_created",
    expires_at: requiredSafeInteger(checkout.expires_at, "expires_at"),
    ...(isRecord(checkout.fiat_quote) || checkout.fiat_quote === null
      ? { fiat_quote: checkout.fiat_quote as CheckoutInvoiceSnapshot["fiat_quote"] }
      : {}),
  };
  return {
    checkout_id: paymentHash,
    reference: reference,
    status: "open",
    amount_msats: amountMsats,
    active: invoice,
    invoices: [invoice],
    ...(invoice.fiat_quote?.fiat === undefined
      ? {}
      : {
          fiat: {
            currency: requiredString(invoice.fiat_quote.fiat.currency, "fiat.currency"),
            value: requiredString(invoice.fiat_quote.fiat.value, "fiat.value"),
          },
        }),
  };
}

function normalizePaymentMethods(value: unknown): readonly CheckoutPaymentMethod[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map(normalizePaymentMethod);
}

/**
 * One payment-methods entry from our own server. A method missing a required
 * field THROWS rather than vanishing from the grid: a silently dropped method
 * is a payment route the payer never sees and nobody ever hears about, which is
 * exactly the failure the trust model says to surface instead of swallow.
 */
function normalizePaymentMethod(input: unknown): CheckoutPaymentMethod {
  const record = recordOrEmpty(input);
  // Empty provider means the asset is known but no LSC provider offered it, so
  // this one is required-but-possibly-empty rather than required-non-empty.
  const provider = record.provider;
  if (typeof provider !== "string") {
    throw new TypeError("payment method provider must be a string");
  }
  const unavailableReason = nonEmptyString(record.unavailable_reason);
  const unavailableMessage = nonEmptyString(record.unavailable_message);
  const payAmount = nonEmptyString(record.pay_amount);
  const minimumPayAmount = nonEmptyString(record.minimum_pay_amount);
  const maximumPayAmount = nonEmptyString(record.maximum_pay_amount);
  const minimumInvoiceAmountMsats = optionalSafeInteger(
    record.minimum_invoice_amount_msats,
    "minimum_invoice_amount_msats",
  );
  const maximumInvoiceAmountMsats = optionalSafeInteger(
    record.maximum_invoice_amount_msats,
    "maximum_invoice_amount_msats",
  );
  return {
    pay_in_asset: requiredString(record.pay_in_asset, "pay_in_asset"),
    label: requiredString(record.label, "label"),
    network_label: requiredString(record.network_label, "network_label"),
    provider,
    available: record.available === true,
    ...(unavailableReason === undefined ? {} : { unavailable_reason: unavailableReason }),
    ...(unavailableMessage === undefined ? {} : { unavailable_message: unavailableMessage }),
    ...(payAmount === undefined ? {} : { pay_amount: payAmount }),
    ...(minimumPayAmount === undefined ? {} : { minimum_pay_amount: minimumPayAmount }),
    ...(maximumPayAmount === undefined ? {} : { maximum_pay_amount: maximumPayAmount }),
    ...(minimumInvoiceAmountMsats === undefined
      ? {}
      : { minimum_invoice_amount_msats: minimumInvoiceAmountMsats }),
    ...(maximumInvoiceAmountMsats === undefined
      ? {}
      : { maximum_invoice_amount_msats: maximumInvoiceAmountMsats }),
  };
}
