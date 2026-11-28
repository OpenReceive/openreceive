<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\PaymentRequest;

use Sylius\Bundle\PaymentBundle\Command\PaymentRequestHashAwareInterface;
use Sylius\Bundle\PaymentBundle\Command\PaymentRequestHashAwareTrait;

/** Sylius asks the gateway to take the payment: the customer is about to see the pay page. */
final class CapturePaymentRequest implements PaymentRequestHashAwareInterface
{
    use PaymentRequestHashAwareTrait;

    public function __construct(protected ?string $hash)
    {
    }
}
