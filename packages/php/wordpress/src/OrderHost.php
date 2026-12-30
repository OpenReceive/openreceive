<?php
declare(strict_types=1);
namespace OpenReceive\WP;
defined('ABSPATH') || exit;

use OpenReceive\Host;
use OpenReceive\Hosts\AfterPaid;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;

/**
 * WooCommerce orders; the reference is the order's id. A completion marker
 * commits with the settled row, then WooCommerce completes the payment once
 * that has committed, and only when the paid invoice was made for what the
 * order costs then.
 */
final class OrderHost implements Host, AfterPaid
{
    /** Order meta: a payment arrived whose invoice was made for another total than the order then had. */
    public const OTHER_TOTAL = '_openreceive_paid_other_total';

    public static function order(string $reference): ?\WC_Order
    {
        if (!preg_match('/\A[1-9][0-9]*\z/', $reference) || (string) (int) $reference !== $reference) { return null; }
        $order = wc_get_order((int) $reference);
        return $order instanceof \WC_Order && $order->get_payment_method() === 'openreceive' ? $order : null;
    }

    public static function cookie(\WC_Order $order, int $expires): string
    {
        return $expires . '.' . hash_hmac('sha256', $order->get_id() . ':' . $order->get_order_key() . ':' . $expires, wp_salt('auth'));
    }

    public function authorize(AuthorizeContext $context): bool
    {
        $order = self::order((string) ($context->resource['reference'] ?? ''));
        if ($order === null) { return false; }
        if (get_current_user_id() > 0 && $order->get_customer_id() === get_current_user_id()) { return true; }
        $session = WC()->session;
        foreach (['order_awaiting_payment', 'store_api_draft_order'] as $key) {
            if ($session && (int) $session->get($key) === $order->get_id()) { return true; }
        }
        // phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- The exact cookie is shape-checked and authenticated with hash_equals below.
        $cookie = wp_unslash($_COOKIE['openreceive_pay_' . $order->get_id()] ?? '');
        if (!is_string($cookie) || !preg_match('/\A([0-9]+)\.[0-9a-f]{64}\z/', $cookie, $match)) { return false; }
        $expires = (int) $match[1];
        return $expires >= time() && $expires <= time() + HOUR_IN_SECONDS && hash_equals(self::cookie($order, $expires), $cookie);
    }

    public function amountFor(string $reference): ?array
    {
        $order = self::order($reference);
        // The order's own currency is the one that counts; one that cannot be priced has no price here.
        if (!$order || !$order->needs_payment() || !Plugin::canPrice((string) $order->get_currency())) { return null; }
        // translators: %s is the store's order number.
        $description = sprintf(__('Order #%s', 'openreceive'), $order->get_order_number());
        return ['currency' => $order->get_currency(), 'value' => $order->get_total(), 'description' => $description];
    }

    public function onPaid(PaymentSettlement $settlement): void
    {
        $order = self::order($settlement->reference);
        if (!$order) { throw new \RuntimeException('Settlement order is missing.'); }
        $order->update_meta_data('_openreceive_payment_hash', $settlement->paymentHash);
        $order->update_meta_data('_openreceive_settled_at', $settlement->paidAt);
        $order->update_meta_data(PaidPrice::META, PaidPrice::of($settlement));
        // This marker commits in the same wpdb transaction as the settled row.
        $order->update_meta_data('_openreceive_completion_pending', 'yes');
        $order->save_meta_data();
    }

    public function afterPaid(PaymentSettlement $settlement): void
    {
        self::complete((int) $settlement->reference);
    }

    public static function complete(int $id): void
    {
        global $wpdb;
        $db = new WpdbConnection($wpdb);
        $lock = 'or-wc-' . hash('sha256', $wpdb->prefix . ':' . $id);
        $lock = substr($lock, 0, 64);
        if ((int) ($db->query('SELECT GET_LOCK(?, 0) AS acquired', [$lock])[0]['acquired'] ?? 0) !== 1) { return; }
        try {
            $order = self::order((string) $id);
            if (!$order || $order->get_meta('_openreceive_completion_pending') !== 'yes') { return; }
            $hash = (string) $order->get_meta('_openreceive_payment_hash');
            if ($order->needs_payment()) {
                // A merchant or another plugin can change a pending order after its invoice was made.
                $paid = (string) $order->get_meta(PaidPrice::META);
                if ($paid === '') { $paid = PaidPrice::ofAttempt($hash); }
                if (!PaidPrice::is($paid, (new self())->amountFor((string) $id))) {
                    self::noteOtherTotal($order, $hash, PaidPrice::label($paid));
                    return;
                }
                $order->payment_complete($hash);
            }
            // A cancelled/refunded order is an operator decision: never reopen it.
            if (!$order->is_paid()) {
                self::noteUnclaimedPayment($order, $hash);
                return;
            }
            $order->delete_meta_data('_openreceive_completion_pending');
            $order->save_meta_data();
        } finally { $db->query('SELECT RELEASE_LOCK(?)', [$lock]); }
    }

    /** Money reached the wallet for an order the merchant had closed, and nothing else would show it. Once per order. */
    private static function noteUnclaimedPayment(\WC_Order $order, string $hash): void
    {
        if ($order->get_meta('_openreceive_unclaimed_noted') === 'yes') { return; }
        /* translators: 1: the order's status, 2: the Lightning payment hash */
        $order->add_order_note(sprintf(__('A Lightning payment arrived while this order was %1$s. OpenReceive left the order as it is. The money is in your wallet: reinstate the order or refund the customer. Payment %2$s', 'openreceive'), $order->get_status(), $hash));
        $order->update_meta_data('_openreceive_unclaimed_noted', 'yes');
        $order->save_meta_data();
    }

    /**
     * The invoice that was paid was made for another total than the order has
     * now. The order stays unpaid and keeps no completion marker, so nothing
     * completes it later; the note is what tells the merchant. Once per order.
     */
    private static function noteOtherTotal(\WC_Order $order, string $hash, string $paid): void
    {
        /* translators: 1: what the paid invoice was made for, 2: what the order costs now, 3: the Lightning payment hash */
        $order->add_order_note(sprintf(__('A Lightning payment arrived for this order, but its invoice was made for %1$s and the order now costs %2$s. OpenReceive left the order unpaid. The money is in your wallet: settle the difference with the customer and complete the order, or refund the payment. Payment %3$s', 'openreceive'), $paid, $order->get_total() . ' ' . $order->get_currency(), $hash));
        $order->update_meta_data(self::OTHER_TOTAL, 'yes');
        $order->delete_meta_data('_openreceive_completion_pending');
        $order->save_meta_data();
    }

    /** Whether a payment arrived for the order that was made for another total (see noteOtherTotal). */
    public static function paidAtOtherTotal(\WC_Order $order): bool
    {
        return $order->get_meta(self::OTHER_TOTAL) === 'yes';
    }

    public static function repair(): void
    {
        // WC_Order query supports both HPOS and legacy stores. Limit each pass.
        $orders = wc_get_orders(['limit' => 50, 'payment_method' => 'openreceive',
            'status' => ['pending', 'failed', 'on-hold', 'processing', 'completed'],
            // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key, WordPress.DB.SlowDBQuery.slow_db_query_meta_value -- Bounded recovery of the host-owned durable completion marker, through the WC API for both storage modes.
            'meta_key' => '_openreceive_completion_pending', 'meta_value' => 'yes',
            'orderby' => 'ID', 'order' => 'ASC']);
        foreach ($orders as $order) {
            try { self::complete($order->get_id()); } catch (\Throwable) { /* Retain the durable marker for the next pass. */ }
        }
    }
}
