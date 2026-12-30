<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

use OpenReceive\ConfigurationError;
use OpenReceive\PaymentSettlement;
use OpenReceive\Shopware\Storage\DbalConnection;
use Psr\Log\LoggerInterface;
use Psr\Log\NullLogger;

/**
 * How a settled Lightning payment reaches the Shopware order.
 *
 * When the order's invoice settles, the engine's settlement transaction (on
 * Shopware's DBAL connection) calls onPaid, and this moves the order's
 * current transaction to `paid` through Shopware's state machine. The DAL
 * writes that does join the open transaction, so the payment row and the
 * order transaction commit together, or roll back together for the next
 * pass.
 *
 * A payment that settled while the transaction could not move (the state
 * machine had no `paid` transition out of its state, or the move failed
 * after the row committed) leaves a settled row beside an unpaid
 * transaction. repair() finds those and completes them: every
 * `openreceive:reconcile` pass and every run of the scheduled task, the
 * payment handler's finalize step and the pay page do.
 *
 * An order someone cancelled, or whose payment moved to another method, is
 * the merchant's or the customer's decision: it is never moved. The payment
 * is in the wallet and in openreceive_payments, the log says so, and
 * `openreceive:doctor` lists the order.
 *
 * An invoice stays payable in the wallet after the order behind it changed.
 * So under the same lock as the write, what the paid invoice was made for is
 * compared, amount and currency, with what the order's transaction comes to
 * then. When they differ the transaction is not marked paid: it moves to
 * Shopware's "paid (partially)" with the payment hash and the paid price in
 * its custom fields, once, and the log and `openreceive:doctor` name it for
 * the merchant to settle the difference or refund.
 */
final class Settlement
{
    public function __construct(
        private readonly Orders $orders,
        private readonly TransactionStates $states,
        private readonly LoggerInterface $logger = new NullLogger(),
    ) {
    }

    /**
     * The engine's onPaid: runs inside the settlement transaction. A throw
     * rolls back the payment row with the order transaction, and the next
     * pass retries.
     */
    public function onPaid(PaymentSettlement $settlement): void
    {
        $connection = $settlement->connection;
        if (!$connection instanceof DbalConnection || $connection->dbal() !== $this->orders->connection()) {
            throw new ConfigurationError('The settlement transaction must run on Shopware\'s own DBAL connection, so the order transaction and the payment row commit together.');
        }
        $this->completeLocked($settlement->reference, $settlement->paymentHash);
    }

    /**
     * Completes one order whose payment is settled in openreceive_payments,
     * in its own transaction. Whether the order's transaction is paid afterwards.
     */
    public function completeIfSettled(string $orderId): bool
    {
        $order = $this->orders->find($orderId);
        if ($order !== null && Orders::paid($order)) {
            return true;
        }
        $hash = $this->orders->settledHash($orderId);
        if ($hash === null) {
            return false;
        }
        try {
            return (bool) $this->orders->connection()->transactional(fn (): bool => $this->completeLocked($orderId, $hash));
        } catch (\Throwable $error) {
            $this->logger->error("OpenReceive could not mark order {$orderId} paid by payment {$hash}: " . $error->getMessage());

            return false;
        }
    }

    /**
     * Completes the orders whose payment settled while their transaction still waits.
     *
     * @return int how many it completed
     */
    public function repair(): int
    {
        $completed = 0;
        foreach ($this->orders->awaitingRepair() as $orderId) {
            if ($this->completeIfSettled($orderId)) {
                ++$completed;
            }
        }

        return $completed;
    }

    /**
     * Inside a transaction: lock the order's transactions, move the current one to paid. Whether it is paid.
     */
    private function completeLocked(string $orderId, string $paymentHash): bool
    {
        $this->orders->lock($orderId);
        $order = $this->orders->find($orderId);
        if ($order === null) {
            $this->logger->warning(
                "OpenReceive: payment {$paymentHash} settled for order id {$orderId}, which no longer waits for a Bitcoin Lightning payment"
                . ' (its payment method changed, or the order is gone). OpenReceive left it as it is; the payment is in the wallet.'
            );

            return false;
        }
        if (Orders::paid($order)) {
            return true;
        }
        if ($order['transaction']['other_total'] === $paymentHash) {
            // Noted on the transaction when it settled; the merchant has it from here.
            return false;
        }
        if (!Orders::settleable($order) || !$this->orders->paidTransitionFrom($order['transaction']['state_id'])) {
            $this->logger->warning(sprintf(
                'OpenReceive: order %s was paid by Lightning payment %s while the order was %s and its payment %s.'
                . ' OpenReceive left it as it is: refund the customer, or fulfil the order another way. The payment is in the wallet.',
                $order['number'],
                $paymentHash,
                $order['state'],
                $order['transaction']['state'],
            ));

            return false;
        }
        $paid = $this->orders->paidPrice($paymentHash);
        $price = Orders::price($order);
        if (!PaidPrice::is($paid, $price)) {
            $partially = $this->orders->paidPartiallyTransitionFrom($order['transaction']['state_id']);
            $this->states->markOtherTotal($order['transaction']['id'], $paymentHash, PaidPrice::label($paid), $partially);
            $this->logger->warning(sprintf(
                'OpenReceive: order %s was paid by Lightning payment %s, but its invoice was made for %s and the order\'s payment now comes to %s.'
                . ' OpenReceive %s instead of paid: settle the difference with the customer and mark it paid, or refund the payment. The payment is in the wallet.',
                $order['number'],
                $paymentHash,
                PaidPrice::label($paid),
                $price === null ? 'an unknown amount' : $price['value'] . ' ' . $price['currency'],
                $partially ? 'marked it partially paid' : 'left it as it is',
            ));

            return false;
        }
        $this->states->markPaid($order['transaction']['id'], $paymentHash);

        return true;
    }
}
