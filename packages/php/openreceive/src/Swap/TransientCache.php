<?php

declare(strict_types=1);

namespace OpenReceive\Swap;

use OpenReceive\Support\SharedCache;
use Psr\Log\LoggerInterface;

/**
 * A disposable provider catalog/rate cache (the JS limits-cache.ts). PHP
 * requests are single-threaded, so the in-flight coalescing the Node/Ruby
 * twins carry collapses to the state machine alone: fresh → serve; recently
 * failed → stale-or-raise; otherwise fetch, store, and on failure keep the
 * previous value for stale service. Process memory lasts one PHP request, so
 * a host can pass a SharedCache to carry the same states across requests.
 */
final class TransientCache
{
    public const MAX_STALE_SECONDS = 48 * 60 * 60;
    public const REFRESH_CLAIM_SECONDS = 60;
    public const SHARED_KEY_PREFIX = 'openreceive:';

    /** @var callable(): int */
    private $clock;
    /** @var array<string, array{value?: string, fetched_at?: int, failed_at?: int, error?: string, failure?: mixed}> */
    private array $states = [];

    /** @param callable(): int $clock */
    public function __construct(callable $clock, private readonly ?LoggerInterface $logger = null, private readonly ?SharedCache $shared = null)
    {
        $this->clock = $clock;
    }

    public static function limitsMetaKey(string $providerName): string
    {
        return "swap_limits:{$providerName}";
    }

    /**
     * @template T
     * @param callable(): T $fetch
     * @param callable(T): string $serialize
     * @param callable(string): T $deserialize
     * @return T
     */
    public function resolve(
        string $key,
        int $refreshSeconds,
        int $maxStaleSeconds,
        callable $fetch,
        callable $serialize,
        callable $deserialize,
        int $claimSeconds = self::REFRESH_CLAIM_SECONDS,
        bool $serveStaleOnFailure = true,
    ): mixed {
        $now = ($this->clock)();
        $state = $this->states[$key] ?? $this->readShared($key);
        if ($state !== null && isset($state['value'], $state['fetched_at']) && $now - $state['fetched_at'] < $refreshSeconds) {
            return $deserialize($state['value']);
        }
        if ($state !== null && isset($state['failed_at']) && $now - $state['failed_at'] < $claimSeconds) {
            return $this->staleOrRaise($key, $state, $now, $maxStaleSeconds, $serveStaleOnFailure, $deserialize, null);
        }
        $keepSeconds = max($maxStaleSeconds, $claimSeconds);
        try {
            $value = $fetch();
            $this->remember($key, ['value' => $serialize($value), 'fetched_at' => $now], $keepSeconds);
            return $value;
        } catch (\Throwable $e) {
            // The failure itself is kept beside its words: for $claimSeconds it
            // answers in place of a new fetch, and the service tells a provider
            // outage from a bug by its class.
            $failed = ['failed_at' => $now, 'error' => $e->getMessage(), 'failure' => $e];
            if ($state !== null && isset($state['value'], $state['fetched_at'])) {
                $failed['value'] = $state['value'];
                $failed['fetched_at'] = $state['fetched_at'];
            }
            $this->remember($key, $failed, $keepSeconds);
            return $this->staleOrRaise($key, $failed, $now, $maxStaleSeconds, $serveStaleOnFailure, $deserialize, $e);
        }
    }

    /** @return array{value?: string, fetched_at?: int, failed_at?: int, failure?: mixed}|null */
    private function readShared(string $key): ?array
    {
        if ($this->shared === null) {
            return null;
        }
        try {
            $stored = $this->shared->get(self::SHARED_KEY_PREFIX . $key);
        } catch (\Throwable $e) {
            $this->logger?->debug('[openreceive] shared cache read failed; fetching from the provider: ' . $e::class);
            return null;
        }
        $state = $stored === null ? null : json_decode($stored, true);
        return is_array($state) ? $state : null;
    }

    /** @param array{value?: string, fetched_at?: int, failed_at?: int, error?: string, failure?: mixed} $state */
    private function remember(string $key, array $state, int $ttlSeconds): void
    {
        $this->states[$key] = $state;
        if ($this->shared === null) {
            return;
        }
        // The error text stays in this process: it is for this process's log only.
        // What kind of failure it was is shared, so the next request raises the
        // same kind and not a bare error.
        unset($state['error']);
        $kind = self::failureKind($state['failure'] ?? null);
        unset($state['failure']);
        if ($kind !== null) {
            $state['failure'] = $kind;
        }
        try {
            $this->shared->set(self::SHARED_KEY_PREFIX . $key, json_encode($state, JSON_THROW_ON_ERROR), $ttlSeconds);
        } catch (\Throwable $e) {
            $this->logger?->debug('[openreceive] shared cache write failed: ' . $e::class);
        }
    }

    /**
     * What a provider failure was, without its words: enough for another
     * request to raise it again as the same kind. Null for any other error.
     *
     * @return array<string, mixed>|null
     */
    private static function failureKind(mixed $failure): ?array
    {
        if ($failure instanceof FixedFloatApiError) {
            return ['type' => 'provider', 'path' => $failure->path, 'kind' => $failure->kind, 'http_status' => $failure->httpStatus];
        }
        if ($failure instanceof WeightBudgetError) {
            return ['type' => 'guard', 'denial' => $failure->denial];
        }
        return null;
    }

    /** The remembered failure as the error it was: the one this process caught, or one of the kind another request shared. */
    private static function rememberedFailure(mixed $failure): ?\Throwable
    {
        if ($failure instanceof \Throwable) {
            return $failure;
        }
        if (!is_array($failure)) {
            return null;
        }
        if (($failure['type'] ?? null) === 'guard') {
            return new WeightBudgetError('A swap provider call was refused locally a moment ago; the provider is not asked again yet.', is_array($failure['denial'] ?? null) ? $failure['denial'] : []);
        }
        $kind = $failure['kind'] ?? null;
        if (($failure['type'] ?? null) === 'provider' && is_string($kind) && in_array($kind, FixedFloatApiError::KINDS, true)) {
            $path = is_string($failure['path'] ?? null) ? $failure['path'] : '';
            return new FixedFloatApiError($path, $kind, "FixedFloat {$path} failed a moment ago; the provider is not asked again yet.", is_int($failure['http_status'] ?? null) ? $failure['http_status'] : null);
        }
        return null;
    }

    /**
     * @param array{value?: string, fetched_at?: int, failed_at?: int, error?: string, failure?: mixed} $state
     * @param callable(string): mixed $deserialize
     */
    private function staleOrRaise(string $key, array $state, int $now, int $maxStaleSeconds, bool $serveStaleOnFailure, callable $deserialize, ?\Throwable $cause): mixed
    {
        if ($serveStaleOnFailure && isset($state['value'], $state['fetched_at']) && $now - $state['fetched_at'] < $maxStaleSeconds) {
            $this->logger?->warning('Serving stale swap provider data after refresh failed.', ['key' => $key, 'error' => $state['error'] ?? null]);
            return $deserialize($state['value']);
        }
        if ($cause !== null) {
            throw $cause;
        }
        // Inside the claim window there is no new failure, only the remembered
        // one. A bare error with its words would no longer be a provider failure
        // to the swap routes, and would reach the payer as the opaque 500.
        $remembered = self::rememberedFailure($state['failure'] ?? null);
        if ($remembered !== null) {
            throw $remembered;
        }
        throw new \RuntimeException($state['error'] ?? 'Swap provider cache refresh failed.');
    }
}
