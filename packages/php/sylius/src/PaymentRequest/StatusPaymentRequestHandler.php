<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\PaymentRequest;

use OpenReceive\SyliusPlugin\OpenReceive\Completion;
use Sylius\Abstraction\StateMachine\StateMachineInterface;
use Sylius\Bundle\PaymentBundle\Provider\PaymentRequestProviderInterface;
use Sylius\Component\Core\Model\OrderInterface;
use Sylius\Component\Payment\PaymentRequestTransitions;

/**
 * Sylius asks for the status when the customer returns from the pay page.
 * A payment that settled but did not reach its order yet is completed
 * here; then the status request itself is answered. Sylius sends the
 * customer on by the payment's state: paid to the thank-you page, still
 * open to the order's page, where they can pay again.
 */
final class StatusPaymentRequestHandler
{
    public function __construct(
        private readonly PaymentRequestProviderInterface $paymentRequests,
        private readonly StateMachineInterface $stateMachine,
        private readonly Completion $completion,
    ) {
    }

    public function __invoke(StatusPaymentRequest $command): void
    {
        $request = $this->paymentRequests->provide($command);
        $order = $request->getPayment()->getOrder();
        if ($order instanceof OrderInterface) {
            $this->completion->completeIfSettled($order);
        }
        if ($this->stateMachine->can($request, PaymentRequestTransitions::GRAPH, PaymentRequestTransitions::TRANSITION_COMPLETE)) {
            $this->stateMachine->apply($request, PaymentRequestTransitions::GRAPH, PaymentRequestTransitions::TRANSITION_COMPLETE);
        }
    }
}
