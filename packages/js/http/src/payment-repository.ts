import {
  OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS,
  type PaymentDetails,
  type PaymentScanWindow,
  type TransactionSettlementStatus,
  unixSeconds,
} from "@openreceive/core";
import type { Checkout, SwapData } from "@openreceive/node";
import type { CheckoutCreatedInput } from "./handler.ts";

// The payment-attempt repository contract: the row shape OpenReceive needs, the
// operations a host repository must provide, and the three pure decisions the
// library makes about a row — is an unpaid attempt still reusable, does a live
// row block an incoming attempt, and what terminal transition (if any) a
// reconciliation result justifies.
//
// These three functions ARE the settlement state machine: getting them subtly
// wrong orphans settlements, so they are pinned by cross-language spec vectors
// (spec/test-vectors, tests/sql-payments.test.mjs) and the Ruby engine
// implements the same rules independently. Change them only with the vectors,
// never to tidy a signature.

/** Seconds of remaining life required before a live attempt is reused instead of reminted. */
export const OPENRECEIVE_ATTEMPT_REUSE_BUFFER_SECONDS = 60 as const;

// The grace window is a kernel constant (spec/data/kernel-tables.json), re-exported
// here because hosts have always imported it from @openreceive/http.
export { OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS };

/**
 * Lifecycle of one payment attempt: {@link TransactionSettlementStatus} plus
 * `attention`. `pending` attempts participate in reconciliation; every other
 * status is terminal for reconciliation purposes. `attention` marks rows an
 * operator must review before the attempt moves on: the wallet still
 * explicitly reports an in-flight transaction state long after invoice expiry.
 */
export type AttemptStatus = TransactionSettlementStatus | "attention";

/**
 * The minimal row OpenReceive needs for one invoice or swap attempt.
 * An order may have many of these records. `swapData` must remain server-only.
 */
export interface PaymentRecord {
  readonly reference: string;
  readonly paymentHash: string;
  readonly status: AttemptStatus;
  /** Optional operator-facing detail for the current status (e.g. "superseded"). */
  readonly statusReason?: string | null;
  readonly paidAt: number | null;
  /** Unix timestamp after which these payer instructions must not be reused. */
  readonly expiresAt: number;
  /** Unix timestamp used only to choose deterministically between historical attempts. */
  readonly createdAt: number;
  /** Safe, replayable payer response. Contains no wallet or provider credentials. */
  readonly checkout: Checkout;
  readonly swapData?: SwapData | null;
}

/** How `commitAttempt` should treat one existing unpaid live row vs an incoming insert. */
export type LiveAttemptCommitDecision = "ignore" | "conflict" | "supersede";

export interface PaymentInsert {
  readonly reference: string;
  readonly paymentHash: string;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly checkout: Checkout;
  readonly swapData?: SwapData;
  /** Client IP captured at invoice creation, when the adapter could attribute one. */
  readonly clientIp?: string;
}

/** One pending attempt the reconciler should include in its next wallet scan. */
export interface ReconcilableAttempt {
  readonly paymentHash: string;
  /** Exact NIP-47 invoice creation time returned by make_invoice. */
  readonly createdAt: number;
  readonly createdAtSource?: "wallet" | "host";
  /** Actual wallet invoice deadline from the saved checkout, never the deposit deadline.
   * Closure also requires a covering scan after this deadline plus the expiry grace. */
  readonly expiresAt: number;
}

/** A terminal (non-settled) state transition observed by reconciliation. */
export interface ReconciliationTransition {
  readonly paymentHash: string;
  readonly status: Exclude<AttemptStatus, "pending" | "settled">;
  /** Unix timestamp of the wallet scan that justified this transition. */
  readonly observedAt: number;
  /** Operator-facing reason, e.g. "wallet_reported_expired" or "not_found_after_expiry". */
  readonly reason: string;
}

/** One observed wallet settlement, as handed to the repository to record. */
export interface SettlementRecord {
  readonly paymentHash: string;
  /** Unix timestamp the wallet reports (or the scan observed) the payment at. */
  readonly paidAt: number;
  readonly details?: PaymentDetails;
}

/**
 * Persistence boundary for payment attempts. Most applications use the
 * library-provided SQL repository (`createSqlPayments`); implementing
 * this interface directly is the advanced escape hatch.
 *
 * `commitAttempt` must serialize concurrent creates for one order, reject a
 * settled order or a reusable live attempt on the same rail/asset, supersede a
 * near-expiry same-rail attempt, and commit before it returns. Other rails may
 * remain live so the payer can switch methods. The HTTP handler withholds payer
 * instructions when this method throws.
 *
 * `recordReconciliation` must apply the transition only while the row is still
 * `pending` — it must never overwrite a settled attempt.
 *
 * `recordSettlementWithFulfillment` locks the reference, records settlement,
 * and awaits host fulfillment in one transaction. Failure rolls back both writes.
 */
export interface SettlementContext<Transaction = unknown> extends SettlementRecord {
  readonly reference: string;
  /** Handle owned by the settlement transaction; never a root connection. */
  readonly transaction: Transaction;
}

export interface ReconcileCursor {
  readonly created_at: number;
  readonly payment_hash: string;
}
export interface ReconcileScheduler {
  cursor: ReconcileCursor | null;
  windows: PaymentScanWindow[];
}
export interface ReconcileGateClaim {
  readonly token: string;
  readonly scheduler: ReconcileScheduler;
}

export interface PaymentRepository<Transaction = unknown> {
  listForReference(reference: string): Promise<readonly PaymentRecord[]>;
  /** Durable acknowledgment for settlement outcomes, including concurrent writes. */
  findByPaymentHash(paymentHash: string): Promise<PaymentRecord | undefined>;
  /**
   * A bounded keyset page of `pending` attempts ordered by createdAt and hash,
   * strictly after the supplied cursor; terminal rows are excluded. Return at
   * OPENRECEIVE_RECONCILE_BATCH_SIZE (200) when that many remain, otherwise
   * all remaining rows. A short page signals exhaustion; the durable scheduler
   * wraps immediately so new arrivals cannot postpone old fulfillment retries.
   */
  listReconcilableAttempts(after?: ReconcileCursor | null): Promise<readonly ReconcilableAttempt[]>;
  /**
   * The `pending` attempt for one payment hash, or undefined when the hash is
   * unknown or already terminal. Direct settlement from an NWC notification
   * needs a by-hash answer: `listReconcilableAttempts` is an oldest-first
   * batch, so a notified attempt behind a backlog would look unknown. A
   * repository that omits this falls back to batch membership, which delays
   * notified settlements past a batch-sized backlog.
   */
  findPendingAttempt?(paymentHash: string): Promise<ReconcilableAttempt | undefined>;
  commitAttempt(input: CheckoutCreatedInput): void | Promise<void>;
  recordReconciliation(transition: ReconciliationTransition): void | Promise<void>;
  /**
   * Record this pending attempt's settlement under the reference lock, await
   * fulfillment for the first settled sibling, then commit both writes.
   * Returns true only for the call that won the claim — the attempt was still
   * unsettled AND no sibling attempt on the order had settled. Later calls for
   * the same or a sibling attempt must record the settlement (a genuine second
   * payment is not discarded) and return false. A settled attempt is never
   * overwritten, and an unknown payment hash is a no-op returning false.
   */
  recordSettlementWithFulfillment(
    settlement: SettlementRecord,
    fulfill: (context: SettlementContext<Transaction>) => void | Promise<void>,
  ): boolean | Promise<boolean>;
  /**
   * Count attempt rows recorded for this client IP at or after `sinceUnixSeconds`.
   * Backs the handler's opt-in `rateLimiting` option; when a custom repository
   * omits it, enabling `rateLimiting` fails at construction (there is no
   * in-memory fallback — use a custom `rateLimitHook` instead).
   */
  countAttemptsFromIp?(clientIp: string, sinceUnixSeconds: number): number | Promise<number>;
  /**
   * Claim the durable global reconcile gate: return a token and scheduler when
   * this caller owns the lease, or null while another lease/interval is active
   * (`gate_busy`). Persist progress only through the matching unexpired token. The claim MUST be a durable compare-and-set
   * shared by every process on the host database (the built-in SQL repository
   * uses the `openreceive_meta` key/value/rev table) — process-local memory
   * cannot coordinate multiple workers and must never back this. Backs the
   * handler's default opportunistic reconcile; when a custom repository omits
   * it, construction throws unless `opportunisticReconcile: false` — the
   * default settlement path never degrades silently.
   */
  claimReconcileGate?(input: {
    readonly now: number;
    readonly intervalSeconds: number;
    readonly leaseSeconds?: number;
  }): ReconcileGateClaim | null | Promise<ReconcileGateClaim | null>;
  checkpointReconcileGate?(input: {
    readonly claim: ReconcileGateClaim;
    readonly scheduler: ReconcileScheduler;
    readonly now: number;
    readonly release?: boolean;
  }): boolean | Promise<boolean>;
  /**
   * Whether the one-time repair below has already run on this database.
   *
   * The repair is for attempts a scan closed without being able to see their
   * payment (issue #210). Through 0.6.9 a wallet-timed scan window ended 60
   * seconds after the invoice was made. A wallet that lists a paid invoice by
   * the time it was paid (Alby Hub) left a later payment out of every answer,
   * and the attempt was closed `expired`, reason `not_found_after_expiry`,
   * with the money in the wallet.
   *
   * The library repositories implement both operations. A custom repository
   * may; the gated reconcile pass skips the repair for one that does not.
   */
  absenceClosuresRequeued?(): boolean | Promise<boolean>;
  /**
   * Run the repair and record that it ran: the newest of those attempts go
   * back to `pending`, once per database. Returns how many did; 0 when it had
   * run before. The next pass asks the wallet again with the corrected window:
   * a paid attempt settles and fulfills, an unpaid one closes again.
   * Requeueing grants nothing by itself. Workers may call it at the same
   * time: each attempt goes back to pending once.
   *
   * An attempt whose saved checkout cannot be read stays closed. Any other
   * failure must throw before the repair is recorded: the pass logs it, goes
   * on, and runs the repair again a minute later.
   */
  requeueAbsenceClosures?(now: number): number | Promise<number>;
}

/** True when an unpaid attempt still has more than the reuse buffer remaining. */
export function isReusablePaymentAttempt(expiresAt: number, now = unixSeconds()): boolean {
  return expiresAt - now > OPENRECEIVE_ATTEMPT_REUSE_BUFFER_SECONDS;
}

/**
 * Decide whether an existing unpaid live row blocks, should be expired, or is
 * irrelevant to the incoming payment attempt (different Lightning vs swap asset).
 */
export function liveAttemptCommitDecision(
  live: Pick<PaymentRecord, "expiresAt" | "swapData">,
  incoming: Pick<PaymentInsert, "swapData">,
  now = unixSeconds(),
): LiveAttemptCommitDecision {
  if (!sameRailAndAsset(live, incoming)) return "ignore";
  return isReusablePaymentAttempt(live.expiresAt, now) ? "conflict" : "supersede";
}

function sameRailAndAsset(
  left: Pick<PaymentRecord, "swapData">,
  right: Pick<PaymentInsert, "swapData">,
): boolean {
  const leftSwap = left.swapData ?? null;
  const rightSwap = right.swapData ?? null;
  if (leftSwap === null && rightSwap === null) return true;
  if (leftSwap === null || rightSwap === null) return false;
  return leftSwap.providerOrder.pay_in_asset === rightSwap.providerOrder.pay_in_asset;
}

/**
 * Decide the terminal transition (if any) for one non-settled reconciliation
 * result. `transactionState` is the explicit state field on the wallet's
 * transaction record, when the scan found one; it decides whether a pending
 * result past expiry plus grace is an operator-attention case or just an
 * abandoned invoice.
 */
export function reconciliationTransition(
  attempt: ReconcilableAttempt,
  status: "pending" | "expired" | "failed" | "not_found",
  observedAt: number,
  transactionState?: string,
): ReconciliationTransition | null {
  const paymentHash = attempt.paymentHash.toLowerCase();
  if (status === "failed") {
    return { paymentHash, status: "failed", observedAt, reason: "wallet_reported_failed" };
  }
  if (status === "expired") {
    return { paymentHash, status: "expired", observedAt, reason: "wallet_reported_expired" };
  }
  // The invoice may outlive the requested expiry, so closure waits for a scan
  // past expiry plus grace instead of trusting the local clock alone.
  if (observedAt < attempt.expiresAt + OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS) return null;
  if (status === "not_found") {
    return { paymentHash, status: "expired", observedAt, reason: "not_found_after_expiry" };
  }
  // `attention` requires the wallet's EXPLICIT claim that the transaction is
  // still in flight long after expiry. NIP-47 state fields are optional and the
  // unpaid scan lists unpaid invoices, so a state-less record is
  // indistinguishable from an ordinary abandoned invoice — close it as expired.
  if (transactionState === "pending" || transactionState === "accepted") {
    return { paymentHash, status: "attention", observedAt, reason: "unsettled_after_expiry" };
  }
  return { paymentHash, status: "expired", observedAt, reason: "no_finality_after_expiry" };
}

/** Convert a checkout callback to the values common ORM create calls persist. */
export function paymentInsert(input: CheckoutCreatedInput): PaymentInsert {
  return {
    reference: input.reference,
    paymentHash: input.paymentHash.toLowerCase(),
    createdAt: input.checkout.createdAt,
    checkout: structuredClone(input.checkout),
    expiresAt: input.swapData?.providerOrder.expires_at ?? input.checkout.expiresAt,
    ...(input.swapData === undefined ? {} : { swapData: input.swapData }),
    ...(input.clientIp === undefined ? {} : { clientIp: input.clientIp }),
  };
}
