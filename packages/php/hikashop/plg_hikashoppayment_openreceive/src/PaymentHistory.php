<?php

/**
 * @package     pkg_openreceive
 * @copyright   (C) 2026 OpenReceive
 * @license     GPL-2.0-or-later; see LICENSE
 */

declare(strict_types=1);

namespace OpenReceiveHikaShop;

use OpenReceive\Storage\DatabaseConnection;
use OpenReceive\Storage\PaymentsSchema;

\defined('_JEXEC') or die;

/**
 * A settled payment, written on its order the way HikaShop records a
 * payment notification: a row in the order's history whose payment id is
 * the payment hash, with the amount. It runs inside the settlement
 * transaction, on the connection the engine hands over, so it commits with
 * the payment row or rolls back with it. The status change comes after the
 * commit (Completion), because it is HikaShop's own work: emails, invoice
 * number, stock and other plugins' hooks.
 *
 * Plain SQL on HikaShop's tables, so it is tested without Joomla.
 */
final class PaymentHistory
{
    public const METHOD = 'openreceive';

    /** The history line of a payment whose invoice was made for another price than the order's. */
    public const OTHER_PRICE_REASON = 'Bitcoin Lightning payment for another amount than the order\'s';

    /**
     * Records the payment once; a second call for the same hash records
     * nothing. Returns whether it wrote the row.
     */
    public static function record(DatabaseConnection $db, string $prefix, int $orderId, string $paymentHash, string $amount, int $paidAt): bool
    {
        $table = $prefix . 'hikashop_history';
        $orders = $db->query('SELECT order_status FROM ' . $prefix . 'hikashop_order WHERE order_id = ?', [$orderId]);
        if ($orders === []) {
            throw new \RuntimeException("Order {$orderId} is missing; its payment {$paymentHash} is settled in the wallet.");
        }
        if ($db->query('SELECT history_id FROM ' . $table . ' WHERE history_order_id = ? AND history_payment_id = ?', [$orderId, $paymentHash]) !== []) {
            return false;
        }
        $db->execute(
            'INSERT INTO ' . $table . ' (history_order_id, history_created, history_ip, history_new_status, history_reason, history_notified, history_amount, history_package_id, history_payment_id, history_payment_method, history_data, history_type, history_user_id)'
            . ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                $orderId,
                $paidAt,
                '',
                (string) $orders[0]['order_status'],
                'Bitcoin Lightning payment received',
                0,
                $amount,
                0,
                $paymentHash,
                self::METHOD,
                'OpenReceive payment hash ' . $paymentHash,
                'payment',
                0,
            ],
        );
        return true;
    }

    /**
     * Whether a settled payment's invoice was made for another price than
     * $price, what the order comes to now (an amountFor answer; null when
     * HikaShop cannot say). Null when it is the order's price: the order can
     * be marked paid. Otherwise the order's history gets one line that says
     * both amounts, and the answer is what was paid and whether this call
     * wrote the line; a later call for the same payment writes nothing.
     *
     * @param array<string, mixed>|null $price
     * @return array{paid: string, noted: bool}|null
     */
    public static function otherPrice(DatabaseConnection $db, string $prefix, int $orderId, string $paymentHash, ?array $price, int $now): ?array
    {
        $rows = $db->query('SELECT checkout_data FROM ' . $prefix . PaymentsSchema::DEFAULT_TABLE . ' WHERE payment_hash = ?', [$paymentHash]);
        $paid = PaidPrice::ofCheckout((string) ($rows[0]['checkout_data'] ?? ''));
        if (PaidPrice::is($paid, $price)) {
            return null;
        }
        $table = $prefix . 'hikashop_history';
        $noted = $db->query(
            'SELECT history_id FROM ' . $table . ' WHERE history_order_id = ? AND history_payment_id = ? AND history_reason = ?',
            [$orderId, $paymentHash, self::OTHER_PRICE_REASON],
        );
        if ($noted !== []) {
            return ['paid' => PaidPrice::label($paid), 'noted' => false];
        }
        $orders = $db->query('SELECT order_status FROM ' . $prefix . 'hikashop_order WHERE order_id = ?', [$orderId]);
        $db->execute(
            'INSERT INTO ' . $table . ' (history_order_id, history_created, history_ip, history_new_status, history_reason, history_notified, history_amount, history_package_id, history_payment_id, history_payment_method, history_data, history_type, history_user_id)'
            . ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                $orderId,
                $now,
                '',
                (string) ($orders[0]['order_status'] ?? ''),
                self::OTHER_PRICE_REASON,
                0,
                PaidPrice::label($paid),
                0,
                $paymentHash,
                self::METHOD,
                'The Lightning invoice was made for ' . PaidPrice::label($paid) . '; the order now comes to ' . self::priceLabel($price) . '.'
                . ' OpenReceive left the order unpaid: settle the difference with the customer and confirm the order, or refund the payment. The money is in your wallet. OpenReceive payment hash ' . $paymentHash,
                'payment',
                0,
            ],
        );
        return ['paid' => PaidPrice::label($paid), 'noted' => true];
    }

    /** Whether a payment made for another price is noted on the order (otherPrice). */
    public static function otherPriceNoted(DatabaseConnection $db, string $prefix, int $orderId): bool
    {
        return $db->query('SELECT history_id FROM ' . $prefix . 'hikashop_history WHERE history_order_id = ? AND history_reason = ?', [$orderId, self::OTHER_PRICE_REASON]) !== [];
    }

    /** @param array<string, mixed>|null $price */
    public static function priceLabel(?array $price): string
    {
        return $price === null ? 'an unknown amount' : trim((string) ($price['value'] ?? '') . ' ' . (string) ($price['currency'] ?? ''));
    }

    /**
     * The orders with a settled payment that are still unpaid in HikaShop:
     * what is left to complete. An order whose payment was for another
     * price (otherPrice) is left to the merchant. The order id and the
     * reference compare as numbers, so the two tables' collations never meet.
     *
     * @param list<string> $unpaidStatuses
     * @return list<int>
     */
    public static function pending(DatabaseConnection $db, string $prefix, array $unpaidStatuses, int $limit = 50): array
    {
        $unpaidStatuses = array_values(array_filter($unpaidStatuses, static fn (string $status): bool => $status !== ''));
        if ($unpaidStatuses === []) {
            return [];
        }
        $rows = $db->query(
            'SELECT DISTINCT o.order_id FROM ' . $prefix . PaymentsSchema::DEFAULT_TABLE . ' p'
            . ' INNER JOIN ' . $prefix . 'hikashop_order o ON o.order_id = p.reference'
            . ' WHERE p.status = ? AND o.order_payment_method = ? AND o.order_type = ?'
            . ' AND o.order_status IN (' . implode(', ', array_fill(0, count($unpaidStatuses), '?')) . ')'
            . ' AND NOT EXISTS (SELECT 1 FROM ' . $prefix . 'hikashop_history h WHERE h.history_order_id = o.order_id AND h.history_payment_id = p.payment_hash AND h.history_reason = ?)'
            . ' ORDER BY o.order_id LIMIT ' . max(1, $limit),
            ['settled', self::METHOD, 'sale', ...$unpaidStatuses, self::OTHER_PRICE_REASON],
        );
        return array_map(static fn (array $row): int => (int) $row['order_id'], $rows);
    }
}
