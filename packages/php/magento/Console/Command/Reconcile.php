<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Console\Command;

use Magento\Framework\App\Area;
use Magento\Framework\App\State;
use OpenReceive\Payment\Cron\Reconcile as ReconcileJob;
use OpenReceive\Payment\Model\Runtime;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * `bin/magento openreceive:reconcile`: the cron job's pass, by hand.
 * Magento's own cron runs it every minute.
 */
class Reconcile extends Command
{
    /** @var Runtime */
    private Runtime $runtime;

    /** @var ReconcileJob */
    private ReconcileJob $job;

    /** @var State */
    private State $state;

    /**
     * @param Runtime $runtime
     * @param ReconcileJob $job
     * @param State $state
     */
    public function __construct(Runtime $runtime, ReconcileJob $job, State $state)
    {
        $this->runtime = $runtime;
        $this->job = $job;
        $this->state = $state;
        parent::__construct();
    }

    /**
     * @inheritDoc
     */
    protected function configure(): void
    {
        $this->setName('openreceive:reconcile');
        $this->setDescription('Record OpenReceive payments whose customer left the pay page (Magento\'s cron runs this every minute)');
    }

    /**
     * @inheritDoc
     */
    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        try {
            $this->state->emulateAreaCode(Area::AREA_CRONTAB, fn () => $this->job->execute());
        } catch (\Throwable $error) {
            $output->writeln('<error>Reconcile failed: ' . $this->runtime->errorMessage($error) . '</error>');
            return Command::FAILURE;
        }
        $output->writeln('Reconcile pass done.');
        return Command::SUCCESS;
    }
}
