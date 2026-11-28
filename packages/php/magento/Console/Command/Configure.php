<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Console\Command;

use OpenReceive\Payment\Model\Runtime;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * `bin/magento openreceive:configure --nwc-uri=- < code-file` saves a code
 * read from stdin into the encrypted configuration and turns the payment
 * method on. A code never travels as a command argument, where the shell
 * history and the process list keep it (`config:set` would put it there).
 */
class Configure extends Command
{
    /** @var Runtime */
    private Runtime $runtime;

    /**
     * @param Runtime $runtime
     */
    public function __construct(Runtime $runtime)
    {
        $this->runtime = $runtime;
        parent::__construct();
    }

    /**
     * @inheritDoc
     */
    protected function configure(): void
    {
        $this->setName('openreceive:configure');
        $this->setDescription('Save OpenReceive\'s codes (read from stdin, stored encrypted) and turn the payment method on');
        $this->addOption('nwc-uri', null, InputOption::VALUE_REQUIRED, 'Use - to read the receive-only wallet code from stdin');
        $this->addOption('lsc-uri-primary', null, InputOption::VALUE_REQUIRED, 'Use - to read the swap provider code from stdin');
        $this->addOption('title', null, InputOption::VALUE_REQUIRED, 'The payment method\'s title at checkout');
    }

    /**
     * @inheritDoc
     */
    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $flags = ['nwc-uri' => 'nwc_uri', 'lsc-uri-primary' => 'lsc_uri_primary'];
        $given = array_filter($flags, static fn (string $flag): bool => $input->getOption($flag) !== null, ARRAY_FILTER_USE_KEY);
        foreach (array_keys($given) as $flag) {
            if ($input->getOption($flag) !== '-') {
                $output->writeln("<error>--{$flag} accepts only - (stdin). Never pass a code as a command argument.</error>");
                return Command::FAILURE;
            }
        }
        if (count($given) > 1) {
            $output->writeln('<error>Save one code per run: stdin holds one code.</error>');
            return Command::FAILURE;
        }
        $codes = [];
        if ($given !== []) {
            $code = trim((string) stream_get_contents(STDIN));
            if ($code === '') {
                $output->writeln('<error>stdin was empty. Pipe the code in: bin/magento openreceive:configure --nwc-uri=- < /path/to/code-file</error>');
                return Command::FAILURE;
            }
            $codes[array_values($given)[0]] = $code;
        }

        try {
            $title = $this->runtime->saveCodes($codes, is_string($input->getOption('title')) ? $input->getOption('title') : null);
        } catch (\Throwable $error) {
            $output->writeln('<error>Nothing was saved: ' . $this->runtime->errorMessage($error) . '</error>');
            return Command::FAILURE;
        }

        if (isset($codes['nwc_uri'])) {
            $output->writeln('<info>Saved the receive-only wallet code, encrypted. The wallet answered as receive-only.</info>');
        } elseif (isset($codes['lsc_uri_primary'])) {
            $output->writeln('<info>Saved the swap provider code, encrypted.</info>');
        }
        $output->writeln($this->runtime->ready()
            ? "Checkout offers \"{$title}\". Check everything with: bin/magento openreceive:doctor"
            : "The payment method \"{$title}\" stays hidden until a wallet code is saved: bin/magento openreceive:configure --nwc-uri=- < /path/to/code-file");
        return Command::SUCCESS;
    }
}
