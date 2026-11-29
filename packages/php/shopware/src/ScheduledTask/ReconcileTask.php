<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\ScheduledTask;

use Shopware\Core\Framework\MessageQueue\ScheduledTask\ScheduledTask;

/**
 * The settlement backstop: a payment whose customer closed the pay page
 * still reaches its order. Shopware runs it through its scheduled tasks
 * (bin/console scheduled-task:run, or the admin worker while an admin is
 * signed in).
 */
final class ReconcileTask extends ScheduledTask
{
    public static function getTaskName(): string
    {
        return 'openreceive.reconcile';
    }

    /**
     * Five minutes: the Shopware Store's floor for a scheduled task's interval.
     */
    public static function getDefaultInterval(): int
    {
        return 300;
    }
}
