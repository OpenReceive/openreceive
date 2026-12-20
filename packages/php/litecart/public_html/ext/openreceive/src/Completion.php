<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

use OpenReceive\Storage\DatabaseConnection;

/**
 * Moves an order whose payment settled to the shop's paid status. That runs
 * after the settlement transaction committed, through LiteCart's own order
 * entity: its history, its stock and the status email. Should it fail there,
 * the settled payment row and the order still in the awaiting status are the
 * record of what is left, and every reconcile pass and checkout request
 * finishes it (repair).
 *
 * An order someone moved out of the awaiting status, cancelled for example,
 * is the merchant's decision: it is never moved again, and the payment is
 * noted on it once.
 */
final class Completion
{
    /** At most this many orders per repair pass. */
    public const REPAIR_BATCH = 50;

    /**
     * The order's transaction number is the start of the payment hash: the
     * whole hash is too wide for LiteCart's printed order, where it covers
     * the customer's phone number. A note only the shop sees has all of it.
     */
    public const TRANSACTION_LENGTH = 24;

    public static function complete(int $orderId): void
    {
        $connection = Runtime::connection();
        // One process completes an order at a time; another skips it.
        $lock = substr('or-lc-' . hash('sha256', DB_DATABASE . ':' . DB_TABLE_PREFIX . ':' . $orderId), 0, 64);
        if ((int) ($connection->query('SELECT GET_LOCK(?, 0) AS acquired', [$lock])[0]['acquired'] ?? 0) !== 1) {
            return;
        }
        try {
            $row = Host::order((string) $orderId);
            $settled = $connection->query('SELECT payment_hash FROM ' . Runtime::table() . ' WHERE reference = ? AND status = ? ORDER BY id LIMIT 1', [(string) $orderId, 'settled']);
            if ($row === null || $settled === [] || $row['transaction'] !== '') {
                return;
            }
            $hash = (string) $settled[0]['payment_hash'];
            $note = "OpenReceive: paid. Payment hash: {$hash}";
            $order = new \ent_order($orderId);
            $order->data['payment_transaction_id'] = substr($hash, 0, self::TRANSACTION_LENGTH);
            $order->data['date_paid'] = date('Y-m-d H:i:s');
            if ($row['status'] === Runtime::awaitingStatus()) {
                $order->data['order_status_id'] = Runtime::paidStatus();
            } else {
                $late = 'Someone had already moved this order out of "' . Runtime::AWAITING_NAME . '", so OpenReceive left its status as it is.';
                $note .= "\n{$late}";
                (new Logger())->warning("Order {$orderId} was paid, payment {$hash}. {$late}");
            }
            // The link that told the customer where to pay (pm_openreceive's after_process) has done its work.
            foreach ($order->data['comments'] as &$comment) {
                if ($comment['author'] === 'system' && str_contains((string) $comment['text'], $row['key'])) {
                    $comment['text'] = (string) \language::translate(Runtime::MODULE . ':text_payment_received', 'Payment received', $order->data['language_code']);
                }
            }
            unset($comment);
            $order->data['comments'][] = ['author' => 'system', 'hidden' => true, 'text' => $note];
            $order->save();
        } finally {
            $connection->query('SELECT RELEASE_LOCK(?) AS released', [$lock]);
        }
    }

    /** Completes the orders whose payment settled but that do not carry it yet. */
    public static function repair(): void
    {
        foreach (self::pending(Runtime::connection(), DB_TABLE_PREFIX, Runtime::table()) as $reference) {
            try {
                self::complete((int) $reference);
            } catch (\Throwable $error) {
                // The settled row and the order stay the record; the next pass tries again.
                (new Logger())->error('Could not complete order ' . $reference . ': ' . Runtime::errorMessage($error));
            }
        }
    }

    /**
     * The order ids with a settled payment while the order names no
     * transaction. The id and the reference compare as numbers, so the two
     * tables' collations never meet.
     *
     * @return list<string>
     */
    public static function pending(DatabaseConnection $db, string $prefix, string $table): array
    {
        $rows = $db->query(
            'SELECT DISTINCT p.reference FROM ' . $table . ' p INNER JOIN ' . $prefix . 'orders o ON o.id = p.reference'
            . " WHERE p.status = ? AND o.payment_option_id = ? AND o.payment_transaction_id = '' ORDER BY p.reference LIMIT " . self::REPAIR_BATCH,
            ['settled', Runtime::OPTION],
        );
        return array_map(static fn (array $row): string => (string) $row['reference'], $rows);
    }
}
