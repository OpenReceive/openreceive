<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

/**
 * How a settled payment reaches Shopware's order transaction. The plugin's
 * implementation (ShopwareTransactionStates) goes through Shopware's own
 * OrderTransactionStateHandler, so the transition, its history row, the
 * state-enter events and the flows they start ("payment state paid" mails)
 * are Shopware's. Tests replace it.
 */
interface TransactionStates
{
    /**
     * Moves the order transaction to paid and records the payment hash on it. A throw rolls the settlement back.
     */
    public function markPaid(string $transactionId, string $paymentHash): void;

    /**
     * Records on the order transaction a payment whose invoice was made for
     * another price than the transaction has now: the payment hash and that
     * price ("7.00 USD"). With $partially, also moves the transaction to
     * Shopware's "paid (partially)". A throw rolls the settlement back.
     */
    public function markOtherTotal(string $transactionId, string $paymentHash, string $paidPrice, bool $partially): void;
}
