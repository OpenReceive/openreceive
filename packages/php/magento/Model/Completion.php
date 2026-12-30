<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model;

use OpenReceive\Magento\Vendor\OpenReceive\Storage\DatabaseConnection;

/**
 * The orders the cron job looks after, as plain queries over Magento's
 * sales_order and the engine's payments table (so they are tested without
 * Magento): paid orders whose emails did not go out after the payment
 * committed, orders paid while they were no longer waiting for it, and the
 * orders Magento's pending-order cleanup must not cancel yet.
 */
class Completion
{
    /** At most this many orders per pass. */
    public const BATCH = 50;

    /** Emails are retried for orders paid within this many days. */
    public const EMAIL_DAYS = 7;

    /**
     * Orders paid through this module whose order email has not gone out.
     *
     * A settled payment leaves an order in Processing, or in Complete when
     * it has nothing to ship (virtual or downloadable products only):
     * Magento moves such an order on in the same save. Host::sendEmails
     * decides whether a Complete order is this module's to mail.
     *
     * @param DatabaseConnection $db
     * @param string $orders the sales_order table
     * @param string $payments the engine's payments table
     * @param int $now
     * @return list<int> order entity ids
     */
    public static function unsentEmails(DatabaseConnection $db, string $orders, string $payments, int $now): array
    {
        $rows = $db->query(
            'SELECT DISTINCT o.entity_id FROM ' . $orders . ' o'
            . ' INNER JOIN ' . $payments . ' p ON p.reference = o.entity_id'
            . ' WHERE p.status = ? AND p.paid_at >= ? AND o.state IN (?, ?) AND o.email_sent IS NULL'
            . ' ORDER BY o.entity_id LIMIT ' . self::BATCH,
            ['settled', gmdate('Y-m-d H:i:s', $now - self::EMAIL_DAYS * 86400), 'processing', 'complete'],
        );
        return array_map(static fn (array $row): int => (int) $row['entity_id'], $rows);
    }

    /**
     * Orders whose payment settled while they were no longer waiting for it: canceled, on hold, closed.
     *
     * @param DatabaseConnection $db
     * @param string $orders
     * @param string $payments
     * @return list<array{entity_id: int, increment_id: string, state: string, payment_hash: string}>
     */
    public static function paidWhileClosed(DatabaseConnection $db, string $orders, string $payments): array
    {
        $rows = $db->query(
            'SELECT o.entity_id, o.increment_id, o.state, p.payment_hash FROM ' . $orders . ' o'
            . ' INNER JOIN ' . $payments . ' p ON p.reference = o.entity_id'
            . ' WHERE p.status = ? AND p.status_reason IS NULL AND o.state IN (?, ?, ?)'
            . ' ORDER BY o.entity_id DESC LIMIT ' . self::BATCH,
            ['settled', 'canceled', 'holded', 'closed'],
        );
        return array_map(static fn (array $row): array => [
            'entity_id' => (int) $row['entity_id'],
            'increment_id' => (string) $row['increment_id'],
            'state' => (string) $row['state'],
            'payment_hash' => (string) $row['payment_hash'],
        ], $rows);
    }

    /**
     * The pending_payment orders of this method with an attempt the wallet has not yet proven unpaid.
     *
     * An attempt stays pending until a successful wallet scan at or after its
     * invoice's expiry plus the grace window closes it; until then its payment
     * may still settle, so Magento must not cancel the order under it.
     *
     * @param DatabaseConnection $db
     * @param string $orders
     * @param string $orderPayments the sales_order_payment table
     * @param string $payments
     * @return list<int> order entity ids
     */
    public static function stillPayable(DatabaseConnection $db, string $orders, string $orderPayments, string $payments): array
    {
        $rows = $db->query(
            'SELECT DISTINCT o.entity_id FROM ' . $orders . ' o'
            . ' INNER JOIN ' . $orderPayments . ' op ON op.parent_id = o.entity_id'
            . ' INNER JOIN ' . $payments . ' p ON p.reference = o.entity_id'
            . ' WHERE o.status = ? AND op.method = ? AND p.status = ?'
            . ' ORDER BY o.entity_id',
            ['pending_payment', Runtime::METHOD, 'pending'],
        );
        return array_map(static fn (array $row): int => (int) $row['entity_id'], $rows);
    }
}
