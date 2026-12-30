<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model;

use OpenReceive\Magento\Vendor\Brick\Math\BigDecimal;
use OpenReceive\Magento\Vendor\OpenReceive\Money\Money;

/**
 * What a paid invoice was made for. An invoice stays payable in the wallet
 * until it expires, whatever happens to the order behind it meanwhile. So a
 * payment invoices an order only when its Lightning invoice was made for
 * what the order comes to then, in the same currency: an amount is never
 * compared without its currency.
 */
class PaidPrice
{
    /**
     * The price in an attempt's committed checkout data: "7.00 USD", or its
     * sats ("14000 sats") for an order priced in bitcoin. Empty when the
     * data cannot be read.
     *
     * @param mixed $checkoutData
     * @return string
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
     * A price from ofCheckout() in a currency, as its value and ISO code;
     * null for sats and for a price that could not be read.
     *
     * @param string $paid
     * @return array{value: string, currency: string}|null
     */
    public static function fiat(string $paid): ?array
    {
        return preg_match('/\A([0-9]+(?:\.[0-9]+)?) ([A-Z]+)\z/', $paid, $match) === 1 ? ['value' => $match[1], 'currency' => $match[2]] : null;
    }

    /**
     * Whether a price from ofCheckout() is this one, an amountFor answer. A
     * price that is missing or unreadable on either side is never a match.
     *
     * @param string $paid
     * @param array<string, mixed>|null $price
     * @return bool
     */
    public static function is(string $paid, ?array $price): bool
    {
        if ($price === null || preg_match('/\A([0-9]+(?:\.[0-9]+)?) ([A-Z]+|sats)\z/', $paid, $match) !== 1) {
            return false;
        }
        $currency = strtoupper((string) ($price['currency'] ?? ''));
        $value = $price['value'] ?? null;
        if ($currency === '' || !is_string($value) || preg_match('/\A[0-9]+(?:\.[0-9]+)?\z/', $value) !== 1) {
            return false;
        }
        if ($match[2] === 'sats') {
            try {
                return Money::directToMsats($currency, $value) === (int) $match[1] * 1000;
            } catch (\Throwable) {
                return false;
            }
        }
        return $match[2] === $currency && BigDecimal::of($match[1])->isEqualTo($value);
    }

    /**
     * For a log line: the price, or words for one that could not be read.
     *
     * @param string $paid
     * @return string
     */
    public static function label(string $paid): string
    {
        return $paid !== '' ? $paid : 'an unknown amount';
    }
}
