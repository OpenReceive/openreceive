<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

/**
 * Whether reconcile passes run. LiteCart runs its jobs when somebody opens a
 * page of the shop, at most once an hour, so a customer who pays and leaves
 * gets their order without any setup. LiteCart's own cron line runs them
 * every five minutes. Each finished pass records its time, which the settings
 * page and `doctor` read. Pure, so it is tested without a shop.
 */
final class PassStatus
{
    /** The key holding the Unix time of the last finished pass. */
    public const SETTING = 'reconciled_at';

    /** Visits run the jobs at most once an hour: two hours without a pass is a quiet shop, or stopped jobs. */
    public const STALE_SECONDS = 7200;

    /** LiteCart's own cron line for its jobs, with this shop's address. */
    public static function cronLine(string $shopUrl): string
    {
        return '*/5 * * * * curl -fsS -o /dev/null ' . ($shopUrl === '' ? 'https://your-shop.example/' : $shopUrl) . 'push_jobs';
    }

    /**
     * The settings page's warning, or null while passes run.
     *
     * @param int $lastPass Unix seconds of the last finished pass; 0 for never
     */
    public static function warning(int $lastPass, int $now, string $shopUrl): ?string
    {
        if ($lastPass > 0 && $now - $lastPass < self::STALE_SECONDS) {
            return null;
        }
        $since = $lastPass > 0
            ? 'The last pass over waiting payments ran ' . gmdate('Y-m-d H:i', $lastPass) . ' UTC.'
            : 'No pass over waiting payments has run yet.';
        return $since . ' LiteCart runs one when somebody opens a page of the shop, at most once an hour. A customer who'
            . ' pays and leaves the page gets their order only then. Add LiteCart\'s cron line to run its jobs every five'
            . ' minutes: ' . self::cronLine($shopUrl);
    }

    /** One line for `doctor`. */
    public static function describe(int $lastPass, int $now): string
    {
        if ($lastPass <= 0) {
            return 'none yet';
        }
        $line = gmdate('Y-m-d H:i', $lastPass) . ' UTC';
        return $now - $lastPass < self::STALE_SECONDS ? $line : $line . ', over two hours ago';
    }
}
