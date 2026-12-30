<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

use Shopware\Core\Checkout\Order\Aggregate\OrderTransaction\OrderTransactionDefinition;
use Shopware\Core\Checkout\Order\Aggregate\OrderTransaction\OrderTransactionStateHandler;
use Shopware\Core\Framework\Context;
use Shopware\Core\Framework\DataAbstractionLayer\EntityRepository;
use Shopware\Core\System\StateMachine\StateMachineRegistry;
use Shopware\Core\System\StateMachine\Transition;

/**
 * Shopware's own way to mark a transaction paid: its order_transaction
 * repository records the payment hash in the transaction's custom fields,
 * and OrderTransactionStateHandler::paid() applies the `paid` transition of
 * the order_transaction state machine. Both write through the DAL on
 * Shopware's DBAL connection, the one the settlement transaction is open
 * on, so they join it. The transition dispatches Shopware's state events,
 * and the flows on "payment state paid" (the confirmation mail) run then.
 *
 * A payment made for another price than the transaction has now is recorded
 * the same way and moves it to "paid (partially)" instead, through the
 * state machine's `paid_partially` transition by its name: the handler's
 * method for it was renamed between Shopware 6.6 and 6.7.
 */
final class ShopwareTransactionStates implements TransactionStates
{
    public const CUSTOM_FIELD = Orders::PAYMENT_HASH_FIELD;

    /**
     * @param EntityRepository<\Shopware\Core\Checkout\Order\Aggregate\OrderTransaction\OrderTransactionCollection> $transactions
     */
    public function __construct(
        private readonly OrderTransactionStateHandler $states,
        private readonly EntityRepository $transactions,
        private readonly StateMachineRegistry $stateMachine,
    ) {
    }

    public function markPaid(string $transactionId, string $paymentHash): void
    {
        $context = Context::createCLIContext();
        $this->transactions->update([[
            'id' => $transactionId,
            'customFields' => [self::CUSTOM_FIELD => $paymentHash],
        ]], $context);
        $this->states->paid($transactionId, $context);
    }

    public function markOtherTotal(string $transactionId, string $paymentHash, string $paidPrice, bool $partially): void
    {
        $context = Context::createCLIContext();
        $this->transactions->update([[
            'id' => $transactionId,
            'customFields' => [self::CUSTOM_FIELD => $paymentHash, Orders::PAID_PRICE_FIELD => $paidPrice],
        ]], $context);
        if ($partially) {
            $this->stateMachine->transition(
                new Transition(OrderTransactionDefinition::ENTITY_NAME, $transactionId, Orders::PAID_PARTIALLY, 'stateId'),
                $context,
            );
        }
    }
}
