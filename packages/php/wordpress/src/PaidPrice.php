<?php
declare(strict_types=1);
namespace OpenReceive\WP;
defined('ABSPATH') || exit;

use OpenReceive\Money\Money;
use OpenReceive\PaymentSettlement;

/**
 * What a paid invoice was made for. A store can change a pending order after
 * its invoice exists: Easy Digital Downloads rebuilds a resumed order from the
 * cart, a merchant edits a WooCommerce order, another plugin adds a fee. The
 * earlier invoice stays payable in the wallet until it expires, so a payment
 * completes an order only when its invoice was made for what the order costs
 * now. Each host writes the price on the order with the settlement and
 * compares it before it completes the order.
 */
final class PaidPrice
{
    /** Order meta, in either store: what the paid invoice was made for, as of() gives it. */
    public const META = '_openreceive_paid_price';

    /**
     * What the settled invoice was made for, read inside the settlement
     * transaction: "7.00 USD", or its sats ("14000 sats") in a store that
     * prices in bitcoin. Empty when the attempt cannot be read.
     */
    public static function of(PaymentSettlement $settlement): string
    {
        global $wpdb;
        $rows = $settlement->connection?->query("SELECT checkout_data FROM {$wpdb->prefix}openreceive_payments WHERE payment_hash = ?", [$settlement->paymentHash]) ?? [];
        return self::ofCheckout(json_decode((string) ($rows[0]['checkout_data'] ?? ''), true));
    }

    /** The same from the committed attempt, for an order settled before the price was written on it. */
    public static function ofAttempt(string $paymentHash): string
    {
        try {
            return self::ofCheckout(Plugin::repository()->findByPaymentHash($paymentHash)?->checkout);
        } catch (\Throwable) {
            return '';
        }
    }

    /**
     * Whether a price from of() is this one, an amountFor answer. A price that
     * is missing or unreadable on either side is never a match.
     *
     * @param array<string, mixed>|null $price
     */
    public static function is(string $paid, ?array $price): bool
    {
        if ($price === null || !preg_match('/\A([0-9]+(?:\.[0-9]+)?) ([A-Z]+|sats)\z/', $paid, $match)) { return false; }
        $currency = strtoupper((string) ($price['currency'] ?? ''));
        $value = self::decimal($price['value'] ?? null);
        if ($currency === '' || $value === null) { return false; }
        if ($match[2] === 'sats') {
            try {
                return Money::directToMsats($currency, $value) === (int) $match[1] * 1000;
            } catch (\Throwable) {
                return false;
            }
        }
        return $match[2] === $currency && self::decimal($match[1]) === $value;
    }

    /** For an order note: the price, or words for one that could not be read. */
    public static function label(string $paid): string
    {
        return $paid !== '' ? $paid : __('an unknown amount', 'openreceive');
    }

    /** The price in an attempt's committed checkout data, as of() gives it. */
    public static function ofCheckout(mixed $checkout): string
    {
        if (!is_array($checkout)) { return ''; }
        $quoted = $checkout['fiat_quote']['fiat'] ?? null;
        if (is_array($quoted) && is_string($quoted['value'] ?? null) && is_string($quoted['currency'] ?? null)) {
            return $quoted['value'] . ' ' . strtoupper($quoted['currency']);
        }
        // No quote: the store prices in bitcoin, and the invoice's own amount is the price.
        $msats = $checkout['amount_msats'] ?? null;
        return is_int($msats) && $msats > 0 && $msats % 1000 === 0 ? intdiv($msats, 1000) . ' sats' : '';
    }

    /** A decimal string without the zeros that change nothing ("7.00" and "7" are one price), or null when it is not one. */
    private static function decimal(mixed $value): ?string
    {
        if (!is_string($value) || !preg_match('/\A([0-9]+)(?:\.([0-9]+))?\z/', $value, $match)) { return null; }
        $whole = ltrim($match[1], '0');
        $fraction = rtrim($match[2] ?? '', '0');
        return ($whole === '' ? '0' : $whole) . ($fraction === '' ? '' : '.' . $fraction);
    }
}
