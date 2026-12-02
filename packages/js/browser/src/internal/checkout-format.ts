// Display formatting for the checkout UI: the countdown, amounts (msats,
// fiat, the combined caption), swap limits, the short labels for a payment
// hash / timestamp / invoice, and the HTML escaper every string renderer runs
// values through. Pure functions over values — nothing here reads a snapshot.

import {
  ceilDiv,
  decimalScaleFactor,
  formatDecimal,
  isBitcoinAmountCurrency,
  parseDecimal,
} from "@openreceive/core";

/**
 * The remaining seconds a screen reader is told about. The visible countdown
 * ticks every second, and a live region that read every tick would talk over
 * everything else on the page; this answers true only at the marks worth
 * hearing: every five minutes, each of the last five minutes, and 30 and 10
 * seconds before the end.
 */
export function countdownAnnouncementDue(seconds: number): boolean {
  const remaining = Math.trunc(seconds);
  if (remaining <= 0) return false;
  if (remaining === 30 || remaining === 10) return true;
  if (remaining % 60 !== 0) return false;
  return remaining <= 300 || remaining % 300 === 0;
}

export function formatCountdown(seconds: number): string {
  const safeSeconds = Math.max(0, Math.trunc(seconds));
  const minutes = Math.floor(safeSeconds / 60);
  const remainderSeconds = safeSeconds % 60;
  return `${minutes}:${remainderSeconds.toString().padStart(2, "0")}`;
}

/**
 * Trim insignificant trailing zeros from a decimal crypto amount for display,
 * e.g. "12.25900000" -> "12.259" and "5.000" -> "5". Only fractional digits are
 * stripped: integer amounts like "100" keep their zeros, and non-numeric input
 * is returned unchanged.
 */
export function formatDepositAmount(amount: string): string {
  if (!/^[0-9]+(?:\.[0-9]+)?$/.test(amount) || !amount.includes(".")) return amount;
  return amount.replace(/0+$/, "").replace(/\.$/, "");
}

/**
 * A crypto amount shortened for a glance: "12.34567891" -> "12.35",
 * "0.04213457" -> "0.04213", "5.00000000" -> "5".
 *
 * For an ESTIMATE only: the picker's amount line, which is marked "≈" and
 * read once before Continue. A quote carries eight decimals, which is a row of
 * digits nobody takes in and too wide for a phone. Four significant digits,
 * and never coarser than two decimals, rounded half up in exact integer math.
 * An amount the payer has to REPRODUCE (the deposit panel's) keeps every digit
 * and goes through {@link formatDepositAmount} instead. Non-numeric input is
 * returned unchanged.
 *
 * `cents` is for a coin pegged to a currency (USDT, USDC): it is read as money,
 * so it is shown as money, to the cent and always with both decimals:
 * "7.47712345" -> "7.48", "12.5" -> "12.50". An amount under half a cent keeps
 * its significant digits instead of reading "0.00".
 */
export function formatEstimateAmount(
  amount: string,
  options: { readonly cents?: boolean } = {},
): string {
  if (!/^[0-9]+(?:\.[0-9]+)?$/.test(amount)) return amount;
  const { units, scale } = parseDecimal(amount);
  if (options.cents === true) {
    const cents = rescaleHalfUp(units, scale, 2);
    if (cents > 0n || units === 0n) return formatDecimal(cents, 2);
  }
  // Digits left of the point: 2 for "12.3", 0 for "0.5", -1 for "0.04".
  const integerDigits = units.toString().length - scale;
  const decimals = Math.min(scale, Math.max(2, 4 - integerDigits));
  return formatDepositAmount(formatDecimal(rescaleHalfUp(units, scale, decimals), decimals));
}

/** Integer division rounded half up. */
export function roundedDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

/** Re-scale integer units from `scale` to `digits` decimal places, half-up. */
export function rescaleHalfUp(units: bigint, scale: number, digits: number): bigint {
  return roundedDiv(units * 10n ** BigInt(digits), 10n ** BigInt(scale));
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * THE msat rule, in one place: is this a value `formatMsats` can be
 * handed?
 *
 * Every rule in this file that judges an msat amount asks this instead of
 * repeating the `Number.isSafeInteger(...) && ... >= 0` pair, so the rule has
 * exactly one definition. `undefined` answers false, so callers holding an
 * optional amount need no extra check.
 */
function isDisplayableMsats(amountMsats: number | undefined): amountMsats is number {
  return amountMsats !== undefined && Number.isSafeInteger(amountMsats) && amountMsats >= 0;
}

/**
 * Throws on a non-amount, and every caller lets it: wire construction, amount
 * validation, and the display sites share this formatter, and a malformed
 * amount from our own server is a bug that must surface, not be smoothed over.
 */
export function formatMsats(amountMsats: number): string {
  if (!isDisplayableMsats(amountMsats)) {
    throw new RangeError("amount_msats must be a non-negative safe integer");
  }

  if (amountMsats % 1000 === 0) {
    const sats = amountMsats / 1000;
    return `${formatInteger(sats)} ${sats === 1 ? "sat" : "sats"}`;
  }

  return `${formatInteger(amountMsats)} msats`;
}

export function formatFiatAmount(
  fiat:
    | {
        readonly currency?: string;
        readonly value?: string;
      }
    | null
    | undefined,
): string | undefined {
  if (fiat?.currency === undefined || fiat.value === undefined) return undefined;
  if (fiat.currency === "BTC") return `${fiat.value} BTC`;
  // "SAT" and "SATS" are one currency to core's isBitcoinAmountCurrency, so
  // they render alike here rather than "SAT" falling through as pseudo-fiat.
  if (isBitcoinAmountCurrency(fiat.currency)) return `${fiat.value} sats`;
  const value = formatFiatValue(fiat.value);
  return fiat.currency === "USD" ? `$${value}` : `${value} ${fiat.currency}`;
}

/**
 * Money at exactly two decimals with thousands grouping: "87.0" (a Ruby
 * BigDecimal echo of the host's price) and "87" both render as "87.00",
 * "1234.5" as "1,234.50". Exact bigint math — a display value with more than
 * two decimals rounds half up, never through a binary float. Our own server
 * sent the string, so a malformed one throws (parseDecimal) rather than
 * quietly printing garbage on the payment screen.
 */
export function formatFiatValue(value: string): string {
  const { units, scale } = parseDecimal(value, "fiat.value");
  const cents = scale <= 2 ? units * decimalScaleFactor(2 - scale) : rescaleHalfUp(units, scale, 2);
  const [whole, fraction] = formatDecimal(cents, 2).split(".");
  return `${BigInt(whole).toLocaleString("en-US")}.${fraction}`;
}

/** Combined QR caption, e.g. `19,174 sats / $12.00 USD` — the ISO code, because "$" alone does not say which dollar. */
export function formatAmountCaption(options: {
  readonly amountLabel?: string;
  readonly fiatLabel?: string;
  readonly fiatCurrency?: string;
}): string | undefined {
  const fiat =
    options.fiatLabel === undefined
      ? undefined
      : options.fiatCurrency === "USD" && !options.fiatLabel.endsWith(" USD")
        ? `${options.fiatLabel} USD`
        : options.fiatLabel;
  if (options.amountLabel !== undefined && fiat !== undefined) {
    return `${options.amountLabel} / ${fiat}`;
  }
  return options.amountLabel ?? fiat;
}

function formatInteger(value: number): string {
  return value.toLocaleString("en-US");
}

/**
 * Renders an invoice-side (Lightning receive) msat limit as a short amount for
 * display under a disabled swap asset, e.g. "$10.00". Converts to the
 * checkout's own fiat currency using its rate; falls back to a sats figure when
 * the checkout is sats/BTC-denominated or no usable rate is available.
 *
 * Minimums ceil and maximums floor to the display scale so the note never
 * understates a floor or overstates a ceiling.
 */
export function formatSwapLimit(
  checkout: {
    readonly amount_msats: number;
    readonly fiat?: { readonly currency: string; readonly value: string };
  },
  limitMsats: number | undefined,
  rounding: "ceil" | "floor" = "ceil",
): string | undefined {
  // Same displayability rule as every other amount; the extra `=== 0` is this
  // function's own: the checkout amount is a DENOMINATOR below.
  if (
    !isDisplayableMsats(limitMsats) ||
    !isDisplayableMsats(checkout.amount_msats) ||
    checkout.amount_msats === 0
  ) {
    return undefined;
  }
  const fiat = checkout.fiat;
  // Only genuinely fiat-denominated checkouts scale: a bitcoin denomination
  // (BTC/SAT/SATS, per core) is already the sat figure below.
  if (fiat !== undefined && !isBitcoinAmountCurrency(fiat.currency)) {
    const scaled = scaleFiatLimitExact({
      fiatValue: fiat.value,
      amountMsats: checkout.amount_msats,
      limitMsats,
      rounding,
    });
    if (scaled !== undefined) {
      const formatted = formatFiatAmount({
        currency: fiat.currency,
        value: scaled,
      });
      if (formatted !== undefined) return formatted;
    }
  }
  const sats = rounding === "floor" ? Math.floor(limitMsats / 1000) : Math.ceil(limitMsats / 1000);
  return `${sats.toLocaleString("en-US")} ${sats === 1 ? "sat" : "sats"}`;
}

/**
 * Exact `invoice_fiat * limit_msats / amount_msats` at two decimal places.
 * Uses bigint only — never binary floats.
 */
function scaleFiatLimitExact(input: {
  readonly fiatValue: string;
  readonly amountMsats: number;
  readonly limitMsats: number;
  readonly rounding: "ceil" | "floor";
}): string | undefined {
  // Our own server's fiat value: parseDecimal throws on a malformed one rather
  // than quietly degrading the whole limit to sats.
  const fiat = parseDecimal(input.fiatValue);
  if (fiat.units <= 0n) return undefined;
  const outScale = 2;
  // result_units_at_2dp = round(fiat_units * limit / amount * 10^(2 - fiatScale))
  const numerator = fiat.units * BigInt(input.limitMsats) * 10n ** BigInt(outScale);
  const denominator = BigInt(input.amountMsats) * 10n ** BigInt(fiat.scale);
  if (denominator <= 0n) return undefined;
  const units =
    input.rounding === "floor" ? numerator / denominator : ceilDiv(numerator, denominator);
  return formatDecimal(units, outScale);
}

export function formatPaymentHashLabel(hash: string): string {
  return hash.length <= 16 ? hash : `${hash.slice(0, 8)}...${hash.slice(-8)}`;
}

/**
 * The largest unix-seconds value a `Date` can represent. The ECMAScript time
 * range is +/- 8.64e15 ms (ES2024 21.4.1.1); past it every `Date` method that
 * renders — `toISOString`, `toLocaleString` — throws `RangeError: Invalid time
 * value`.
 */
const MAX_DISPLAYABLE_UNIX_SECONDS = 8.64e15 / 1000;

/**
 * THE unix-timestamp rule, in one place: is this a value a clock can render?
 * Sibling of {@link isDisplayableMsats}. Renderability only — the ceiling is
 * the `Date` range and nothing narrower.
 */
function isDisplayableUnixSeconds(seconds: number | undefined): seconds is number {
  return (
    seconds !== undefined &&
    Number.isFinite(seconds) &&
    seconds > 0 &&
    seconds <= MAX_DISPLAYABLE_UNIX_SECONDS
  );
}

/**
 * ECHOES rather than throws on a value it cannot render — the one place this
 * rule reads differently from the amount rule above, deliberately.
 * `formatMsats` throws because wire construction and amount validation share
 * it and a bad amount there must surface; nothing constructs or validates
 * anything through this formatter, so degrading to the raw value is its
 * contract.
 */
export function formatUnixTime(seconds: number): string {
  if (!isDisplayableUnixSeconds(seconds)) return String(seconds);
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function formatInvoiceLabel(invoice: string): string {
  if (invoice.length <= 48) return invoice;
  return `${invoice.slice(0, 20)}…${invoice.slice(-16)}`;
}

/** The payer-facing labels a {@link CheckoutState} carries next to its raw fields. */
export interface CheckoutStateLabels {
  readonly amountLabel?: string;
  readonly fiatLabel?: string;
  readonly paymentHashLabel?: string;
}

/**
 * THE label rule — one copy, applied everywhere a checkout is shown.
 *
 * `normalizeCheckoutState` runs it so every CheckoutState already carries its
 * labels, and the elements renderer runs it over raw attributes in create mode,
 * before there is an attempt to build a state from. It replaces the label half
 * of the deleted `createCheckoutDisplayModel`; the other half (the `lightning:`
 * URI) belongs to `createCheckoutState`, which is the only place that knows the
 * rail.
 *
 * `transactionStateLabel` is deliberately NOT here: it was a verbatim copy of
 * `transaction_state`, which the state already carries, and nothing read it.
 */
export function deriveCheckoutStateLabels(source: {
  readonly amount_msats?: number;
  readonly fiat_quote?: {
    readonly fiat?: {
      readonly currency?: string;
      readonly value?: string;
    };
  } | null;
  readonly payment_hash?: string;
}): CheckoutStateLabels {
  const fiatLabel = formatFiatAmount(source.fiat_quote?.fiat);
  const amountLabel =
    source.amount_msats === undefined ? undefined : formatMsats(source.amount_msats);
  return {
    ...(amountLabel === undefined ? {} : { amountLabel }),
    ...(fiatLabel === undefined ? {} : { fiatLabel }),
    ...(source.payment_hash === undefined
      ? {}
      : { paymentHashLabel: formatPaymentHashLabel(source.payment_hash) }),
  };
}
