<?php

/**
 * @package     pkg_openreceive
 * @copyright   (C) 2026 OpenReceive
 * @license     GPL-2.0-or-later; see LICENSE
 */

declare(strict_types=1);

namespace OpenReceiveHikaShop;

use Brick\Math\BigDecimal;
use OpenReceive\Money\Money;

\defined('_JEXEC') or die;

/**
 * What a paid invoice was made for. HikaShop lets the merchant change an
 * order that is still unpaid: its products, its prices, its currency. The
 * invoice made before that stays payable in the wallet until it expires. So
 * a payment moves an order to its paid status only when its invoice was made
 * for what the order comes to then, in the same currency: an amount is never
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
     * A price from ofCheckout() in a currency, as its value and ISO code;
     * null for sats and for a price that could not be read.
     *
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
     * @param array<string, mixed>|null $price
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

    /** For a log line: the price, or words for one that could not be read. */
    public static function label(string $paid): string
    {
        return $paid !== '' ? $paid : 'an unknown amount';
    }
}
