<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\ScheduledTask;

use OpenReceive\Shopware\OpenReceive\Runtime;
use OpenReceive\Shopware\OpenReceive\Settlement;
use Psr\Log\LoggerInterface;
use Shopware\Core\Framework\DataAbstractionLayer\EntityRepository;
use Shopware\Core\Framework\MessageQueue\ScheduledTask\ScheduledTaskHandler;
use Symfony\Component\Messenger\Attribute\AsMessageHandler;

/**
 * One reconciliation pass, then the repair of orders whose payment settled but whose transaction still waits.
 */
#[AsMessageHandler(handles: ReconcileTask::class)]
final class ReconcileTaskHandler extends ScheduledTaskHandler
{
    /**
     * @param EntityRepository<\Shopware\Core\Framework\MessageQueue\ScheduledTask\ScheduledTaskCollection> $scheduledTaskRepository
     */
    public function __construct(
        EntityRepository $scheduledTaskRepository,
        LoggerInterface $exceptionLogger,
        private readonly Runtime $runtime,
        private readonly Settlement $settlement,
        private readonly LoggerInterface $logger,
    ) {
        parent::__construct($scheduledTaskRepository, $exceptionLogger);
    }

    public function run(): void
    {
        try {
            $this->runtime->reconcile($this->settlement);
        } catch (\Throwable $error) {
            // Logged without any code; the next run tries again.
            $this->logger->error('OpenReceive reconcile pass failed: ' . $this->runtime->errorMessage($error));
        }
    }
}
