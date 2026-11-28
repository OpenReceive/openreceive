<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\PaymentRequest;

use Sylius\Abstraction\StateMachine\StateMachineInterface;
use Sylius\Bundle\PaymentBundle\Provider\PaymentRequestProviderInterface;
use Sylius\Component\Payment\PaymentRequestTransitions;

/**
 * A capture starts the payment: the payment request moves to `processing`
 * and the customer gets the pay page (PayPageResponseProvider). No invoice
 * is made here: the checkout on the pay page makes it, through the
 * OpenReceive routes, when the customer opens it. The payment itself stays
 * `new` until the invoice settles.
 */
final class CapturePaymentRequestHandler
{
    public function __construct(
        private readonly PaymentRequestProviderInterface $paymentRequests,
        private readonly StateMachineInterface $stateMachine,
    ) {
    }

    public function __invoke(CapturePaymentRequest $command): void
    {
        $request = $this->paymentRequests->provide($command);
        if ($this->stateMachine->can($request, PaymentRequestTransitions::GRAPH, PaymentRequestTransitions::TRANSITION_PROCESS)) {
            $this->stateMachine->apply($request, PaymentRequestTransitions::GRAPH, PaymentRequestTransitions::TRANSITION_PROCESS);
        }
    }
}
