<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Cache;

use OpenReceive\Support\SharedCache;
use Psr\Cache\CacheItemPoolInterface;

/**
 * The engine's SharedCache over a PSR-6 pool (the app's `cache.app` unless
 * configured otherwise). PHP builds the engine again on every request; this
 * keeps the swap provider's catalog and rates and the BTC price between
 * requests. PSR-6 reserves characters the engine's keys use, so each key is
 * hashed. The engine treats a store failure as a miss.
 */
final class PoolSharedCache implements SharedCache
{
    public function __construct(private readonly CacheItemPoolInterface $pool)
    {
    }

    public static function key(string $key): string
    {
        return 'openreceive.' . sha1($key);
    }

    public function get(string $key): ?string
    {
        $item = $this->pool->getItem(self::key($key));
        $value = $item->isHit() ? $item->get() : null;
        return is_string($value) ? $value : null;
    }

    public function set(string $key, string $value, int $ttlSeconds): void
    {
        $item = $this->pool->getItem(self::key($key));
        $item->set($value);
        $item->expiresAfter($ttlSeconds);
        $this->pool->save($item);
    }
}
