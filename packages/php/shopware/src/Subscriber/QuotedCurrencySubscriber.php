<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Subscriber;

use OpenReceive\Shopware\OpenReceive\Runtime;
use OpenReceive\Shopware\Payment\LightningPaymentHandler;
use Shopware\Core\Framework\DataAbstractionLayer\Search\Filter\EqualsFilter;
use Shopware\Core\Framework\DataAbstractionLayer\Search\Filter\NotFilter;
use Shopware\Core\System\SalesChannel\Event\SalesChannelProcessCriteriaEvent;
use Symfony\Component\EventDispatcher\EventSubscriberInterface;

/**
 * Leaves OpenReceive out of the payment methods a sales channel lists while
 * the shopper's currency is one the price feeds never quote: checkout could
 * not price the order. Every storefront and Store API payment-method search
 * goes through this criteria event. No network call, no engine.
 */
final class QuotedCurrencySubscriber implements EventSubscriberInterface
{
    public static function getSubscribedEvents(): array
    {
        return ['sales_channel.payment_method.process.criteria' => 'hideInUnquotedCurrency'];
    }

    public function hideInUnquotedCurrency(SalesChannelProcessCriteriaEvent $event): void
    {
        if (Runtime::quoted($event->getSalesChannelContext()->getCurrency()->getIsoCode())) {
            return;
        }
        $event->getCriteria()->addFilter(new NotFilter(NotFilter::CONNECTION_AND, [
            new EqualsFilter('handlerIdentifier', LightningPaymentHandler::class),
        ]));
    }
}
