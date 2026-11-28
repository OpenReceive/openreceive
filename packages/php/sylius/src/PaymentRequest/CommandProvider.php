<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\PaymentRequest;

use Sylius\Bundle\PaymentBundle\CommandProvider\PaymentRequestCommandProviderInterface;
use Sylius\Component\Payment\Model\PaymentRequestInterface;

/**
 * The command for one payment request action, registered once per action
 * (capture, status) under the gateway's ActionsCommandProvider.
 */
final class CommandProvider implements PaymentRequestCommandProviderInterface
{
    /** @param class-string<CapturePaymentRequest|StatusPaymentRequest> $command */
    public function __construct(private readonly string $action, private readonly string $command)
    {
    }

    public function supports(PaymentRequestInterface $paymentRequest): bool
    {
        return $paymentRequest->getAction() === $this->action;
    }

    public function provide(PaymentRequestInterface $paymentRequest): object
    {
        return new ($this->command)($paymentRequest->getId());
    }
}
