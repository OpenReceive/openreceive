import type {
  ListTransactionsRequest,
  ListTransactionsResult,
  NwcTransaction,
  ReceiveNwcClient,
} from "./nwc/client.ts";
import {
  type TransactionSettlementStatus,
  classifyTransactionSettlement,
} from "./settlement/index.ts";
import {
  OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS,
  OPENRECEIVE_TRANSACTION_PAGE_LIMIT,
} from "./generated/contracts.ts";
import { unixSeconds } from "./values.ts";

/** {@link TransactionSettlementStatus} plus `not_found`: the hash was not in the scanned window. */
export type PaymentStatus = TransactionSettlementStatus | "not_found";

export interface PaymentDetails {
  readonly transaction: NwcTransaction;
  readonly observed_at: number;
  readonly paid_at_source?: "settled_at" | "observed_at";
}

export interface PaymentCheck {
  readonly paymentHash: string;
  readonly status: PaymentStatus;
  readonly paidAt?: number;
  readonly details?: PaymentDetails;
  /** Earliest observation proving clock-based closure; absent on partial slices. */
  readonly coverageStartedAt?: number;
}

export interface PaidPayment {
  readonly paymentHash: string;
  readonly paidAt: number;
  readonly details?: PaymentDetails;
}

interface ScanPaymentsOptions {
  readonly client: ReceiveNwcClient;
  readonly from?: number;
  readonly until?: number;
  readonly maxPages?: number;
  readonly includeUnpaid?: boolean;
  /** Hashes the walk is looking for; it stops as soon as every one is seen. */
  readonly expected: ReadonlySet<string>;
}

interface TransactionScan {
  readonly byPaymentHash: Map<string, NwcTransaction>;
  /**
   * The walk ended before the wallet ran out of rows — the page cap was
   * reached, or the wallet ignored `offset` and repeated a page — or a row the
   * walk skipped may be one of the expected hashes (skippedRowsMayHide). A
   * hash such a walk did not see is unproven, never proven absent.
   */
  readonly truncated: boolean;
}

export interface ReconcilePaymentAttempt {
  readonly paymentHash: string;
  /** Exact NIP-47 invoice creation time returned by make_invoice. */
  readonly createdAt: number;
  /** Whose clock timed the invoice. Absent reads as "host". */
  readonly createdAtSource?: "wallet" | "host";
  /** The wallet invoice's own deadline; with a wallet-timed attempt it ends the walk. */
  readonly expiresAt?: number;
}

export interface ReconcilePaymentsOptions {
  readonly client: ReceiveNwcClient;
  readonly attempts: readonly ReconcilePaymentAttempt[];
  readonly clock?: () => number;
  readonly overlapSeconds?: number;
  /**
   * Overrides where the walk ends. By default it ends where the last attempt
   * may be closed (expiry plus the grace, on the wallet's clock) when the
   * wallet timed every attempt, and is open-ended otherwise.
   */
  readonly until?: number;
  readonly maxPages?: number;
  /** Observes each wallet-history walk of the pass (diagnostics only). */
  readonly onWalk?: (walk: {
    readonly from: number;
    /** Absent when the walk is open-ended. */
    readonly until?: number;
    readonly includeUnpaid: boolean;
  }) => void;
}

/**
 * Where a walk or a scan window ends, from its attempts alone. When the wallet
 * timed every attempt, it ends where the last one may be closed: the wallet's
 * own expiry plus the grace, on the wallet's clock. A wallet may list a paid
 * invoice by the time it was paid, not the time it was made (Alby Hub applies
 * `from`/`until` to the row's last update), and the engine promises nothing
 * for a payment that lands after the attempt may be closed. An end 60 seconds
 * after creation left out every later payment (issue #210), and an end on this
 * host's own time left out a payment listed by a wallet whose clock runs
 * ahead. A host-timed attempt, or one without an expiry, leaves it open-ended.
 */
export function attemptsWindowUntil(
  attempts: readonly Pick<ReconcilePaymentAttempt, "createdAtSource" | "expiresAt">[],
): number | undefined {
  const expiries: number[] = [];
  for (const { createdAtSource, expiresAt } of attempts) {
    if (createdAtSource !== "wallet" || expiresAt === undefined) return undefined;
    if (!Number.isSafeInteger(expiresAt)) return undefined;
    expiries.push(expiresAt);
  }
  return expiries.length === 0
    ? undefined
    : Math.max(...expiries) + OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS;
}

/**
 * Reconcile many known host attempts with at most two wallet-history scans:
 * settled/default results first, then the inclusive unpaid view for pending
 * invoices. This avoids one complete list_transactions walk per payment hash.
 *
 * Results carry the NORMALIZED (trimmed, lowercase) payment hash, and attempts
 * that normalize to the same hash collapse into one result — so `results` may
 * be shorter than `attempts` and must be matched by hash, never by index.
 *
 * A hash the walk could not decide is OMITTED rather than reported
 * `not_found`: when the page cap (or a wallet that ignored `offset`) cut the
 * walk short, absence is unproven, and reporting `not_found` would let a
 * caller close a paid attempt. Omitted hashes are simply retried next pass.
 */
export async function reconcilePaymentAttempts(
  options: ReconcilePaymentsOptions,
): Promise<readonly PaymentCheck[]> {
  if (options.attempts.length === 0) return [];
  // Caller misuse, not payer input: these options come from host config, so
  // they are RangeErrors (the CachedPriceFeed constructor convention), never
  // the money module's DecimalError.
  const overlapSeconds = options.overlapSeconds ?? 60;
  if (!Number.isSafeInteger(overlapSeconds) || overlapSeconds < 0) {
    throw new RangeError("overlapSeconds must be a non-negative safe integer");
  }
  const expected = new Map(
    options.attempts.map((attempt) => [
      normalizePaymentHash(attempt.paymentHash),
      normalizeUnix(attempt.createdAt, "createdAt"),
    ]),
  );
  const from = Math.max(0, Math.min(...expected.values()) - overlapSeconds);
  // `from` is padded against a wallet clock that lags. The walk ends where a
  // scheduled window does and never at this host's own time: a wallet whose
  // clock runs ahead lists a payment after the host's "now", and a walk that
  // ended there called a paid invoice absent.
  const until = options.until ?? attemptsWindowUntil(options.attempts);
  options.onWalk?.({ from, until, includeUnpaid: false });
  const settled = await listIncomingTransactions({
    client: options.client,
    from,
    until,
    maxPages: options.maxPages,
    expected: new Set(expected.keys()),
  });
  const byHash = settled.byPaymentHash;
  const missing = [...expected.keys()].filter((paymentHash) => !byHash.has(paymentHash));
  let truncated = false;
  if (missing.length > 0) {
    options.onWalk?.({ from, until, includeUnpaid: true });
    const inclusive = await listIncomingTransactions({
      client: options.client,
      from,
      until,
      maxPages: options.maxPages,
      includeUnpaid: true,
      expected: new Set(missing),
    });
    truncated = settled.truncated || inclusive.truncated;
    for (const [paymentHash, transaction] of inclusive.byPaymentHash) {
      if (!byHash.has(paymentHash)) byHash.set(paymentHash, transaction);
    }
  }
  const observedAt = (options.clock ?? unixSeconds)();
  const checks: PaymentCheck[] = [];
  for (const paymentHash of expected.keys()) {
    const transaction = byHash.get(paymentHash);
    if (transaction === undefined) {
      if (truncated) continue;
      checks.push({ paymentHash, status: "not_found" });
      continue;
    }
    checks.push(paymentCheckFromTransaction(paymentHash, transaction, observedAt));
  }
  return checks;
}

/**
 * Whether a page's skipped rows could hide one of `expected`. A skipped row
 * whose readable hash belongs to none of the attempts being checked is someone
 * else's row and is ignored; one carrying an expected hash, or one whose hash
 * is unreadable, might be a paid attempt, so the walk can no longer prove any
 * attempt absent. It may still settle what it did read.
 */
export function skippedRowsMayHide(
  page: Pick<ListTransactionsResult, "skippedRows" | "skippedPaymentHashes">,
  expected: ReadonlySet<string>,
): boolean {
  const skipped = page.skippedRows ?? 0;
  if (skipped === 0) return false;
  const readable = page.skippedPaymentHashes ?? [];
  if (readable.length < skipped) return true;
  return readable.some((hash) => expected.has(hash.toLowerCase()));
}

async function listIncomingTransactions(options: ScanPaymentsOptions): Promise<TransactionScan> {
  const maxPages = normalizeMaxPages(options.maxPages);
  const byPaymentHash = new Map<string, NwcTransaction>();
  const outstanding = new Set(options.expected);
  let offset = 0;
  let previousPage: string | undefined;
  // Proven false the moment the wallet runs out of rows or every expected hash
  // is accounted for; otherwise the walk hit its cap with rows still to come.
  let truncated = true;
  let hidden = false;

  for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
    const request: ListTransactionsRequest = {
      type: "incoming",
      limit: OPENRECEIVE_TRANSACTION_PAGE_LIMIT,
      offset,
      ...(options.includeUnpaid === true ? { unpaid: true } : {}),
      ...(options.from === undefined ? {} : { from: normalizeUnix(options.from, "from") }),
      ...(options.until === undefined ? {} : { until: normalizeUnix(options.until, "until") }),
    };
    const page = await options.client.listTransactions(request);
    if (skippedRowsMayHide(page, options.expected)) hidden = true;
    for (const transaction of page.transactions) {
      if (transaction.type !== undefined && transaction.type !== "incoming") continue;
      const paymentHash = normalizedTransactionHash(transaction);
      if (paymentHash === undefined) continue;
      byPaymentHash.set(paymentHash, transaction);
      outstanding.delete(paymentHash);
    }
    if (outstanding.size === 0) {
      truncated = false;
      break;
    }
    // The wallet ran out of rows only when the page IT sent was short: a row the
    // client could not normalize was still a row, and a full page with one of
    // them dropped must not read as the end of the history.
    if (page.transactions.length + (page.skippedRows ?? 0) === 0) {
      truncated = false;
      break;
    }
    // A wallet that ignores `offset` serves the same page forever; stop instead
    // of paging to the cap, and keep the scan marked incomplete.
    const pageKey = page.transactions
      .map((transaction) => transaction.payment_hash ?? "")
      .join(",");
    if (pageKey === previousPage) break;
    previousPage = pageKey;
    offset += page.transactions.length + (page.skippedRows ?? 0);
  }
  return { byPaymentHash, truncated: truncated || hidden };
}

export function paymentCheckFromTransaction(
  paymentHash: string,
  transaction: NwcTransaction,
  observedAt: number,
): PaymentCheck {
  const detection = classifyTransactionSettlement(transaction);
  const status: PaymentStatus = detection.status;
  const paidAt = status === "settled" ? (transaction.settled_at ?? observedAt) : undefined;
  const details: PaymentDetails = {
    transaction: safeTransaction(transaction),
    observed_at: observedAt,
    ...(status !== "settled"
      ? {}
      : { paid_at_source: transaction.settled_at === undefined ? "observed_at" : "settled_at" }),
  };
  return {
    paymentHash,
    status,
    ...(paidAt === undefined ? {} : { paidAt }),
    details,
  };
}

function safeTransaction(transaction: NwcTransaction): NwcTransaction {
  // NwcTransaction deliberately contains no connection strings or provider secrets.
  return structuredClone(transaction);
}

function normalizePaymentHash(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new RangeError("paymentHash must be 64 hexadecimal characters");
  }
  return normalized;
}

function normalizeMaxPages(value: number | undefined): number {
  if (value === undefined) return 10_000;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError("maxPages must be a positive safe integer");
  }
  return value;
}

/**
 * The scan key for one wallet row, or undefined when the row can never match
 * an attempt. A wallet-supplied row with a missing or malformed hash is
 * skipped rather than rejected, so one quirky row cannot livelock
 * reconciliation — pending attempts could then neither settle nor close.
 */
function normalizedTransactionHash(transaction: NwcTransaction): string | undefined {
  if (transaction.payment_hash === undefined) return undefined;
  const paymentHash = transaction.payment_hash.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(paymentHash) ? paymentHash : undefined;
}

function normalizeUnix(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer`);
  }
  return value;
}
