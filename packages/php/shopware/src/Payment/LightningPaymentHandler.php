<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Payment;

use OpenReceive\Shopware\OpenReceive\Orders;
use OpenReceive\Shopware\OpenReceive\Runtime;
use OpenReceive\Shopware\OpenReceive\Settlement;
use Psr\Log\LoggerInterface;
use Psr\Log\NullLogger;
use Shopware\Core\Checkout\Payment\Cart\PaymentHandler\AbstractPaymentHandler;
use Shopware\Core\Checkout\Payment\Cart\PaymentHandler\PaymentHandlerType;
use Shopware\Core\Checkout\Payment\Cart\PaymentTransactionStruct;
use Shopware\Core\Checkout\Payment\PaymentException;
use Shopware\Core\Framework\Context;
use Shopware\Core\Framework\Struct\Struct;
use Symfony\Component\HttpFoundation\RedirectResponse;
use Symfony\Component\HttpFoundation\Request;

/**
 * The "Bitcoin Lightning" payment method, on Shopware's AbstractPaymentHandler
 * (Shopware 6.6.5 and later, the only handler API Shopware 6.7 has).
 *
 * pay() takes the customer to the order's pay page, which shows the
 * `<openreceive-checkout>` element and makes the invoice when the customer
 * opens it. The transaction stays `open` until the invoice settles, so
 * Shopware's own "complete payment" flow in the customer's account sends
 * them back to the same pay page. finalize() runs when the pay page sends
 * a paid customer on to Shopware's finish page; settlement itself never
 * waits for it.
 */
final class LightningPaymentHandler extends AbstractPaymentHandler
{
    public function __construct(
        private readonly Runtime $runtime,
        private readonly Orders $orders,
        private readonly Settlement $settlement,
        private readonly LoggerInterface $logger = new NullLogger(),
    ) {
    }

    /**
     * No refunds and no recurring payments: a Lightning payment is pushed by the payer.
     */
    public function supports(PaymentHandlerType $type, string $paymentMethodId, Context $context): bool
    {
        return false;
    }

    public function pay(Request $request, PaymentTransactionStruct $transaction, Context $context, ?Struct $validateStruct): RedirectResponse
    {
        $transactionId = $transaction->getOrderTransactionId();
        $orderId = $this->orders->orderIdOfTransaction($transactionId);
        $order = $orderId === null ? null : $this->orders->find($orderId);
        if ($order === null || $order['transaction']['id'] !== $transactionId) {
            throw PaymentException::asyncProcessInterrupted($transactionId, 'This order transaction is not the order\'s current Bitcoin Lightning payment.');
        }
        if (!$this->runtime->ready()) {
            throw PaymentException::asyncProcessInterrupted($transactionId, 'Bitcoin Lightning is not set up: the shop has no wallet code. Run bin/console openreceive:doctor.');
        }
        $storefront = $request->attributes->get('sw-storefront-url');

        return new RedirectResponse($this->runtime->payUrl(
            $order,
            is_string($storefront) && $storefront !== '' ? $storefront : null,
            $transaction->getReturnUrl(),
        ));
    }

    /**
     * The customer is back from the pay page. A payment that settled is
     * on the transaction already; this only finishes one whose transaction
     * could not move then. It never throws: a throw here would mark the
     * transaction failed.
     */
    public function finalize(Request $request, PaymentTransactionStruct $transaction, Context $context): void
    {
        try {
            $orderId = $this->orders->orderIdOfTransaction($transaction->getOrderTransactionId());
            if ($orderId !== null) {
                $this->settlement->completeIfSettled($orderId);
            }
        } catch (\Throwable $error) {
            $this->logger->warning('OpenReceive could not check the order on finalize: ' . $this->runtime->errorMessage($error));
        }
    }
}
