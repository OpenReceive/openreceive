// The plugin's decisions that need neither Vendure nor a database, so tests
// can hold them to their contract directly.

import { sanitizeEvent } from "@openreceive/node";

/**
 * An amount Vendure stores, an integer in units of 10^-precision (2 unless
 * the shop's MoneyStrategy says otherwise, whatever the currency), as the
 * decimal string OpenReceive prices with, in the currency's own minor units.
 * Vendure keeps a yen price with two places too, so 100050 at precision 2 is
 * 1000.50 JPY and prices as 1001: half up, on the digits, never a float.
 */
export function decimalAmount(stored: number, precision: number, currency: string): string | null {
  if (!Number.isSafeInteger(stored) || stored <= 0) return null;
  if (!Number.isInteger(precision) || precision < 0 || precision > 12) return null;
  const digits = currencyDigits(currency);
  const text = String(stored).padStart(precision + 1, "0");
  const whole = text.slice(0, text.length - precision);
  const fraction = text.slice(text.length - precision);
  const scaled = BigInt(whole + fraction.padEnd(digits, "0").slice(0, digits));
  const roundUp = fraction.length > digits && Number(fraction[digits]) >= 5;
  const minor = scaled + (roundUp ? 1n : 0n);
  if (minor <= 0n) return null;
  if (digits === 0) return minor.toString();
  const out = minor.toString().padStart(digits + 1, "0");
  return `${out.slice(0, -digits)}.${out.slice(-digits)}`;
}

/** Minor-unit digits for an ISO currency code (2 for USD, 0 for JPY, 3 for KWD). */
export function currencyDigits(currency: string): number {
  try {
    return (
      new Intl.NumberFormat("en", {
        style: "currency",
        currency: currency.toUpperCase(),
      }).resolvedOptions().maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

/**
 * An order a buyer can still start paying: Vendure's checkout states before
 * an order is placed. Every other state means it is paid, placed or gone.
 */
export function isOpenOrderState(state: unknown): boolean {
  return state === "AddingItems" || state === "ArrangingPayment";
}

/**
 * What is still due on an order: its total with tax, less what payments in
 * the given states already cover, net of their settled refunds, as Vendure's
 * own totalCoveredByPayments counts them.
 */
export function amountDue(order: {
  readonly totalWithTax: number;
  readonly payments?: readonly {
    readonly state: string;
    readonly amount: number;
    readonly refunds?: readonly { readonly state: string; readonly total: number }[];
  }[];
}): number {
  let covered = 0;
  for (const payment of order.payments ?? []) {
    if (payment.state !== "Authorized" && payment.state !== "Settled") continue;
    const refunded = (payment.refunds ?? [])
      .filter((refund) => refund.state === "Settled")
      .reduce((sum, refund) => sum + refund.total, 0);
    covered += payment.amount - refunded;
  }
  return order.totalWithTax - covered;
}

/**
 * The exact origins in Vendure's `apiOptions.cors.origin`. A checkout on one
 * of them may call the routes from the browser on another site. A pattern,
 * `true` (any origin, Vendure's dev setting) or a function is skipped,
 * because OpenReceive accepts a cross-site request only from an exact origin.
 */
export function exactOrigins(cors: unknown): string[] {
  const origin =
    cors !== null && typeof cors === "object" ? (cors as { origin?: unknown }).origin : undefined;
  const entries =
    typeof origin === "string" ? origin.split(",") : Array.isArray(origin) ? origin : [];
  const origins = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const candidate = entry.trim();
    if (!/^https?:\/\/[^/\s*]+$/i.test(candidate)) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.origin === candidate.toLowerCase()) origins.add(parsed.origin);
    } catch {
      // Not a URL: Vendure matches it as it sees fit.
    }
  }
  return [...origins];
}

/**
 * The SQL dialect OpenReceive speaks to the database Vendure runs on, or
 * undefined for SQLite and sql.js: TypeORM shares their single connection
 * between Vendure and the plugin, which cannot serialize OpenReceive's
 * settlement transactions against Vendure's own.
 */
export function sqlDialect(type: unknown): "postgres" | "mysql" | undefined {
  if (type === "postgres") return "postgres";
  if (type === "mysql" || type === "mariadb") return "mysql";
  return undefined;
}

/** The settled attempt among a reference's payment attempts, if any. */
export function settledAttempt<
  T extends {
    readonly status: string;
    readonly paymentHash: string;
    readonly paidAt: number | null;
  },
>(records: readonly T[]): T | undefined {
  return records.find((record) => record.status === "settled");
}

/** How many rows the scheduled task's sweep reads at a time. */
export const SWEEP_PAGE_SIZE = 200;

/**
 * Every row of a query read one page at a time by a key that only grows:
 * `page(after)` answers at most `size` rows whose key is greater than `after`,
 * in key order (the first call gets ""). A short page is the last one. A week
 * of paid orders is read in full this way, however many there were.
 */
export async function eachPage<Row>(
  size: number,
  page: (after: string) => Promise<readonly Row[]>,
  keyOf: (row: Row) => string,
  visit: (rows: readonly Row[]) => Promise<void>,
): Promise<void> {
  for (let after = ""; ; ) {
    const rows = await page(after);
    if (rows.length > 0) await visit(rows);
    if (rows.length < size) return;
    const next = keyOf(rows[rows.length - 1] as Row);
    // The database orders the keys by its own rules, so only "did not move"
    // is tested here: such a page would be read forever.
    if (next === after) return;
    after = next;
  }
}

/**
 * Whether a Content-Type header is `application/json`, by its media type
 * alone: parameters are ignored and case is folded. A header that only
 * mentions it (`text/plain; x=application/json`, which a form on another
 * site can send without a CORS preflight) is not JSON.
 */
export function isJsonContentType(header: unknown): boolean {
  if (typeof header !== "string") return false;
  return header.split(";")[0]?.trim().toLowerCase() === "application/json";
}

/** How often a paid order is tried before it is reported as needing attention. */
export const MAX_PLACE_ATTEMPTS = 3;
/** After that it is tried again this often, for as long as the scheduled pass still reads it. */
export const PLACE_RETRY_SECONDS = 60 * 60;

/** A paid order Vendure would not take: how often it was tried, and when last (unix seconds). */
export interface PlaceFailure {
  readonly tries: number;
  readonly lastAt: number;
  /** Trying again cannot help. */
  readonly final?: true;
}

/**
 * Whether a paid order is handed to Vendure now. The first tries follow
 * each other; after them it is one try an hour, so a payment that failed for
 * a passing reason (the database was away, the payment method was switched off) is placed once the reason is gone,
 * without a restart.
 */
export function mayPlace(failure: PlaceFailure | undefined, now: number): boolean {
  if (failure === undefined || failure.tries < MAX_PLACE_ATTEMPTS) return true;
  return failure.final !== true && now - failure.lastAt >= PLACE_RETRY_SECONDS;
}

/**
 * An error's message for Vendure's log, through the redaction every
 * OpenReceive log line gets: a wallet, relay or database error can carry an
 * NWC code or a swap provider key.
 */
export function logText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return String(sanitizeEvent({ level: "error", event: "plugin.log", message }).message);
}
