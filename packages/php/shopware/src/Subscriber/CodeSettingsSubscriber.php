<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Subscriber;

use OpenReceive\Shopware\OpenReceive\CodeGuard;
use OpenReceive\Shopware\OpenReceive\Runtime;
use OpenReceive\Shopware\OpenReceive\Settings;
use OpenReceive\Shopware\Payment\PaymentMethods;
use Shopware\Core\Framework\Context;
use Shopware\Core\System\SystemConfig\Event\BeforeSystemConfigChangedEvent;
use Shopware\Core\System\SystemConfig\Event\SystemConfigChangedEvent;
use Symfony\Component\EventDispatcher\EventSubscriberInterface;

/**
 * Shopware's system configuration stores what it is given. Before a code
 * setting is written, CodeGuard checks it (a new NWC code must reach its
 * wallet and prove receive-only) and seals it; a refusal throws, and the
 * admin shows why with nothing saved. Once a wallet code is saved, the
 * payment method turns on.
 */
final class CodeSettingsSubscriber implements EventSubscriberInterface
{
    public function __construct(
        private readonly CodeGuard $guard,
        private readonly Runtime $runtime,
        private readonly PaymentMethods $paymentMethods,
    ) {
    }

    public static function getSubscribedEvents(): array
    {
        return [
            BeforeSystemConfigChangedEvent::class => 'beforeChange',
            SystemConfigChangedEvent::class => 'afterChange',
        ];
    }

    public function beforeChange(BeforeSystemConfigChangedEvent $event): void
    {
        if (CodeGuard::guards($event->getKey())) {
            $event->setValue($this->guard->store($event->getKey(), $event->getValue(), $event->getSalesChannelId()));
        }
    }

    public function afterChange(SystemConfigChangedEvent $event): void
    {
        if (!CodeGuard::guards($event->getKey())) {
            return;
        }
        $this->runtime->reset();
        if ($event->getKey() === Settings::NWC_KEY && $event->getSalesChannelId() === null) {
            // A removed wallet code hides the method; a saved one offers it.
            $this->paymentMethods->setActive(is_string($event->getValue()) && $event->getValue() !== '', Context::createCLIContext());
        }
    }
}
