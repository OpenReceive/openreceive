<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\PaymentRequest;

use Sylius\Bundle\PaymentBundle\Command\PaymentRequestHashAwareInterface;
use Sylius\Bundle\PaymentBundle\Command\PaymentRequestHashAwareTrait;

/** Sylius asks where the payment stands: the customer came back from the pay page. */
final class StatusPaymentRequest implements PaymentRequestHashAwareInterface
{
    use PaymentRequestHashAwareTrait;

    public function __construct(protected ?string $hash)
    {
    }
}
