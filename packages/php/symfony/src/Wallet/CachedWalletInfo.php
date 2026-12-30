<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Wallet;

use Psr\Cache\CacheItemPoolInterface;
use OpenReceive\Nwc\NostrPhpNwcReceiveClient;
use OpenReceive\Nwc\ReceiveNwcClient;
use Psr\Log\LoggerInterface;

/**
 * The wallet client with its info event remembered in the app's PSR-6 cache.
 *
 * PHP builds the whole engine again on every request, and the Service runs
 * the receive-only preflight (`get_info`) at construction — so without this
 * every OpenReceive request under FPM or Apache would pay a relay round trip
 * before doing its own work. The capability summary changes only when the
 * merchant re-issues the connection, so it is cached for a short TTL; the
 * inner client is primed from it and chooses its encryption mode exactly as a
 * live preflight would. A cache failure degrades to the live preflight.
 */
final class CachedWalletInfo implements ReceiveNwcClient
{
    public function __construct(
        private readonly ReceiveNwcClient $inner,
        private readonly CacheItemPoolInterface $cache,
        private readonly string $cacheKey,
        private readonly int $ttlSeconds,
        private readonly ?LoggerInterface $logger = null,
    ) {
    }

    /**
     * The key for one NWC code: a hash of the whole code, as the engine's own
     * cache keys it. A wallet service may issue several codes for one wallet
     * key and relay, each with its own permissions, so the wallet key alone
     * would hand a new code the answer its predecessor got.
     */
    public static function keyFor(string $connection): string
    {
        return 'openreceive.wallet_info.' . hash('sha256', trim($connection));
    }

    public function preflight(): array
    {
        if ($this->ttlSeconds > 0) {
            $cached = $this->read();
            if ($cached !== null) {
                if ($this->inner instanceof NostrPhpNwcReceiveClient) {
                    $this->inner->primeInfo($cached);
                }
                return $cached;
            }
        }
        $info = $this->inner->preflight();
        if ($this->ttlSeconds > 0) {
            try {
                $item = $this->cache->getItem($this->cacheKey);
                $item->set($info);
                $item->expiresAfter($this->ttlSeconds);
                $this->cache->save($item);
            } catch (\Throwable $e) {
                $this->logger?->debug('[openreceive] wallet info cache write failed; every request will preflight: ' . $e::class);
            }
        }
        return $info;
    }

    public function makeInvoice(array $request): array
    {
        return $this->inner->makeInvoice($request);
    }

    public function listTransactions(array $request): array
    {
        return $this->inner->listTransactions($request);
    }

    public function subscribeNotifications(callable $handler, ?callable $onIdle = null): void
    {
        $this->inner->subscribeNotifications($handler, $onIdle);
    }

    /** The notifications worker's SIGTERM reaches the listener only through this. */
    public function stopNotifications(): void
    {
        if (is_callable([$this->inner, 'stopNotifications'])) {
            $this->inner->stopNotifications();
        }
    }

    /** @return array<string, mixed>|null */
    private function read(): ?array
    {
        try {
            $item = $this->cache->getItem($this->cacheKey);
            $cached = $item->isHit() ? $item->get() : null;
        } catch (\Throwable $e) {
            $this->logger?->debug('[openreceive] wallet info cache read failed; running the live preflight: ' . $e::class);
            return null;
        }
        return is_array($cached) ? $cached : null;
    }
}
