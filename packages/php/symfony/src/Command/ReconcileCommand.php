<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Command;

use OpenReceive\Symfony\EngineFactory;
use OpenReceive\Symfony\SettlementRepair;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * `bin/console openreceive:reconcile`: one reconciliation pass over pending
 * attempts, then each SettlementRepair the app registered.
 */
#[AsCommand(name: 'openreceive:reconcile', description: 'Run one OpenReceive reconciliation pass over pending payment attempts')]
final class ReconcileCommand extends Command
{
    /** @param iterable<SettlementRepair> $repairs */
    public function __construct(private readonly EngineFactory $factory, private readonly iterable $repairs = [])
    {
        parent::__construct();
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $checks = $this->factory->engine()->reconcile();
        $output->writeln('openreceive:reconcile checked ' . count($checks) . ' pending attempt(s)');
        foreach ($this->repairs as $repair) {
            $repair->repair();
        }
        return Command::SUCCESS;
    }
}
