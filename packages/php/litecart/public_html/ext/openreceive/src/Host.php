<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

use OpenReceive\Host as OpenReceiveHost;
use OpenReceive\Hosts\AfterPaid;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;

/**
 * The bridge between the engine and LiteCart's orders. The reference is the
 * order's id; LiteCart owns the order, its customer and its total.
 *
 * LiteCart's order tables are MyISAM, so nothing written to them can be part
 * of the settlement transaction. The engine's own row is therefore the whole
 * record of a payment, and the order is moved on after it has committed
 * (Completion), as often as it takes.
 */
final class Host implements OpenReceiveHost, AfterPaid
{
    /**
     * An order placed with this module, by its id.
     *
     * @return array{id: int, status: int, key: string, currency: string, total: string, rate: string, transaction: string}|null
     */
    public static function order(string $reference): ?array
    {
        if (!preg_match('/\A[1-9][0-9]{0,9}\z/', $reference)) {
            return null;
        }
        // LiteCart's FLOAT columns, as the decimal text it shows itself.
        $row = Runtime::connection()->query(
            'SELECT id, order_status_id, public_key, currency_code, payment_transaction_id,'
            . ' CAST(payment_due AS DECIMAL(20,4)) AS total, CAST(currency_value AS DECIMAL(20,6)) AS rate'
            . ' FROM `' . DB_TABLE_PREFIX . 'orders` WHERE id = ? AND payment_option_id = ?',
            [(int) $reference, Runtime::OPTION],
        )[0] ?? null;
        return $row === null ? null : [
            'id' => (int) $row['id'],
            'status' => (int) $row['order_status_id'],
            'key' => (string) $row['public_key'],
            'currency' => strtoupper((string) $row['currency_code']),
            'total' => (string) $row['total'],
            'rate' => (string) $row['rate'],
            'transaction' => (string) $row['payment_transaction_id'],
        ];
    }

    /**
     * Whoever holds the order's secret public key, which is how LiteCart
     * itself opens an order's page: the checkout's requests carry the key the
     * page was opened with. The command line is the shop owner.
     */
    public function authorize(AuthorizeContext $context): bool
    {
        $order = self::order($context->reference());
        return $order !== null && (PHP_SAPI === 'cli' || ($order['key'] !== '' && hash_equals($order['key'], Runtime::$orderKey)));
    }

    /** What an order still waiting for its payment owes, with tax and shipping, in its own currency. */
    public function amountFor(string $reference): ?array
    {
        $order = self::order($reference);
        if ($order === null || $order['status'] !== Runtime::awaitingStatus()) {
            return null;
        }
        $due = Amounts::due($order['total'], $order['rate'], Runtime::decimals($order['currency']));
        return Amounts::isPositive($due)
            ? ['currency' => $order['currency'], 'value' => $due, 'description' => 'Order #' . $order['id']]
            : null;
    }

    /** Refuses a payment whose order is gone, so its row asks for attention; the order itself is moved on in afterPaid. */
    public function onPaid(PaymentSettlement $settlement): void
    {
        if (self::order($settlement->reference) === null) {
            throw new \RuntimeException("Order {$settlement->reference} is missing; its payment {$settlement->paymentHash} is settled in the wallet.");
        }
    }

    public function afterPaid(PaymentSettlement $settlement): void
    {
        Completion::complete((int) $settlement->reference);
    }
}
