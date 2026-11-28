<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Tests\Fixtures;

use Symfony\Component\Workflow\Event\GuardEvent;

/** A shop rule that holds a payment's `complete` back while $block is set: a guard Sylius's state machine honours. */
final class CompletionGuard
{
    public static bool $block = false;

    public function __invoke(GuardEvent $event): void
    {
        if (self::$block) {
            $event->setBlocked(true, 'held by a shop rule');
        }
    }
}
