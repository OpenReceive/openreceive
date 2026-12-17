<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model;

/**
 * Whether Magento's cron runs the module's reconcile job. Without it, a
 * customer who pays and leaves the pay page gets their order invoiced only
 * when the next checkout request runs a pass, which on a quiet store can be
 * hours later. The job records each pass it finishes; the settings page and
 * `openreceive:doctor` read that time.
 */
class CronStatus
{
    /** The flag holding the Unix time of the last finished cron pass. */
    public const FLAG = 'openreceive_cron_at';

    /** Fifteen missed runs of the every-minute job. */
    public const STALE_SECONDS = 900;

    /**
     * The settings page's warning, or null while the cron job runs.
     *
     * @param int $lastRun Unix seconds of the last finished pass; 0 for never
     * @param int $now
     * @return string|null
     */
    public static function warning(int $lastRun, int $now): ?string
    {
        if ($lastRun > 0 && $now - $lastRun < self::STALE_SECONDS) {
            return null;
        }
        $since = $lastRun > 0
            ? 'Magento\'s cron last ran the OpenReceive job ' . gmdate('Y-m-d H:i', $lastRun) . ' UTC.'
            : 'Magento\'s cron has not run the OpenReceive job yet.';
        return $since . ' Until it runs, a customer who pays and leaves the pay page gets their order invoiced'
            . ' only when the next checkout runs. Run Magento\'s cron every minute: bin/magento cron:install';
    }

    /**
     * One line for `openreceive:doctor`.
     *
     * @param int $lastRun
     * @param int $now
     * @return string
     */
    public static function describe(int $lastRun, int $now): string
    {
        if ($lastRun <= 0) {
            // Read seconds after cron:install, "never" looked like a failure.
            // Magento's first cron pass only builds its schedule, so the job
            // itself first runs on the pass after it.
            return 'not yet. The first run comes within three minutes of bin/magento cron:install.'
                . ' If this line still says "not yet" after that, Magento\'s cron is not running';
        }
        $line = gmdate('Y-m-d H:i', $lastRun) . ' UTC';
        return $now - $lastRun < self::STALE_SECONDS ? $line : $line . ', over 15 minutes ago, so check Magento\'s cron';
    }
}
