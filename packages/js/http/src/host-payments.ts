import { isBitcoinAmountCurrency, unixSeconds } from "@openreceive/core";
import { sanitizeEvent } from "@openreceive/node";
import type { CreateCheckoutAmount, NodeSettlementActionHook } from "@openreceive/node";
import { hostError, HttpError, isServiceErrorShape } from "./errors.ts";
import type {
  CheckoutCreatedHook,
  ResolveCheckoutContext,
  ResolveCheckoutHook,
  ResolvedHostCheckout,
} from "./handler.ts";
import {
  isReusablePaymentAttempt,
  type PaymentRecord,
  type PaymentRepository,
  type SettlementContext,
} from "./payment-repository.ts";
import type { SqlDatabase } from "./sql-adapters.ts";
import { createSqlPayments, type PaymentSettlementHook } from "./sql-payments.ts";
import {
  createSupabasePayments,
  isSupabasePayments,
  type SupabaseStorageOptions,
} from "./supabase-payments.ts";

// The mounted-route host integration: turn a host's price hook plus a
// database handle, a Supabase project, or a custom repository into the `Host`
// the handler talks to. The repository contract and its decisions live in
// payment-repository.ts; the wallet-scan passes live in reconcile-loop.ts.

/**
 * An error's message. An AggregateError (a reconcile pass whose settlement
 * transactions failed) also names its first causes: without them the log says
 * only that something failed, and an `onPaid` that throws on every retry, such
 * as Unix seconds written to a timestamp column, is invisible.
 */
export function failureMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (!(error instanceof AggregateError) || error.errors.length === 0) return error.message;
  const shown = error.errors
    .slice(0, 3)
    .map((item: unknown) => (item instanceof Error ? item.message : String(item)));
  const more = error.errors.length > 3 ? ` (and ${error.errors.length - 3} more)` : "";
  return `${error.message} Cause: ${shown.join("; ")}${more}`;
}

/**
 * Warn about a background settlement failure through the same redaction every
 * service log sink applies. A wallet, relay, or database error message can
 * carry an NWC code or a provider token; the default sink must not be the one
 * place that prints it.
 */
export function warnFailure(event: string, prefix: string, error: unknown): void {
  const message = failureMessage(error);
  const sanitized = sanitizeEvent({ level: "warn", event, message });
  console.warn(`[openreceive] ${prefix}: ${String(sanitized.message)}`);
}

/**
 * Log a request that ended in a 500 the payer cannot act on: an unexpected
 * throw (a database error, a host hook bug) or a host-integration error the
 * handler raised itself. The response says only "Internal server error.", so
 * without this line the operator has nothing to go on. Same redaction as
 * every other sink: a driver or relay error message can carry a credential.
 */
export function logRequestFailure(
  error: unknown,
  request: { readonly method: string; readonly path: string; readonly requestId: string },
): void {
  const stack = error instanceof Error && error.stack !== undefined ? error.stack : undefined;
  const sanitized = sanitizeEvent({
    level: "error",
    event: "http.request.failed",
    message: failureMessage(error),
    ...(stack === undefined ? {} : { stack }),
  });
  // The stack's first line restates the message; keep only its frames.
  const frames =
    typeof sanitized.stack === "string"
      ? sanitized.stack
          .split("\n")
          .filter((line) => /^\s+at /.test(line))
          .join("\n")
      : "";
  const detail = frames === "" ? "" : `\n${frames}`;
  console.error(
    `[openreceive] ${request.method} ${request.path} failed (request ${request.requestId}): ` +
      `${String(sanitized.message)}${detail}`,
  );
}

/**
 * Log a wallet call that failed inside a request. The payer is told the fixed
 * sentence for the code; the wallet's or the relay's own words go here, with
 * the request id the payer was given, through the same redaction.
 */
export function logWalletFailure(
  error: { readonly code: string; readonly message: string },
  request: { readonly method: string; readonly path: string; readonly requestId: string },
): void {
  const sanitized = sanitizeEvent({
    level: "warn",
    event: "http.wallet.failed",
    message: error.message,
  });
  console.warn(
    `[openreceive] ${request.method} ${request.path} could not use the wallet ` +
      `(${error.code}, request ${request.requestId}): ${String(sanitized.message)}`,
  );
}

interface CreateOpenReceiveHostBaseOptions {
  /**
   * The trusted price for a reference, or `null` when there is nothing to
   * pay for (the request is answered 404). Called only where a price is
   * minted or quoted; the payer never sends an amount.
   */
  readonly amountFor: (
    reference: string,
    context: ResolveCheckoutContext,
  ) => HostCheckoutPrice | null | Promise<HostCheckoutPrice | null>;
  readonly clock?: () => number;
}

/**
 * Default mode: OpenReceive owns the payment-attempt rows in the host
 * application's existing database. `onPaid` runs inside the settlement
 * transaction for the first settled attempt for a reference only.
 */
export interface CreateHostDbOptions extends CreateOpenReceiveHostBaseOptions {
  readonly db: SqlDatabase;
  /** Payment attempts table name. Default `openreceive_payments`. */
  readonly tableName?: string;
  readonly onPaid: PaymentSettlementHook;
  readonly payments?: never;
  readonly supabase?: never;
}

/**
 * Supabase over its HTTPS API, for runtimes that cannot open a Postgres
 * connection to Supabase (Cloudflare Workers, Lovable). The tables and the
 * write functions come from `openreceive scaffold payments --supabase`, and
 * fulfillment is the host's SQL function `public.openreceive_on_paid`, which
 * runs inside the settlement transaction for the first settled attempt for a
 * reference only. There is no JS `onPaid` in this mode.
 */
export interface CreateHostSupabaseOptions extends CreateOpenReceiveHostBaseOptions {
  readonly supabase: SupabaseStorageOptions;
  readonly onPaid?: never;
  readonly db?: never;
  readonly tableName?: never;
  readonly payments?: never;
}

/** Custom fulfillment receives the resolved reference and its transaction handle. */
export type SettlementEvent<Transaction = unknown> = SettlementContext<Transaction>;
export type SettlementEventHook<Transaction = unknown> = (
  settlement: SettlementEvent<Transaction>,
) => void | Promise<void>;

/** The custom repository awaits onPaid before committing; any failure rolls back both writes. */
export interface CreateHostRepositoryOptions<Transaction = unknown>
  extends CreateOpenReceiveHostBaseOptions {
  readonly payments: PaymentRepository<Transaction>;
  /** Awaited before the winning first-reference settlement transaction commits. */
  readonly onPaid: SettlementEventHook<Transaction>;
  readonly db?: never;
  readonly tableName?: never;
  readonly supabase?: never;
}

export type CreateHostOptions<Transaction = unknown> =
  | CreateHostDbOptions
  | CreateHostSupabaseOptions
  | CreateHostRepositoryOptions<Transaction>;

export interface Host {
  readonly resolveCheckout: ResolveCheckoutHook;
  readonly onCheckoutCreated: CheckoutCreatedHook;
  readonly onPaid: NodeSettlementActionHook;
  readonly payments: PaymentRepository;
}

/**
 * Build the mounted-route host integration around the host's price hook and
 * the host database handle (`db`, default), a Supabase project reached over
 * HTTPS (`supabase`), or a custom payment repository (`payments`, advanced).
 * Attempt selection, commit locking, settlement write-once, and
 * reconciliation transitions are library-owned in `db` and `supabase` mode.
 */
export function createHost<Transaction = unknown>(options: CreateHostOptions<Transaction>): Host {
  if (options?.amountFor === undefined) {
    throw new TypeError(
      "OpenReceive host requires amountFor — the host owns prices. Pass amountFor(reference) " +
        'returning the amount to charge (for example { currency: "USD", value: "9.99" }), or ' +
        "null for an unknown reference. https://openreceive.org/guides/api-reference.md#createhost",
    );
  }
  if (options.supabase !== undefined) {
    if (
      options.onPaid !== undefined ||
      options.db !== undefined ||
      options.payments !== undefined
    ) {
      throw new TypeError(
        "OpenReceive Supabase storage takes no onPaid, db or payments: fulfillment is your SQL " +
          "function public.openreceive_on_paid, which runs inside the settlement transaction. " +
          "https://openreceive.org/guides/supabase.md#supabase-over-https",
      );
    }
  } else if (options.onPaid === undefined) {
    throw new TypeError(
      "OpenReceive host requires onPaid (per-reference settlement context in db mode; the raw " +
        "transaction context in custom repository mode). Pass onPaid to write fulfillment atomically " +
        "for the first settled attempt per reference. https://openreceive.org/guides/api-reference.md#onpaid",
    );
  }

  let payments: PaymentRepository;
  let onPaid: NodeSettlementActionHook;
  if (options.supabase !== undefined) {
    const repository = createSupabasePayments({
      ...options.supabase,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    });
    payments = repository;
    onPaid = async (input) => {
      await repository.recordSettlement(input);
      await assertSettlementCommitted(repository, input.paymentHash);
    };
  } else if (options.db !== undefined) {
    const repository = createSqlPayments(options.db, {
      ...(options.tableName === undefined ? {} : { tableName: options.tableName }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    });
    payments = repository;
    const fulfill = options.onPaid;
    onPaid = async (input) => {
      await repository.markPaidOnce(input, fulfill);
      await assertSettlementCommitted(repository, input.paymentHash);
    };
  } else {
    if (isSupabasePayments(options.payments)) {
      throw new TypeError(
        "A Supabase repository fulfills in SQL (public.openreceive_on_paid), so it takes no JS " +
          "onPaid. Pass supabase: { url, key } instead of payments. " +
          "https://openreceive.org/guides/supabase.md#supabase-over-https",
      );
    }
    if (options.payments?.listForReference === undefined) {
      throw new TypeError(
        "OpenReceive host requires db or payments.listForReference. Pass db (your database " +
          "handle; the library owns the openreceive tables in it), or a complete custom " +
          "PaymentRepository. https://openreceive.org/guides/storage.md",
      );
    }
    if (options.payments.commitAttempt === undefined) {
      throw new TypeError(
        "OpenReceive host requires payments.commitAttempt — the attempt write committed before " +
          "payer instructions are exposed. Implement it, or pass db to use the built-in SQL " +
          "repository. https://openreceive.org/guides/storage.md",
      );
    }
    if (options.payments.listReconcilableAttempts === undefined) {
      throw new TypeError(
        "OpenReceive host requires payments.listReconcilableAttempts — the pending-attempt batch " +
          "reconciliation scans. Implement it, or pass db to use the built-in SQL repository. " +
          "https://openreceive.org/guides/storage.md",
      );
    }
    if (options.payments.recordReconciliation === undefined) {
      throw new TypeError(
        "OpenReceive host requires payments.recordReconciliation — how a scan outcome (settled/" +
          "expired/attention) is written back. Implement it, or pass db to use the built-in SQL " +
          "repository. https://openreceive.org/guides/storage.md",
      );
    }
    if (typeof options.payments.recordSettlementWithFulfillment !== "function") {
      throw new TypeError(
        "OpenReceive host requires payments.recordSettlementWithFulfillment(input, fulfill). Await fulfillment inside the reference settlement transaction; boolean-only repositories are unsupported. " +
          "Implement it, or pass db to use the built-in SQL repository. " +
          "https://openreceive.org/guides/storage.md",
      );
    }
    if (typeof options.payments.findByPaymentHash !== "function")
      throw new TypeError(
        "OpenReceive host requires payments.findByPaymentHash to verify durable settlement acknowledgment.",
      );
    payments = options.payments;
    const custom = options.payments;
    const fulfill = options.onPaid;
    onPaid = async (settlement) => {
      await custom.recordSettlementWithFulfillment(settlement, fulfill);
      await assertSettlementCommitted(custom, settlement.paymentHash);
    };
  }

  const clock = options.clock ?? unixSeconds;
  // The host is asked only where a price is minted or quoted. Status polls and
  // refund recovery for committed attempts are answered from OpenReceive's own
  // rows and never depend on (or wait for) the host's price hook.
  const priceFor = async (context: ResolveCheckoutContext): Promise<HostCheckoutPrice> => {
    const amount: unknown = await options.amountFor(context.reference, context);
    if (amount === null) throw hostError("Unknown reference.", 404, "NOT_FOUND");
    // The host owns prices, so an amount it returns in the wrong shape is a
    // host integration bug, never payer input: a 500 the operator sees in the
    // log, not a payer-blaming 400 from the service's request validation.
    const invalid = invalidHostPrice(amount);
    if (invalid !== undefined) {
      throw new HttpError(
        500,
        "INTERNAL",
        `amountFor returned an invalid price for this reference: ${invalid}`,
      );
    }
    return amount as HostCheckoutPrice;
  };
  const resolveCheckout: ResolveCheckoutHook = async (context) => {
    if (context.action === "swap.quote") {
      return resolvedPrice(await priceFor(context));
    }
    const attempts = normalizePayments(await payments.listForReference(context.reference));
    // Before the host is asked for a price: a host may well answer null for an
    // order it already knows is paid, and "unknown order" is the wrong thing to
    // tell the payer who paid it.
    const paid = attempts.find((payment) => payment.status === "settled");
    if (context.action === "checkout.prepare") {
      if (paid !== undefined) return resolvedPayment(undefined, paid);
      const pending = newestPending(attempts);
      return {
        ...resolvedPrice(await priceFor(context)),
        ...(pending === undefined ? {} : { pendingPaymentHash: pending.paymentHash }),
      };
    }
    const isCreate = context.action === "checkout.create" || context.action === "swap.create";
    if (isCreate && paid !== undefined) {
      throw hostError("This reference is already paid.", 409, "CONFLICT");
    }
    const amount = isCreate ? await priceFor(context) : undefined;

    const requestedHash = paymentHashHint(context.input);

    if (requestedHash !== undefined) {
      const selected = attempts.find((payment) => payment.paymentHash === requestedHash);
      if (selected === undefined) {
        throw hostError("Payment attempt not found for this reference.", 404, "NOT_FOUND");
      }
      // A hash-hinted CREATE may only re-serve a reusable pending attempt.
      // Without this, a settled or expired attempt would be re-served 201 with
      // stale payer instructions, bypassing the paid/expired guards below.
      //
      // UNREACHABLE OVER HTTP: assertDeclaredFields rejects `payment_hash` on
      // checkout.create / swap.create, so only a caller invoking this
      // resolveCheckout directly (not through the mounted handler) can get
      // here. Kept because such a caller can, not because the wire can.
      if (isCreate) {
        const now = clock();
        if (
          !isLivePaymentAttempt(selected, now) ||
          !isReusablePaymentAttempt(selected.expiresAt, now) ||
          !matchesCreateAction(selected, context.action, context.payInAsset)
        ) {
          throw hostError(
            "The selected payment attempt is not a reusable pending checkout.",
            409,
            "CONFLICT",
          );
        }
      }
      return {
        ...resolvedPayment(amount, selected),
        ...(paid === undefined ? {} : { paidAttempt: resolvedPayment(undefined, paid) }),
      };
    }

    if (isCreate) {
      const now = clock();
      const matching = attempts.filter(
        (payment) =>
          isLivePaymentAttempt(payment, now) &&
          matchesCreateAction(payment, context.action, context.payInAsset),
      );
      if (matching.length > 1) {
        throw hostError(
          "This reference has multiple unpaid checkouts in progress for this payment method; wait for them to expire before creating another.",
          409,
          "CONFLICT",
        );
      }
      const selected = matching[0];
      // `amount` is the host's price object, which may still carry the display
      // string; the service's amount validator rejects any field it does not
      // know, so it is peeled here exactly as it is on the reuse path.
      if (selected === undefined) return resolvedPrice(amount);
      // Reuse while comfortably before expiry; otherwise mint a replacement.
      if (!isReusablePaymentAttempt(selected.expiresAt, now)) return resolvedPrice(amount);
      return resolvedPayment(amount, selected);
    }

    // Every remaining action addresses one specific attempt; the HTTP routes
    // all require payment_hash, so a hash-less call here is a caller bug.
    throw hostError("payment_hash is required for this action.", 400, "INVALID_REQUEST");
  };

  return {
    resolveCheckout,
    onCheckoutCreated: async (input) => {
      try {
        await payments.commitAttempt(input);
      } catch (error) {
        if (error instanceof HttpError || isServiceErrorShape(error)) throw error;
        throw new HttpError(
          503,
          "INTERNAL",
          "Payment storage is unavailable; payer instructions were withheld. Please retry.",
          { retryable: true },
        );
      }
    },
    onPaid,
    payments,
  };
}

/**
 * What the payer is buying, in the host's own words — one optional display
 * string returned beside the price by `amountFor`. It is peeled off here so the
 * amount handed to the minting service stays exactly the price.
 */
export type HostCheckoutPrice = CreateCheckoutAmount & {
  readonly description?: string;
};

/**
 * Why a value `amountFor` returned is not a price, or undefined when it is
 * one: `{ sats }` as a positive integer (a number or a digit string), or
 * `{ currency, value }` with an uppercase currency code and a positive decimal
 * string, each optionally with a `description` string. The same shape the
 * service accepts for a direct checkout.
 */
function invalidHostPrice(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "expected { sats } or { currency, value }, or null for an unknown reference.";
  }
  const { description, ...amount } = value as Record<string, unknown>;
  if (description !== undefined && description !== null && typeof description !== "string") {
    return "description must be a string.";
  }
  const keys = Object.keys(amount);
  if (keys.length === 1 && keys[0] === "sats") {
    const sats = amount.sats;
    if (typeof sats === "number" && Number.isSafeInteger(sats) && sats > 0) return undefined;
    if (typeof sats === "string" && /^[0-9]+$/.test(sats) && BigInt(sats) > 0n) return undefined;
    return "sats must be a positive integer.";
  }
  if (keys.length !== 2 || !keys.includes("currency") || !keys.includes("value")) {
    return "expected { sats } or { currency, value }.";
  }
  const { currency, value: decimal } = amount;
  if (
    typeof currency !== "string" ||
    !(isBitcoinAmountCurrency(currency) || /^[A-Z]{3}$/.test(currency))
  ) {
    return "currency must be uppercase ISO 4217, BTC, SAT, or SATS.";
  }
  if (
    typeof decimal !== "string" ||
    !/^[0-9]+(?:\.[0-9]+)?$/.test(decimal) ||
    /^0+(?:\.0+)?$/.test(decimal)
  ) {
    return "value must be a positive decimal string.";
  }
  return undefined;
}

/** The response field, present only when the host returned one. */
function describePrice(price: HostCheckoutPrice): { readonly description?: string } {
  const description = price.description?.trim();
  return description === undefined || description.length === 0 ? {} : { description };
}

/** The price alone: the display string travels beside it, never inside the amount. */
function priceOnly(price: HostCheckoutPrice): CreateCheckoutAmount {
  const { description: _description, ...amount } = price;
  return amount as CreateCheckoutAmount;
}

/**
 * The resolved price as every branch must answer it: the amount with nothing
 * the service does not accept, plus the display string as its own field.
 */
function resolvedPrice(price: HostCheckoutPrice | undefined): {
  readonly amount?: CreateCheckoutAmount;
  readonly description?: string;
} {
  return price === undefined ? {} : { amount: priceOnly(price), ...describePrice(price) };
}

function resolvedPayment(
  amount: HostCheckoutPrice | undefined,
  payment: PaymentRecord,
): ResolvedHostCheckout {
  return {
    ...resolvedPrice(amount),
    paymentHash: payment.paymentHash,
    checkout: structuredClone(payment.checkout),
    // Carried so `payments/check` can serve the row path without re-listing
    // the rows this resolver just read.
    attemptStatus: { status: payment.status, paidAt: payment.paidAt },
    ...(payment.swapData === undefined || payment.swapData === null
      ? {}
      : { swapData: payment.swapData }),
  };
}

/**
 * The attempt a picker opened on this reference watches: the newest one still
 * pending, superseded or not, since a superseded invoice can still be paid.
 * Any pending attempt would do (`paid` answers for the whole order); the
 * newest is the one most likely still on the payer's wallet screen.
 */
function newestPending(payments: readonly PaymentRecord[]): PaymentRecord | undefined {
  let newest: PaymentRecord | undefined;
  for (const payment of payments) {
    if (payment.status !== "pending") continue;
    if (newest === undefined || payment.createdAt > newest.createdAt) newest = payment;
  }
  return newest;
}

/** The Ruby `live_at` model: pending, not superseded, and not yet expired. */
function isLivePaymentAttempt(
  payment: Pick<PaymentRecord, "status" | "statusReason" | "expiresAt">,
  now: number,
): boolean {
  return (
    payment.status === "pending" && payment.statusReason !== "superseded" && payment.expiresAt > now
  );
}

function matchesCreateAction(
  payment: PaymentRecord,
  action: ResolveCheckoutContext["action"],
  payInAsset: string | undefined,
): boolean {
  const isSwap = payment.swapData !== undefined && payment.swapData !== null;
  if (action === "checkout.create") return !isSwap;
  if (action !== "swap.create") return false;
  if (!isSwap) return false;
  if (payInAsset === undefined) return true;
  return payment.swapData?.providerOrder.pay_in_asset === payInAsset;
}

function normalizePayments(values: readonly PaymentRecord[]): readonly PaymentRecord[] {
  return values
    .map((payment) => ({
      ...payment,
      paymentHash: storedPaymentHash(payment.paymentHash),
    }))
    .sort(
      (left, right) =>
        right.createdAt - left.createdAt || right.paymentHash.localeCompare(left.paymentHash),
    );
}

/**
 * The request body's `payment_hash`, when it carries one. Only `payment.check`,
 * `swap.read` and `swap.refund` may declare it (see ROUTE_BODY_FIELDS); the
 * wire is snake_case, so there is no camelCase alias to read.
 */
function paymentHashHint(input: Readonly<Record<string, unknown>>): string | undefined {
  const value = input.payment_hash;
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw hostError("payment_hash must be a string.", 400, "INVALID_REQUEST");
  }
  return normalizePaymentHash(value);
}

/** The payer's `payment_hash` hint: malformed input is a payer 400. */
function normalizePaymentHash(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw hostError("payment_hash must be 64 hexadecimal characters.", 400, "INVALID_REQUEST");
  }
  return normalized;
}

/**
 * A hash read back out of the repository. Malformed here means the STORED row
 * is wrong — a repository or storage bug — so it must not surface as a
 * payer-blaming 400. Same distinction the handler's hostPaymentHash makes for
 * resolver-supplied hashes.
 */
function storedPaymentHash(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw hostError(
      "The payment repository returned a row with a malformed payment hash.",
      500,
      "INTERNAL",
    );
  }
  return normalized;
}

async function assertSettlementCommitted(
  repository: PaymentRepository,
  paymentHash: string,
): Promise<void> {
  const committed = await repository.findByPaymentHash(paymentHash);
  if (committed?.status !== "settled")
    throw new HttpError(
      503,
      "INTERNAL",
      "The payment settlement is not committed; retry reconciliation.",
      { retryable: true },
    );
}
