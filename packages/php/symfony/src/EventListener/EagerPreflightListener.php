<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\EventListener;

use OpenReceive\Symfony\EngineFactory;
use Symfony\Component\HttpKernel\Event\RequestEvent;

/**
 * In prod, the first main request of each PHP process builds the Service, and
 * with it the receive-only wallet preflight: a missing, dead or spend-capable
 * NWC_URI shows on the first page load after a deploy, not at the first
 * checkout. The wallet's info event is cached (wallet_info_cache_seconds), so
 * this is a cache read on a warm process. Console commands never run it.
 */
final class EagerPreflightListener
{
    private bool $done = false;

    public function __construct(private readonly EngineFactory $factory, private readonly string $environment)
    {
    }

    public function __invoke(RequestEvent $event): void
    {
        if ($this->done || $this->environment !== 'prod' || !$event->isMainRequest()) {
            return;
        }
        $this->done = true;
        $this->factory->service();
    }
}
