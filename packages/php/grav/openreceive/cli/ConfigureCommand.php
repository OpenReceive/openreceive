<?php

declare(strict_types=1);

namespace Grav\Plugin\Console;

use Grav\Console\ConsoleCommand;
use OpenReceiveGrav\Runtime;
use OpenReceiveGrav\Settings;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/** bin/plugin openreceive configure --nwc-uri=- < /path/to/code-file */
class ConfigureCommand extends ConsoleCommand
{
    protected function configure(): void
    {
        $this->setName('configure')
            ->setDescription('Saves a code read from stdin, so it never reaches the shell history or the process list')
            ->addOption('nwc-uri', null, InputOption::VALUE_REQUIRED, 'Pass - to read the receive-only wallet code from stdin')
            ->addOption('lsc-uri-primary', null, InputOption::VALUE_REQUIRED, 'Pass - to read the swap provider code from stdin');
    }

    protected function serve(): int
    {
        $this->initializePlugins();
        $given = array_filter(['nwc_uri' => $this->input->getOption('nwc-uri'), 'lsc_uri_primary' => $this->input->getOption('lsc-uri-primary')], static fn ($value): bool => $value !== null);
        if (count($given) !== 1 || current($given) !== '-') {
            return $this->fail('Save one code per run, from stdin: bin/plugin openreceive configure --nwc-uri=- < /path/to/code-file');
        }
        $code = trim((string) stream_get_contents(STDIN));
        if ($code === '') {
            return $this->fail('stdin was empty. Nothing was saved.');
        }
        try {
            $file = Settings::save((string) key($given), $code);
        } catch (\Throwable $error) {
            return $this->fail('Nothing was saved: ' . Runtime::errorMessage($error, $code));
        }
        $this->output->writeln((key($given) === 'nwc_uri' ? 'Saved the wallet code, which answered as receive-only, in ' : 'Saved the swap provider code in ') . $file);
        return 0;
    }

    private function fail(string $message): int
    {
        $this->output->writeln($message, OutputInterface::OUTPUT_RAW);
        return 1;
    }
}
