<?php

declare(strict_types=1);

namespace Grav\Plugin\Console;

use Grav\Console\ConsoleCommand;
use OpenReceiveGrav\Doctor;

/** bin/plugin openreceive doctor */
class DoctorCommand extends ConsoleCommand
{
    protected function configure(): void
    {
        $this->setName('doctor')->setDescription('Checks the install: PHP, the codes (set or unset), the orders, the tags on your pages, the wallet and the price feed');
    }

    protected function serve(): int
    {
        $this->initializePages();
        $report = (new Doctor())->run();
        foreach ($report['lines'] as $line) {
            $this->output->writeln($line, \Symfony\Component\Console\Output\OutputInterface::OUTPUT_RAW);
        }
        $this->output->writeln($report['ok'] ? 'OpenReceive is ready.' : 'OpenReceive is not ready: fix each FAILED line above.');
        return $report['ok'] ? 0 : 1;
    }
}
