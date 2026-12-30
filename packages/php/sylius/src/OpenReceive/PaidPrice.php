<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\OpenReceive;

use OpenReceive\Money\Money;

/**
 * What a paid invoice was made for. An invoice stays payable in the wallet
 * until it expires, whatever happens to the order behind it meanwhile. So a
 * payment completes an order's payment only when its invoice was made for
 * what that payment comes to now, in the same currency: an amount is never
 * compared without its currency.
 */
final class PaidPrice
{
    /**
     * The price in an attempt's committed checkout data: "7.00 USD", or its
     * sats ("14000 sats") for an order priced in bitcoin. Empty when the
     * data cannot be read.
     */
    public static function ofCheckout(mixed $checkoutData): string
    {
        $checkout = is_string($checkoutData) ? json_decode($checkoutData, true) : $checkoutData;
        if (!is_array($checkout)) {
            return '';
        }
        $quoted = $checkout['fiat_quote']['fiat'] ?? null;
        if (is_array($quoted) && is_string($quoted['value'] ?? null) && is_string($quoted['currency'] ?? null)) {
            return $quoted['value'] . ' ' . strtoupper($quoted['currency']);
        }
        // No quote: the order is priced in bitcoin, and the invoice's own amount is the price.
        $msats = $checkout['amount_msats'] ?? null;
        return is_int($msats) && $msats > 0 && $msats % 1000 === 0 ? intdiv($msats, 1000) . ' sats' : '';
    }

    /**
     * Whether a price from ofCheckout() is this one, an amountFor answer. A
     * price that is missing or unreadable on either side is never a match.
     *
     * @param array<string, mixed>|null $price
     */
    public static function is(string $paid, ?array $price): bool
    {
        if ($price === null || preg_match('/\A([0-9]+(?:\.[0-9]+)?) ([A-Z]+|sats)\z/', $paid, $match) !== 1) {
            return false;
        }
        $currency = strtoupper((string) ($price['currency'] ?? ''));
        $value = self::decimal($price['value'] ?? null);
        if ($currency === '' || $value === null) {
            return false;
        }
        if ($match[2] === 'sats') {
            try {
                return Money::directToMsats($currency, $value) === (int) $match[1] * 1000;
            } catch (\Throwable) {
                return false;
            }
        }
        return $match[2] === $currency && self::decimal($match[1]) === $value;
    }

    /** For a log line: the price, or words for one that could not be read. */
    public static function label(string $paid): string
    {
        return $paid !== '' ? $paid : 'an unknown amount';
    }

    /** A decimal string without the zeros that change nothing ("7.00" and "7" are one price), or null when it is not one. */
    private static function decimal(mixed $value): ?string
    {
        if (!is_string($value) || preg_match('/\A([0-9]+)(?:\.([0-9]+))?\z/', $value, $match) !== 1) {
            return null;
        }
        $whole = ltrim($match[1], '0');
        $fraction = rtrim($match[2] ?? '', '0');
        return ($whole === '' ? '0' : $whole) . ($fraction === '' ? '' : '.' . $fraction);
    }
}
