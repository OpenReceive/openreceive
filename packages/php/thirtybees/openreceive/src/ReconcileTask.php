<?php

declare(strict_types=1);

namespace OpenReceiveThirtyBees;

use Thirtybees\Core\WorkQueue\WorkQueueContext;
use Thirtybees\Core\WorkQueue\WorkQueueTaskCallable;

/**
 * The reconcile pass as a thirty bees scheduled task. Its scheduler makes
 * the class by name, which the module's autoloader finds because the module
 * is hooked to actionRegisterAutoloader.
 */
final class ReconcileTask implements WorkQueueTaskCallable
{
    /** @return string What the scheduler keeps as the task's result. */
    public function execute(WorkQueueContext $context, array $parameters)
    {
        Runtime::reconcile();
        return 'Reconcile pass done.';
    }
}
