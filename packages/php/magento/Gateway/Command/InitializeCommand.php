<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Gateway\Command;

use Magento\Payment\Gateway\CommandInterface;
use Magento\Payment\Gateway\Helper\SubjectReader;
use Magento\Sales\Model\Order;

/**
 * Placing the order: it waits, unpaid, in pending_payment, and Magento holds
 * back the new-order email, which goes out once the payment settles. The
 * customer pays on the order's pay page next.
 */
class InitializeCommand implements CommandInterface
{
    /**
     * Sets the new order's state.
     *
     * @param array<string, mixed> $commandSubject
     * @return void
     */
    public function execute(array $commandSubject)
    {
        $stateObject = SubjectReader::readStateObject($commandSubject);
        $stateObject->setData('state', Order::STATE_PENDING_PAYMENT);
        $stateObject->setData('status', Order::STATE_PENDING_PAYMENT);
        $stateObject->setData('is_notified', false);

        $payment = SubjectReader::readPayment($commandSubject)->getPayment();
        $order = $payment->getOrder();
        if ($order instanceof Order) {
            $order->setCanSendNewEmailFlag(false);
        }
    }
}
