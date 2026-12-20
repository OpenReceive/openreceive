<?php

declare(strict_types=1);

namespace Grav\Plugin\Console;

use Grav\Console\ConsoleCommand;
use OpenReceiveGrav\TestInvoice;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/** bin/plugin openreceive test-invoice */
class TestInvoiceCommand extends ConsoleCommand
{
    protected function configure(): void
    {
        $this->setName('test-invoice')
            ->setDescription('Makes a real Lightning invoice into your wallet, as a visitor\'s click does')
            ->addOption('amount', null, InputOption::VALUE_REQUIRED, 'The price, in the currency of the plugin\'s settings', '5.00');
    }

    protected function serve(): int
    {
        $this->initializePlugins();
        [$ok, $text] = TestInvoice::make((string) $this->input->getOption('amount'));
        $this->output->writeln($text, OutputInterface::OUTPUT_RAW);
        return $ok ? 0 : 1;
    }
}
