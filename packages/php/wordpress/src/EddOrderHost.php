<?php
declare(strict_types=1);
namespace OpenReceive\WP;
defined('ABSPATH') || exit;

use OpenReceive\Host;
use OpenReceive\Hosts\AfterPaid;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;
use OpenReceive\Storage\PaymentRecord;

/**
 * Easy Digital Downloads orders. Their references carry a prefix, edd-<order
 * id>, so they never meet a WooCommerce order id on a site that runs both.
 * Settlement follows the WooCommerce host: a completion marker commits with
 * the settled row, then EDD completes the order once that has committed, and
 * only when the paid invoice was made for what the order costs then.
 */
final class EddOrderHost implements Host, AfterPaid
{
    public const PREFIX = 'edd-';
    /** Order meta: a payment arrived whose invoice was made for another total than the order then had. */
    public const OTHER_TOTAL = '_openreceive_paid_other_total';

    public static function reference(int $orderId): string { return self::PREFIX . $orderId; }

    public static function order(string $reference): ?\EDD\Orders\Order
    {
        if (!function_exists('edd_get_order') || !preg_match('/\Aedd-([1-9][0-9]*)\z/', $reference, $match)) { return null; }
        $order = edd_get_order((int) $match[1]);
        return $order instanceof \EDD\Orders\Order && $order->gateway === EddGateway::ID && $order->type === 'sale' ? $order : null;
    }

    public static function cookie(\EDD\Orders\Order $order, int $expires): string
    {
        return $expires . '.' . hash_hmac('sha256', 'edd:' . $order->id . ':' . $order->payment_key . ':' . $expires, wp_salt('auth'));
    }

    /** The buyer signed in as the order's customer, or the browser EDD showed the order's receipt to (a signed cookie). */
    public function authorize(AuthorizeContext $context): bool
    {
        $order = self::order((string) ($context->resource['reference'] ?? ''));
        if ($order === null) { return false; }
        if (get_current_user_id() > 0 && (int) $order->user_id === get_current_user_id()) { return true; }
        // phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- The exact cookie is shape-checked and authenticated with hash_equals below.
        $cookie = wp_unslash($_COOKIE['openreceive_pay_edd_' . $order->id] ?? '');
        if (!is_string($cookie) || !preg_match('/\A([0-9]+)\.[0-9a-f]{64}\z/', $cookie, $match)) { return false; }
        $expires = (int) $match[1];
        return $expires >= time() && $expires <= time() + HOUR_IN_SECONDS && hash_equals(self::cookie($order, $expires), $cookie);
    }

    public function amountFor(string $reference): ?array
    {
        $order = self::order($reference);
        // The order's own currency is the one that counts; one that cannot be priced has no price here.
        if (!$order || $order->status !== 'pending' || (float) $order->total <= 0 || !Plugin::canPrice((string) $order->currency)) { return null; }
        // translators: %s is the store's order number.
        $description = sprintf(__('Order #%s', 'openreceive'), $order->get_number());
        return [...self::price($order->total, (string) $order->currency), 'description' => $description];
    }

    /**
     * A total as the checkout is asked for it, in the currency's own decimals.
     *
     * @return array{currency: string, value: string}
     */
    public static function price(mixed $total, string $currency): array
    {
        $decimals = function_exists('edd_currency_decimal_filter') ? (int) edd_currency_decimal_filter(2, $currency) : 2;
        return ['currency' => strtoupper($currency), 'value' => number_format((float) $total, $decimals, '.', '')];
    }

    /**
     * The order's attempts that are neither expired nor failed: a payment for
     * one may still arrive, or already has. Each invoice was made for what the
     * order cost then.
     *
     * @return list<PaymentRecord>
     */
    public static function openAttempts(int $orderId): array
    {
        return array_values(array_filter(
            Plugin::repository()->listForReference(self::reference($orderId)),
            static fn (PaymentRecord $attempt): bool => !in_array($attempt->status, ['expired', 'failed'], true)
        ));
    }

    public function onPaid(PaymentSettlement $settlement): void
    {
        $order = self::order($settlement->reference);
        if (!$order) { throw new \RuntimeException('Settlement order is missing.'); }
        $id = (int) $order->id;
        edd_update_order_meta($id, '_openreceive_payment_hash', $settlement->paymentHash);
        edd_update_order_meta($id, '_openreceive_settled_at', $settlement->paidAt);
        edd_update_order_meta($id, PaidPrice::META, PaidPrice::of($settlement));
        // This marker commits in the same wpdb transaction as the settled row.
        edd_update_order_meta($id, '_openreceive_completion_pending', 'yes');
    }

    public function afterPaid(PaymentSettlement $settlement): void
    {
        $order = self::order($settlement->reference);
        // EDD reads ids from the database as strings.
        if ($order) { self::complete((int) $order->id); }
    }

    public static function complete(int $id): void
    {
        global $wpdb;
        $db = new WpdbConnection($wpdb);
        $lock = substr('or-edd-' . hash('sha256', $wpdb->prefix . ':' . $id), 0, 64);
        if ((int) ($db->query('SELECT GET_LOCK(?, 0) AS acquired', [$lock])[0]['acquired'] ?? 0) !== 1) { return; }
        try {
            $order = self::order(self::reference($id));
            if (!$order || edd_get_order_meta($id, '_openreceive_completion_pending', true) !== 'yes') { return; }
            $hash = (string) edd_get_order_meta($id, '_openreceive_payment_hash', true);
            if ($order->status === 'pending') {
                // Easy Digital Downloads rebuilds a resumed order from the cart, so the
                // order may cost more now than when this invoice was made.
                $paid = (string) edd_get_order_meta($id, PaidPrice::META, true);
                if ($paid === '') { $paid = PaidPrice::ofAttempt($hash); }
                if (!PaidPrice::is($paid, (new self())->amountFor(self::reference($id)))) {
                    self::noteOtherTotal($order, $hash, PaidPrice::label($paid));
                    return;
                }
                // Completing the order sends EDD's receipt and opens the downloads.
                edd_update_order_status($id, 'complete');
                edd_set_payment_transaction_id($id, $hash);
                edd_insert_payment_note($id, sprintf('OpenReceive Lightning payment %s', $hash));
            }
            // A refunded or revoked order is an operator decision: never reopen it.
            $status = edd_get_order($id)?->status;
            if ($status !== 'complete') {
                self::noteUnclaimedPayment($id, $hash, (string) $status);
                return;
            }
            edd_delete_order_meta($id, '_openreceive_completion_pending');
        } finally { $db->query('SELECT RELEASE_LOCK(?)', [$lock]); }
    }

    /** Money reached the wallet for an order the merchant had closed, and nothing else would show it. Once per order. */
    private static function noteUnclaimedPayment(int $id, string $hash, string $status): void
    {
        if (edd_get_order_meta($id, '_openreceive_unclaimed_noted', true) === 'yes') { return; }
        /* translators: 1: the order's status, 2: the Lightning payment hash */
        edd_insert_payment_note($id, sprintf(__('A Lightning payment arrived while this order was %1$s. OpenReceive left the order as it is. The money is in your wallet: reinstate the order or refund the customer. Payment %2$s', 'openreceive'), $status, $hash));
        edd_update_order_meta($id, '_openreceive_unclaimed_noted', 'yes');
    }

    /**
     * The invoice that was paid was made for another total than the order has
     * now. The order stays unpaid and keeps no completion marker, so nothing
     * completes it later; the note is what tells the merchant. Once per order.
     */
    private static function noteOtherTotal(\EDD\Orders\Order $order, string $hash, string $paid): void
    {
        $id = (int) $order->id;
        $now = self::price($order->total, (string) $order->currency);
        /* translators: 1: what the paid invoice was made for, 2: what the order costs now, 3: the Lightning payment hash */
        edd_insert_payment_note($id, sprintf(__('A Lightning payment arrived for this order, but its invoice was made for %1$s and the order now costs %2$s. OpenReceive left the order unpaid. The money is in your wallet: settle the difference with the customer and complete the order, or refund the payment. Payment %3$s', 'openreceive'), $paid, $now['value'] . ' ' . $now['currency'], $hash));
        edd_update_order_meta($id, self::OTHER_TOTAL, 'yes');
        edd_delete_order_meta($id, '_openreceive_completion_pending');
    }

    /** Whether a payment arrived for the order that was made for another total (see noteOtherTotal). */
    public static function paidAtOtherTotal(int $orderId): bool
    {
        return edd_get_order_meta($orderId, self::OTHER_TOTAL, true) === 'yes';
    }

    public static function repair(): void
    {
        global $wpdb;
        if (!function_exists('edd_get_order')) { return; }
        // Read the markers from the table itself: EDD caches order queries for
        // the request, which would miss a marker this request just committed.
        $db = new WpdbConnection($wpdb);
        // Only orders repair can finish: a revoked order keeps its marker, and fifty of those would hide every later order.
        $rows = $db->query("SELECT m.edd_order_id FROM {$wpdb->prefix}edd_ordermeta m JOIN {$wpdb->prefix}edd_orders o ON o.id = m.edd_order_id WHERE m.meta_key = ? AND m.meta_value = ? AND o.status IN ('pending', 'complete') ORDER BY m.edd_order_id LIMIT 50", ['_openreceive_completion_pending', 'yes']);
        foreach ($rows as $row) {
            try { self::complete((int) $row['edd_order_id']); } catch (\Throwable) { /* Retain the durable marker for the next pass. */ }
        }
    }
}
