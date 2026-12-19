<?php

declare(strict_types=1);

namespace OpenReceiveThirtyBees;

/**
 * Whether reconcile passes run. thirty bees' own scheduler runs one when
 * somebody opens a page of the shop, so a customer who pays and leaves gets
 * their order without any setup; a shop nobody visits for a while needs a
 * cron line as well. Each finished pass records its time, which the settings
 * page and `doctor` read. Pure, so it is tested without a shop.
 */
final class PassStatus
{
    /** The configuration key holding the Unix time of the last finished pass. */
    public const SETTING = 'OPENRECEIVE_RECONCILED_AT';

    /** The scheduler runs at most every ten minutes by default: an hour without a pass is a quiet shop, or a stopped scheduler. */
    public const STALE_SECONDS = 3600;

    /** The optional cron line, with this shop's own path. */
    public static function cronLine(string $cli): string
    {
        return '*/5 * * * * php ' . $cli . ' reconcile';
    }

    /**
     * The settings page's warning, or null while passes run.
     *
     * @param int $lastPass Unix seconds of the last finished pass; 0 for never
     */
    public static function warning(int $lastPass, int $now, string $cli): ?string
    {
        if ($lastPass > 0 && $now - $lastPass < self::STALE_SECONDS) {
            return null;
        }
        $since = $lastPass > 0
            ? 'The last pass over waiting payments ran ' . gmdate('Y-m-d H:i', $lastPass) . ' UTC.'
            : 'No pass over waiting payments has run yet.';
        return $since . ' thirty bees runs one when somebody opens a page of the shop. On a shop with few visitors,'
            . ' a customer who pays and leaves the page gets their order only then. Add this cron line, as the web'
            . ' server\'s user, to run one every five minutes: ' . self::cronLine($cli);
    }

    /** One line for `doctor`. */
    public static function describe(int $lastPass, int $now): string
    {
        if ($lastPass <= 0) {
            return 'none yet';
        }
        $line = gmdate('Y-m-d H:i', $lastPass) . ' UTC';
        return $now - $lastPass < self::STALE_SECONDS ? $line : $line . ', over an hour ago';
    }
}
