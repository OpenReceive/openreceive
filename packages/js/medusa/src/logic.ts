// The plugin's decisions that need neither Medusa nor a database, so tests
// can hold them to their contract directly.

import { sanitizeEvent } from "@openreceive/node";

/**
 * A session can still be paid: the buyer has not paid it and Medusa has not
 * closed it. Medusa's other statuses are authorized, captured, canceled and
 * pending_authorization.
 */
export function isPayableStatus(status: unknown): boolean {
  return status === "pending" || status === "requires_more" || status === "error";
}

/**
 * The session's amount as the decimal string OpenReceive prices with, in the
 * currency's own minor units. Medusa keeps amounts as decimals with more
 * places than a currency has (a tax line can leave 10.333), so this rounds
 * half up on the decimal string, never through a float. Prefers
 * `raw_amount.value`, Medusa's exact form, over the numeric `amount`.
 */
export function decimalAmount(
  session: { readonly amount?: unknown; readonly raw_amount?: unknown },
  currency: string,
): string | null {
  const raw = session.raw_amount;
  const exact =
    raw !== null && typeof raw === "object" && "value" in raw
      ? String((raw as { value: unknown }).value)
      : typeof session.amount === "number" || typeof session.amount === "string"
        ? String(session.amount)
        : "";
  const match = /^(\d+)(?:\.(\d+))?$/.exec(exact.trim());
  if (match === null) return null;
  const digits = currencyDigits(currency);
  const whole = match[1] as string;
  const fraction = match[2] ?? "";
  const scaled = BigInt(whole + fraction.padEnd(digits, "0").slice(0, digits));
  const roundUp = fraction.length > digits && Number(fraction[digits]) >= 5;
  const minor = scaled + (roundUp ? 1n : 0n);
  if (minor <= 0n) return null;
  if (digits === 0) return minor.toString();
  const text = minor.toString().padStart(digits + 1, "0");
  return `${text.slice(0, -digits)}.${text.slice(-digits)}`;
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
 * The exact origins in Medusa's `storeCors` setting (`http.storeCors`,
 * comma-separated). A checkout on one of them may call the routes from
 * another site. Medusa also accepts patterns there; those are skipped,
 * because OpenReceive accepts a cross-site request only from an exact origin.
 */
export function exactOrigins(storeCors: unknown): string[] {
  if (typeof storeCors !== "string") return [];
  const origins = new Set<string>();
  for (const entry of storeCors.split(",")) {
    const candidate = entry.trim();
    if (!/^https?:\/\/[^/\s*]+$/i.test(candidate)) continue;
    try {
      const { origin } = new URL(candidate);
      if (origin === candidate.toLowerCase().replace(/\/$/, "")) origins.add(origin);
    } catch {
      // Not a URL: a pattern Medusa matches on its own.
    }
  }
  return [...origins];
}

/**
 * The Medusa payment session a provider call is about. Medusa puts the
 * session's id into the data it hands `initiatePayment`, which the plugin
 * keeps in the session's data, and passes it again as the idempotency key.
 */
export function sessionIdOf(
  data: Readonly<Record<string, unknown>> | undefined,
  context?: { readonly idempotency_key?: unknown },
): string | undefined {
  const fromData = data?.session_id;
  if (typeof fromData === "string" && fromData.length > 0) return fromData;
  const fromContext = context?.idempotency_key;
  return typeof fromContext === "string" && fromContext.length > 0 ? fromContext : undefined;
}

/**
 * An amount Medusa hands a provider, for a log line: a number, a string, or
 * one of its BigNumber objects, which serializes to its numeric value.
 */
export function formatAmount(amount: unknown): string {
  if (typeof amount === "number" || typeof amount === "string") return String(amount);
  if (amount !== null && typeof amount === "object") {
    const numeric = (amount as { numeric?: unknown }).numeric;
    if (typeof numeric === "number" || typeof numeric === "string") return String(numeric);
    try {
      const json = JSON.parse(JSON.stringify(amount)) as unknown;
      if (typeof json === "number" || typeof json === "string") return String(json);
    } catch {
      // Not serializable: the fallback below.
    }
  }
  return "an amount";
}

/**
 * The attempt that paid a session, if any: the first one settled. A second
 * invoice of the same session paid as well is kept with a status reason
 * (`duplicate_settlement`) and names the payment only when no other does.
 */
export function settledAttempt<
  T extends {
    readonly status: string;
    readonly statusReason?: string | null;
    readonly paymentHash: string;
    readonly paidAt: number | null;
  },
>(records: readonly T[]): T | undefined {
  const settled = records.filter((record) => record.status === "settled");
  return settled.find((record) => (record.statusReason ?? null) === null) ?? settled[0];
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

/** How often a paid session is tried before it is reported as needing attention. */
export const MAX_PLACE_ATTEMPTS = 3;
/** After that it is tried again this often, for as long as the scheduled pass still reads it. */
export const PLACE_RETRY_SECONDS = 60 * 60;

/** A paid session Medusa would not take: how often it was tried, and when last (unix seconds). */
export interface PlaceFailure {
  readonly tries: number;
  readonly lastAt: number;
  /** Trying again cannot help. */
  readonly final?: true;
}

/**
 * Whether a paid session is handed to Medusa now. The first tries follow
 * each other; after them it is one try an hour, so a payment that failed for
 * a passing reason (the database was away, an item was out of stock) is placed once the reason is gone,
 * without a restart.
 */
export function mayPlace(failure: PlaceFailure | undefined, now: number): boolean {
  if (failure === undefined || failure.tries < MAX_PLACE_ATTEMPTS) return true;
  return failure.final !== true && now - failure.lastAt >= PLACE_RETRY_SECONDS;
}

/**
 * An error's message for Medusa's log, through the redaction every
 * OpenReceive log line gets: a wallet, relay or database error can carry an
 * NWC code or a swap provider key.
 */
export function logText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return String(sanitizeEvent({ level: "error", event: "plugin.log", message }).message);
}
