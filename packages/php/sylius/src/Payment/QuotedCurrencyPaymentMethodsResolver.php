<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Payment;

use OpenReceive\Rates\Rates;
use OpenReceive\SyliusPlugin\OpenReceive\Completion;
use Sylius\Component\Payment\Model\PaymentInterface;
use Sylius\Component\Payment\Resolver\PaymentMethodsResolverInterface;

/**
 * Sylius's payment methods for a payment, less OpenReceive's while the
 * payment is in a currency the price feeds never quote: checkout could not
 * price it. Decorates the resolver the shop and the API ask. No network
 * call, no engine.
 */
final class QuotedCurrencyPaymentMethodsResolver implements PaymentMethodsResolverInterface
{
    public function __construct(private readonly PaymentMethodsResolverInterface $inner)
    {
    }

    public function getSupportedMethods(PaymentInterface $subject): array
    {
        $methods = $this->inner->getSupportedMethods($subject);
        if (self::quoted((string) $subject->getCurrencyCode())) {
            return $methods;
        }
        return array_values(array_filter($methods, static fn ($method): bool => !Completion::isOpenReceive($method)));
    }

    public function supports(PaymentInterface $subject): bool
    {
        return $this->inner->supports($subject);
    }

    /** Whether the price feeds quote BTC in this currency. A fixed list. */
    public static function quoted(string $code): bool
    {
        return in_array(strtolower(trim($code)), explode(',', Rates::PRICE_FEED_VS_CURRENCIES), true);
    }
}
