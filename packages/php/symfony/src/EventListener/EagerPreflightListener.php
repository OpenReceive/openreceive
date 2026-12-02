<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\EventListener;

use OpenReceive\Server\EagerPreflight;
use OpenReceive\Symfony\EngineFactory;
use Symfony\Component\HttpKernel\Event\RequestEvent;

/**
 * In prod, the first main request of each PHP process builds the Service, and
 * with it the receive-only wallet preflight: a missing or spend-capable
 * NWC_URI, or a wallet that cannot receive, shows on the first page load after
 * a deploy, not at the first checkout. The wallet's info event is cached
 * (wallet_info_cache_seconds), so this is a cache read on a warm process.
 * Console commands never run it.
 *
 * A wallet or relay that does not answer is logged, not thrown: under PHP-FPM
 * every request is a fresh process, and a relay blip must not turn every page
 * of the site into a 500. The OpenReceive routes answer 503 until the wallet
 * answers again (EagerPreflight).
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
        EagerPreflight::run(fn (): mixed => $this->factory->service(), $this->factory->logger(), $this->factory->sharedCache());
    }
}
