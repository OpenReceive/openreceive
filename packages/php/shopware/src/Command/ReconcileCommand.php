<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Command;

use OpenReceive\Shopware\OpenReceive\Runtime;
use OpenReceive\Shopware\OpenReceive\Settlement;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * The scheduled task's pass, by hand: one reconciliation pass over the
 * pending attempts, then the orders whose payment settled but whose
 * transaction still waits.
 */
#[AsCommand(name: 'openreceive:reconcile', description: 'Check pending Lightning payments with the wallet and mark settled orders paid')]
final class ReconcileCommand extends Command
{
    public function __construct(
        private readonly Runtime $runtime,
        private readonly Settlement $settlement,
    ) {
        parent::__construct();
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        try {
            $pass = $this->runtime->reconcile($this->settlement);
        } catch (\Throwable $error) {
            $output->writeln('<error>openreceive:reconcile failed: ' . $this->runtime->errorMessage($error) . '</error>');

            return Command::FAILURE;
        }
        $output->writeln(sprintf(
            'openreceive:reconcile checked %d pending attempt(s), marked %d settled order(s) paid',
            $pass['checked'],
            $pass['repaired'],
        ));

        return Command::SUCCESS;
    }
}
