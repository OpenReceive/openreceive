<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Payment;

use Shopware\Core\Defaults;
use Shopware\Core\Framework\Context;
use Shopware\Core\Framework\DataAbstractionLayer\EntityRepository;
use Shopware\Core\Framework\DataAbstractionLayer\Search\Criteria;
use Shopware\Core\Framework\DataAbstractionLayer\Search\Filter\EqualsAnyFilter;
use Shopware\Core\Framework\DataAbstractionLayer\Search\Filter\EqualsFilter;

/**
 * The plugin's one payment method, through Shopware's repositories: made on
 * install (inactive), turned on once a wallet code is saved, off when the
 * plugin is deactivated or uninstalled. Shopware never deletes a payment
 * method that orders point at, so neither does the plugin.
 */
final class PaymentMethods
{
    public const TECHNICAL_NAME = 'payment_openreceive_lightning';

    public const NAME = 'Bitcoin Lightning';

    /**
     * @param EntityRepository<\Shopware\Core\Checkout\Payment\PaymentMethodCollection> $paymentMethods
     * @param EntityRepository<\Shopware\Core\System\SalesChannel\SalesChannelCollection>|null $salesChannels
     */
    public function __construct(
        private readonly EntityRepository $paymentMethods,
        private readonly ?EntityRepository $salesChannels = null,
    ) {
    }

    public function id(Context $context): ?string
    {
        $criteria = (new Criteria())->addFilter(new EqualsFilter('handlerIdentifier', LightningPaymentHandler::class));

        return $this->paymentMethods->searchIds($criteria, $context)->firstId();
    }

    /**
     * Makes the payment method if there is none, and links it to the plugin.
     */
    public function ensure(string $pluginId, Context $context): string
    {
        $id = $this->id($context);
        $data = [
            'handlerIdentifier' => LightningPaymentHandler::class,
            'technicalName' => self::TECHNICAL_NAME,
            'pluginId' => $pluginId,
            // The customer may come back from the account's order page to pay.
            'afterOrderEnabled' => true,
        ];
        if ($id !== null) {
            $this->paymentMethods->update([['id' => $id] + $data], $context);

            return $id;
        }
        $data += [
            'active' => false,
            'name' => self::NAME,
            // In the shop's default language; the admin translates it.
            'description' => 'Pay from a Bitcoin Lightning wallet.',
        ];
        $this->paymentMethods->create([$data], $context);

        return (string) $this->id($context);
    }

    public function setActive(bool $active, Context $context): void
    {
        $id = $this->id($context);
        if ($id !== null) {
            $this->paymentMethods->update([['id' => $id, 'active' => $active]], $context);
        }
    }

    public function isActive(Context $context): bool
    {
        $id = $this->id($context);
        if ($id === null) {
            return false;
        }
        $method = $this->paymentMethods->search(new Criteria([$id]), $context)->getEntities()->first();

        return $method !== null && $method->getActive();
    }

    /**
     * Offers the method in every storefront and headless sales channel that does not offer it yet.
     *
     * @return list<string> the sales channels it was added to
     */
    public function assignToSalesChannels(Context $context): array
    {
        $id = $this->id($context);
        if ($id === null || $this->salesChannels === null) {
            return [];
        }
        $criteria = (new Criteria())
            ->addFilter(new EqualsAnyFilter('typeId', [Defaults::SALES_CHANNEL_TYPE_STOREFRONT, Defaults::SALES_CHANNEL_TYPE_API]))
            ->addAssociation('paymentMethods');
        $channels = $this->salesChannels->search($criteria, $context)->getEntities();
        $added = [];
        $updates = [];
        foreach ($channels as $channel) {
            if ($channel->getPaymentMethods()?->get($id) !== null) {
                continue;
            }
            $updates[] = ['id' => $channel->getId(), 'paymentMethods' => [['id' => $id]]];
            $added[] = (string) ($channel->getTranslation('name') ?? $channel->getName() ?? $channel->getId());
        }
        if ($updates !== []) {
            $this->salesChannels->update($updates, $context);
        }

        return $added;
    }

    /**
     * @return list<string> the sales channels that offer the method
     */
    public function salesChannelNames(Context $context): array
    {
        $id = $this->id($context);
        if ($id === null || $this->salesChannels === null) {
            return [];
        }
        $criteria = (new Criteria())->addFilter(new EqualsFilter('paymentMethods.id', $id));
        $channels = $this->salesChannels->search($criteria, $context)->getEntities();
        $names = [];
        foreach ($channels as $channel) {
            $names[] = (string) ($channel->getTranslation('name') ?? $channel->getName() ?? $channel->getId());
        }

        return $names;
    }
}
