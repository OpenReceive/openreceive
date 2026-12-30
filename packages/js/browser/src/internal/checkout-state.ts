// One checkout state, derived: snapshot + now -> CheckoutState, the phase
// machine that decides settled/terminal/paid, the status model the UI renders,
// and the conversions back to a snapshot the swap re-key and the element's
// attribute path need.
//
// There is exactly ONE flattening rule here. React used to carry a second copy
// (toCheckoutDisplayData -> createCheckoutDisplayModel -> toCheckoutViewModel)
// that disagreed with this one about fiat, about the amount fallback, about the
// error message, and about whether a swap gets a `lightning:` URI. Those four
// reconciliations are commented individually below; do not reintroduce a second
// path.

import { deriveCheckoutStateLabels, formatCountdown } from "./checkout-format.ts";
import { createLightningUri } from "./checkout-invoice.ts";
import { checkoutLogFields, emitBrowserLog, emitBrowserSwapTransition } from "./checkout-log.ts";
import { requiredInvoiceRail, requiredString } from "./checkout-read.ts";
import { isTerminalSwapProviderState } from "./checkout-swap-view.ts";
import {
  type CheckoutInvoiceSnapshot,
  type CheckoutPhase,
  type CheckoutSnapshot,
  type CheckoutState,
  type CheckoutStatusModel,
  type CheckoutStatusModelInput,
  type CreateCheckoutStateOptions,
  checkoutLabels,
  OPENRECEIVE_LIGHTNING_REUSE_BUFFER_SECONDS,
} from "./ui.ts";
import { resolveNow, type UnixSeconds } from "./unix-seconds.ts";
import { getPaymentStatusText } from "./wizard.ts";

/**
 * Choose the invoice the checkout UI should treat as primary.
 *
 * Prefers the active payable invoice; otherwise a bolt11-bearing invoice (Lightning),
 * preferring one that has settled. After a swap settles alongside a Lightning invoice,
 * the newest entry is often the settled swap shadow (rail "swap", no public bolt11) —
 * fall back to the payable Lightning invoice for QR/copy display.
 *
 * When Lightning was never minted (deferred create + swap-only), return the swap invoice
 * so settlement still drives paid/`onSettled` UI even though bolt11 is omitted.
 *
 * `checkout_lock` rails are deferred placeholders and are skipped. Returns `undefined`
 * only when the checkout still has only a checkout_lock (or no invoices).
 */
export function selectCheckoutDisplayInvoice(
  snapshot: CheckoutSnapshot,
): CheckoutInvoiceSnapshot | undefined {
  // Skip checkout_lock (deferred placeholder) — it has no bolt11 to display.
  if (snapshot.active !== undefined && snapshot.active.rail !== "checkout_lock") {
    return snapshot.active;
  }
  const nonLock = snapshot.invoices.filter((invoice) => invoice.rail !== "checkout_lock");
  const withBolt11 = nonLock.filter(
    (invoice) => typeof invoice.invoice === "string" && invoice.invoice.length > 0,
  );
  // transaction_state is the server's verdict; the browser never re-derives
  // "settled" from settled_at (see status.ts: one rule, one owner). settled_at
  // is display-only.
  const settledBolt11 = withBolt11.find((invoice) => invoice.transaction_state === "settled");
  if (settledBolt11 !== undefined) return settledBolt11;
  // Prefer a payable Lightning invoice for QR/copy when one exists (even next to a
  // settled swap shadow).
  if (withBolt11[0] !== undefined) return withBolt11[0];
  // Swap-only checkout: surface the swap invoice (null bolt11) so settlement is visible.
  const settledSwap = nonLock.find((invoice) => invoice.transaction_state === "settled");
  return settledSwap ?? nonLock[0];
}

export function isPaidCheckoutSnapshot(snapshot: CheckoutSnapshot): boolean {
  return snapshot.status === "paid";
}

/**
 * True when the given Lightning invoice has more than {@link OPENRECEIVE_LIGHTNING_REUSE_BUFFER_SECONDS}
 * seconds remaining. Pass an optional `now` (Unix seconds) for deterministic tests; defaults to the
 * current clock.
 */
export function isReusableLightningInvoice(expiresAt: number, now?: UnixSeconds): boolean {
  return expiresAt - resolveNow(now) > OPENRECEIVE_LIGHTNING_REUSE_BUFFER_SECONDS;
}

export function createCheckoutState(
  snapshot: CheckoutSnapshot,
  options: CreateCheckoutStateOptions = {},
): CheckoutState {
  const invoiceRecord = selectCheckoutDisplayInvoice(snapshot);

  if (invoiceRecord === undefined) {
    // Deferred checkout — no bolt11 minted yet. Return a minimal open/pending state so
    // callers (useCheckout, CheckoutWatcher) don't throw. The invoice fields are empty
    // strings; callers MUST gate any bolt11-dependent UI on the lightning pane being shown.
    // Normalized like any other state so it carries the same labels; with no
    // expires_at and a pending/invoice_created pair the phase machine returns
    // exactly the invoice_created / not-settled / not-terminal verdict this
    // branch used to hard-code. Deliberately returned before the log calls
    // below: a checkout with nothing minted yet is not a state worth auditing.
    return normalizeCheckoutState(
      {
        checkout_id: snapshot.checkout_id,
        reference: snapshot.reference,
        invoice_id: "",
        invoice: "",
        rail: "checkout_lock",
        lightning_uri: "",
        ...(snapshot.amount_msats === undefined ? {} : { amount_msats: snapshot.amount_msats }),
        ...(snapshot.fiat !== undefined ? { fiat_quote: { fiat: snapshot.fiat } } : {}),
        transaction_state: "pending",
        workflow_state: "invoice_created",
        paid: false,
        ...(snapshot.description === undefined ? {} : { description: snapshot.description }),
      },
      resolveNow(options.now),
    );
  }

  const invoice = invoiceRecord;
  // Swap shadows intentionally omit bolt11 from public payloads; checkout_lock has none yet.
  // Anything else on the Lightning rail with no bolt11 cannot be displayed at all.
  // The message names DISPLAY, not the wire: this function is also handed
  // in-memory snapshots that never came from a response (G4 divergence (c)).
  const bolt11 =
    typeof invoice.invoice === "string" && invoice.invoice.length > 0
      ? invoice.invoice
      : invoice.rail === "swap" || invoice.rail === "checkout_lock"
        ? ""
        : missingDisplayInvoice();
  const paid = isPaidCheckoutSnapshot(snapshot);
  const settledAt = snapshot.paid_at ?? invoice.settled_at;
  const transactionState = paid ? "settled" : (invoice.transaction_state ?? "pending");
  const workflowState = paid ? "paid" : (invoice.workflow_state ?? "invoice_created");
  // FIAT (G4 divergence (a)) — resolved THREE ways, and the fallback is
  // load-bearing. A public swap payload sets the ATTEMPT's fiat_quote to null and
  // a checkout_lock attempt has none at all, so in both cases the CHECKOUT's own
  // `fiat` is the only fiat the payer can be shown. Passing the attempt's null
  // straight through made the fiat line vanish from the swap screen; that is why
  // the deferred branch above already carries this fallback and why the
  // flattening branch now does too.
  const fiatQuote =
    invoice.fiat_quote === null && snapshot.fiat !== undefined
      ? { fiat: snapshot.fiat }
      : (invoice.fiat_quote ?? (snapshot.fiat === undefined ? undefined : { fiat: snapshot.fiat }));

  const state = normalizeCheckoutState(
    {
      checkout_id: snapshot.checkout_id,
      reference: snapshot.reference,
      invoice_id: invoice.invoice_id,
      invoice: bolt11,
      rail: invoice.rail,
      // G4 divergence (d): the swap rail gets NO `lightning:` URI even when the
      // attempt happens to carry a bolt11. A swap is paid at the deposit
      // address, and a wallet-jump link on that screen sends the payer down the
      // wrong rail. `invoice` above still holds the bolt11 for anything that
      // legitimately needs it.
      lightning_uri:
        invoice.rail === "checkout_lock" || invoice.rail === "swap" || bolt11 === ""
          ? ""
          : createLightningUri(bolt11),
      ...(invoice.payment_hash === undefined ? {} : { payment_hash: invoice.payment_hash }),
      // G4 divergence (b): the checkout's amount is what is owed, so an attempt
      // that omits its own amount still shows one rather than no amount at all.
      amount_msats: invoice.amount_msats ?? snapshot.amount_msats,
      ...(fiatQuote === undefined ? {} : { fiat_quote: fiatQuote }),
      ...(snapshot.description === undefined ? {} : { description: snapshot.description }),
      transaction_state: transactionState,
      workflow_state: workflowState,
      ...(invoice.expires_at === undefined ? {} : { expires_at: invoice.expires_at }),
      ...(settledAt === undefined ? {} : { settled_at: settledAt }),
      ...(invoice.swap === undefined ? {} : { swap: invoice.swap }),
      paid,
    },
    resolveNow(options.now),
  );
  const source = options.source ?? "create";
  if (source === "create") {
    emitBrowserLog(
      options.logger,
      "info",
      "checkout.state.created",
      "Created checkout state from order snapshot.",
      checkoutLogFields(state),
    );
  } else if (source === "refresh") {
    emitBrowserLog(
      options.logger,
      "debug",
      "checkout.state.refreshed",
      "Refreshed checkout state from order status.",
      checkoutLogFields(state),
    );
    emitBrowserSwapTransition(options.logger, options.previousState, state);
  }
  return state;
}

/**
 * Wrap ONE payment attempt as a whole checkout snapshot.
 *
 * The custom element's source of truth is HTML attributes, not a wire payload:
 * declarative and SSR usage give it one attempt's fields and nothing else. This
 * is the only place that invents the surrounding checkout, and it stays
 * conservative — checkout_id and reference fall back to the invoice id, and the
 * checkout counts as paid exactly when the attempt does.
 *
 * It takes a {@link CheckoutInvoiceSnapshot}, the canonical sub-part, rather
 * than the flattened CheckoutDisplayData shape it used to: an attempt read off
 * attributes is still an attempt.
 */
export function createCheckoutSnapshotFromInvoice(
  attempt: CheckoutInvoiceSnapshot,
  identity: { readonly checkout_id?: string; readonly reference?: string } = {},
): CheckoutSnapshot {
  const rail = requiredInvoiceRail(attempt.rail);
  const invoiceId = requiredString(attempt.invoice_id, "invoice_id");
  const invoice: CheckoutInvoiceSnapshot = {
    invoice_id: invoiceId,
    invoice: attempt.invoice,
    rail,
    ...(attempt.payment_hash === undefined ? {} : { payment_hash: attempt.payment_hash }),
    ...(attempt.amount_msats === undefined ? {} : { amount_msats: attempt.amount_msats }),
    ...(attempt.fiat_quote === undefined ? {} : { fiat_quote: attempt.fiat_quote }),
    ...(attempt.transaction_state === undefined
      ? {}
      : { transaction_state: attempt.transaction_state }),
    ...(attempt.workflow_state === undefined ? {} : { workflow_state: attempt.workflow_state }),
    ...(attempt.expires_at === undefined ? {} : { expires_at: attempt.expires_at }),
    ...(attempt.settled_at === undefined ? {} : { settled_at: attempt.settled_at }),
    ...(attempt.swap === undefined ? {} : { swap: attempt.swap }),
  };
  const paid = attempt.transaction_state === "settled";
  return {
    checkout_id: identity.checkout_id ?? invoiceId,
    reference: identity.reference ?? invoiceId,
    status: paid ? "paid" : "open",
    ...(attempt.settled_at === undefined ? {} : { paid_at: attempt.settled_at }),
    amount_msats: attempt.amount_msats ?? 0,
    active: paid ? undefined : invoice,
    invoices: [invoice],
  };
}

export function refreshCheckoutState(
  state: CheckoutState,
  options: CreateCheckoutStateOptions = {},
): CheckoutState {
  return createCheckoutState(snapshotFromCheckoutState(state), {
    ...options,
    source: options.source ?? "countdown",
    previousState: options.previousState ?? state,
  });
}

export function shouldCheckoutShowWaiting(
  state: CheckoutState,
  options: { readonly now?: UnixSeconds } = {},
): boolean {
  if (state.terminal || state.settled) return false;
  if (state.expires_at === undefined) return true;
  return state.expires_at > resolveNow(options.now);
}

/**
 * The payer-facing status line: a phase, finished copy, and a countdown. No
 * step number anywhere — progress in this checkout is a STATUS, not a position,
 * and backwards movement is a breadcrumb (`checkoutLabels.switchPaymentMethod`)
 * rather than a step back. Both shipped renderers print `title`/`detail`
 * verbatim; a custom UI should too.
 *
 * The returned `phase` is NOT the source's. A non-terminal phase whose
 * countdown has reached zero is reported as `expired`, so the screen turns over
 * the moment the clock does instead of waiting for the next poll to disagree —
 * which is why a caller must render the model's `phase` and never the
 * snapshot's.
 *
 * `failed` stays `failed`: the wallet reported the invoice failed while its
 * clock was still running. It is over for the payer exactly as an expired one
 * is (not waiting, no countdown, a fresh invoice is the way on), so a UI gives
 * both phases the same screen.
 */
export function createCheckoutStatusModel(
  source?: CheckoutState | CheckoutStatusModelInput,
  options: { readonly now?: UnixSeconds } = {},
): CheckoutStatusModel {
  const isCheckoutState = source !== undefined && "invoice_id" in source && "invoice" in source;
  const phase = source?.phase ?? "invoice_created";
  const expiresInSeconds = source?.expires_in_seconds;
  const displayPhase =
    phase !== "settled" && phase !== "failed" && phase !== "cancelled" && expiresInSeconds === 0
      ? "expired"
      : phase;
  const statusText = getPaymentStatusText(displayPhase);
  // Over without a payment: nothing is being waited for and no clock matters.
  const endedUnpaid = displayPhase === "expired" || displayPhase === "failed";

  return {
    phase: displayPhase,
    waiting: endedUnpaid
      ? false
      : source === undefined
        ? false
        : isCheckoutState
          ? shouldCheckoutShowWaiting(source, options)
          : (source.waiting ?? false),
    title: statusText.title,
    detail: statusText.detail,
    countdownPrefix: checkoutLabels.countdownPrefix,
    // No countdown once settled — the invoice's remaining lifetime is meaningless
    // to a payer whose payment already landed — nor for an invoice the wallet
    // reported failed, whose clock no longer leads anywhere.
    ...(expiresInSeconds === undefined || endedUnpaid || displayPhase === "settled"
      ? {}
      : {
          expires_in_seconds: expiresInSeconds,
          countdownLabel: formatCountdown(expiresInSeconds),
        }),
  };
}

export function normalizeCheckoutState(
  state: Omit<CheckoutState, "phase" | "settled" | "terminal" | "expires_in_seconds"> &
    Partial<Pick<CheckoutState, "phase" | "settled" | "terminal" | "expires_in_seconds">>,
  now?: UnixSeconds,
): CheckoutState {
  const {
    phase: _phase,
    settled: _settled,
    terminal: _terminal,
    expires_in_seconds: _expiresInSeconds,
    // Labels are derived, never carried: a caller handing back a previous state
    // with one field changed must not keep that state's stale labels.
    amountLabel: _amountLabel,
    fiatLabel: _fiatLabel,
    paymentHashLabel: _paymentHashLabel,
    ...base
  } = state;
  const statePhase = getCheckoutPhase(state.transaction_state, state.workflow_state);
  const expiresInSeconds =
    base.expires_at === undefined || now === undefined
      ? undefined
      : Math.max(0, base.expires_at - now);
  const phase =
    statePhase === "invoice_created" || statePhase === "verifying"
      ? expiresInSeconds === 0
        ? "expired"
        : statePhase
      : statePhase;

  const settled = base.paid || base.transaction_state === "settled";
  const monitoring = checkoutMonitoring(base);

  return {
    ...base,
    ...deriveCheckoutStateLabels(base),
    phase,
    settled,
    // A local instruction deadline says nothing about wallet or refund finality.
    terminal: !monitoring.payment && !monitoring.provider,
    ...(expiresInSeconds === undefined ? {} : { expires_in_seconds: expiresInSeconds }),
  };
}

function missingDisplayInvoice(): never {
  throw new TypeError("OpenReceive checkout requires a display Lightning invoice.");
}

function getCheckoutPhase(transactionState: string, workflowState: string): CheckoutPhase {
  if (workflowState === "cancelled") return "cancelled";
  if (transactionState === "settled") return "settled";
  if (transactionState === "expired" || workflowState === "expired") {
    return "expired";
  }
  if (transactionState === "failed" || workflowState === "failed") {
    return "failed";
  }
  if (workflowState === "verifying") {
    return "verifying";
  }
  return "invoice_created";
}

/** Independent authoritative workflows, shared by the watcher and HTTP transport. */
export function checkoutMonitoring(state: {
  readonly transaction_state?: string;
  readonly workflow_state?: string;
  readonly paid?: boolean;
  readonly swap?: CheckoutInvoiceSnapshot["swap"];
}): { readonly payment: boolean; readonly provider: boolean } {
  if (state.workflow_state === "cancelled") return { payment: false, provider: false };
  const payment =
    !state.paid &&
    !["settled", "expired", "failed", "attention"].includes(state.transaction_state ?? "pending") &&
    !["expired", "failed", "attention"].includes(state.workflow_state ?? "invoice_created");
  const providerState = state.swap?.provider_state;
  const recovery = providerState === "refund_required" || providerState === "refund_pending";
  const provider =
    providerState !== undefined &&
    !isTerminalSwapProviderState(providerState) &&
    providerState !== "completed" &&
    (recovery || (!state.paid && state.transaction_state !== "settled"));
  return { payment, provider };
}

function snapshotFromCheckoutState(state: CheckoutState): CheckoutSnapshot {
  const invoice: CheckoutInvoiceSnapshot = {
    invoice_id: state.invoice_id,
    invoice: state.invoice,
    rail: state.rail,
    ...(state.payment_hash === undefined ? {} : { payment_hash: state.payment_hash }),
    ...(state.amount_msats === undefined ? {} : { amount_msats: state.amount_msats }),
    ...(state.fiat_quote === undefined ? {} : { fiat_quote: state.fiat_quote }),
    transaction_state: state.transaction_state,
    workflow_state: state.workflow_state,
    ...(state.expires_at === undefined ? {} : { expires_at: state.expires_at }),
    ...(state.settled_at === undefined ? {} : { settled_at: state.settled_at }),
    ...(state.swap === undefined ? {} : { swap: state.swap }),
  };
  return {
    checkout_id: state.checkout_id,
    reference: state.reference,
    status: state.paid ? "paid" : state.terminal ? "expired" : "open",
    ...(state.settled_at === undefined ? {} : { paid_at: state.settled_at }),
    amount_msats: state.amount_msats ?? 0,
    active: state.paid ? undefined : invoice,
    invoices: [invoice],
  };
}
