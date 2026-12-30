/**
 * Scalar readers for FixedFloat's loosely typed JSON: strings that may arrive
 * as numbers, optional nested paths, string-or-array fields, unix-seconds
 * timestamps, and plain decimal amounts. Every FixedFloat response reader
 * (orders, currencies, the transport envelope) builds on these.
 */

import { recordOrEmpty } from "@openreceive/core";

export function optionalCoercedString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return plainNumberString(value);
  return undefined;
}

/**
 * A number as plain decimal digits. JavaScript writes a number below 0.000001
 * (and one from 1e21 up) with an exponent: a dust amount the provider sent as
 * the JSON number 0.0000001 would read "1e-7", which is no decimal amount.
 * The digits are the number's own; only the point moves.
 */
function plainNumberString(value: number): string {
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (match === null) return text;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match;
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

export function optionalStringField(
  record: Record<string, unknown> | undefined,
  field: string,
): string | undefined {
  if (record === undefined) return undefined;
  return optionalCoercedString(record[field]);
}

export function optionalNestedString(value: unknown, path: readonly string[]): string | undefined {
  let current: unknown = value;
  for (const key of path) {
    current = recordOrEmpty(current)[key];
  }
  return optionalCoercedString(current);
}

export function optionalStringArrayField(
  record: Record<string, unknown> | undefined,
  field: string,
): readonly string[] {
  if (record === undefined) return [];
  const value = record[field];
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const string = optionalCoercedString(item);
      return string === undefined ? [] : [string];
    });
  }
  const string = optionalCoercedString(value);
  return string === undefined ? [] : [string];
}

export function requiredString(value: unknown, field: string): string {
  const string = optionalCoercedString(value);
  if (string === undefined) {
    throw new Error(`FixedFloat response missing ${field}.`);
  }
  return string;
}

export function readUnixSeconds(value: unknown): number | undefined {
  const numeric = typeof value === "string" ? Number(value) : value;
  return typeof numeric === "number" && Number.isSafeInteger(numeric) && numeric >= 0
    ? numeric
    : undefined;
}

/**
 * A provider-reported decimal amount. Absent means absent; present-but-unparsable
 * is a provider contract break and throws rather than silently dropping the
 * amount out of the normalized order.
 */
export function readDecimalAmountString(
  value: string | undefined,
  label: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (!/^[0-9]+(\.[0-9]+)?$/.test(value)) {
    throw new Error(`FixedFloat ${label} is not a decimal amount.`);
  }
  return value;
}
