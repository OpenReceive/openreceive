<?php

declare(strict_types=1);

namespace Grav\Plugin\Console;

use Grav\Console\ConsoleCommand;
use OpenReceiveGrav\Runtime;
use Symfony\Component\Console\Output\OutputInterface;

/** bin/plugin openreceive reconcile */
class ReconcileCommand extends ConsoleCommand
{
    protected function configure(): void
    {
        $this->setName('reconcile')->setDescription('Looks once for the waiting payments, which Grav\'s scheduler otherwise does every five minutes');
    }

    protected function serve(): int
    {
        $this->initializePlugins();
        try {
            Runtime::reconcile();
        } catch (\Throwable $error) {
            $this->output->writeln('Reconcile failed: ' . Runtime::errorMessage($error), OutputInterface::OUTPUT_RAW);
            return 1;
        }
        $this->output->writeln('Reconcile pass done.');
        return 0;
    }
}
