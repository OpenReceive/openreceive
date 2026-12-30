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
 * noted on it once. So is an order that was edited after its invoice was
 * made: a payment for another total or currency never moves it to paid.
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

    /** The invoice was made for what the order owes: the order moves to the paid status. */
    public const PAID = 'paid';
    /** The order owes something else now: the payment is noted, the order stays in the awaiting status. */
    public const OTHER_TOTAL = 'other_total';
    /** Someone moved the order out of the awaiting status: the payment is noted, the status is theirs. */
    public const MOVED = 'moved';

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
            $settled = $connection->query('SELECT payment_hash, checkout_data FROM ' . Runtime::table() . ' WHERE reference = ? AND status = ? AND (status_reason IS NULL OR status_reason <> ?) LIMIT 1', [(string) $orderId, 'settled', 'duplicate_settlement']);
            if ($row === null || $settled === [] || $row['transaction'] !== '') {
                return;
            }
            $order = new \ent_order($orderId);
            $hash = (string) $settled[0]['payment_hash'];
            $due = Amounts::due($row['total'], $row['rate'], Runtime::decimals($row['currency']));
            $decision = self::decide($hash, $settled[0]['checkout_data'], $row['status'] === Runtime::awaitingStatus(), $row['currency'], $due);
            $notes = $decision['notes'];
            // The transaction number is also what marks the payment as noted: repair() skips the order from here on.
            $order->data['payment_transaction_id'] = substr($hash, 0, self::TRANSACTION_LENGTH);
            if ($decision['outcome'] === self::PAID) {
                $order->data['date_paid'] = date('Y-m-d H:i:s');
                $order->data['order_status_id'] = Runtime::paidStatus();
            } elseif ($decision['outcome'] === self::MOVED) {
                $order->data['date_paid'] = date('Y-m-d H:i:s');
            }
            if (count($notes) > 1) {
                (new Logger())->warning("Order {$orderId}: " . implode(' ', $notes));
            }
            // The link that told the customer where to pay (pm_openreceive's after_process) has done its work.
            foreach ($order->data['comments'] as &$comment) {
                if ($comment['author'] === 'system' && str_contains((string) $comment['text'], $row['key'])) {
                    $comment['text'] = (string) \language::translate(Runtime::MODULE . ':text_payment_received', 'Payment received', $order->data['language_code']);
                }
            }
            unset($comment);
            $order->data['comments'][] = ['author' => 'system', 'hidden' => true, 'text' => implode("\n", $notes)];
            $order->save();
        } finally {
            $connection->query('SELECT RELEASE_LOCK(?) AS released', [$lock]);
        }
    }

    /**
     * What a settled payment does to its order, and what staff read about it
     * on the order. LiteCart lets staff edit an order while a customer holds
     * an invoice for it, so the order is moved to the paid status only when
     * the invoice was made for what the order owes now, in the same currency.
     * Otherwise the payment is noted and the order stays where it is: the
     * difference is for the shop to settle.
     *
     * @param bool $awaiting whether the order is still in the awaiting status
     * @param string $currency the order's currency now
     * @param string $due what the order owes now, in that currency (Amounts::due)
     * @return array{outcome: self::PAID|self::OTHER_TOTAL|self::MOVED, notes: non-empty-list<string>}
     */
    public static function decide(string $hash, mixed $checkoutData, bool $awaiting, string $currency, string $due): array
    {
        $paid = PaidPrice::ofCheckout($checkoutData);
        if (!$awaiting) {
            return ['outcome' => self::MOVED, 'notes' => [
                'OpenReceive: paid ' . PaidPrice::label($paid) . ". Payment hash: {$hash}",
                'Someone had already moved this order out of "' . Runtime::AWAITING_NAME . '", so OpenReceive left its status as it is.',
            ]];
        }
        if (PaidPrice::is($paid, ['currency' => $currency, 'value' => $due])) {
            return ['outcome' => self::PAID, 'notes' => ["OpenReceive: paid {$paid}. Payment hash: {$hash}"]];
        }
        return ['outcome' => self::OTHER_TOTAL, 'notes' => [
            'OpenReceive: a payment of ' . PaidPrice::label($paid) . " arrived for this order. Payment hash: {$hash}",
            "The order was changed after the customer opened this payment: it now comes to {$due} {$currency}."
            . ' OpenReceive left it in "' . Runtime::AWAITING_NAME . '". The money is in your wallet: settle the difference with the customer or refund the payment, then set the order\'s status yourself.',
        ]];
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
