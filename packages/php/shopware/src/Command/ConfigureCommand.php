<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Command;

use OpenReceive\Shopware\OpenReceive\Runtime;
use OpenReceive\Shopware\OpenReceive\Settings;
use OpenReceive\Shopware\Payment\PaymentMethods;
use Shopware\Core\Framework\Context;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * Saves a code read from stdin, never from an argument, through the same
 * check and sealing the plugin's config page uses, then turns the payment
 * method on and offers it in every storefront and headless sales channel.
 */
#[AsCommand(name: 'openreceive:configure', description: 'Save OpenReceive\'s codes (read from stdin, stored encrypted) and turn the payment method on')]
final class ConfigureCommand extends Command
{
    /**
     * @var resource|null
     */
    private $stdin;

    /**
     * @param resource|null $stdin where the code is read from (STDIN unless a test passes a stream)
     */
    public function __construct(
        private readonly Runtime $runtime,
        private readonly PaymentMethods $paymentMethods,
        $stdin = null,
    ) {
        $this->stdin = $stdin;
        parent::__construct();
    }

    protected function configure(): void
    {
        $this->addOption('nwc-uri', null, InputOption::VALUE_REQUIRED, 'Use - to read the receive-only wallet code from stdin');
        $this->addOption('lsc-uri-primary', null, InputOption::VALUE_REQUIRED, 'Use - to read the swap provider code from stdin');
        $this->addOption('lsc-uri-backup', null, InputOption::VALUE_REQUIRED, 'Use - to read the backup swap provider code from stdin');
        $this->addOption('remove-lsc', null, InputOption::VALUE_NONE, 'Remove both swap provider codes');
        $this->addOption('no-sales-channels', null, InputOption::VALUE_NONE, 'Do not add the payment method to sales channels');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $flags = [
            'nwc-uri' => Settings::DOMAIN . 'nwcUri',
            'lsc-uri-primary' => Settings::DOMAIN . 'lscUriPrimary',
            'lsc-uri-backup' => Settings::DOMAIN . 'lscUriBackup',
        ];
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
        $settings = $this->runtime->settings();
        try {
            if ($input->getOption('remove-lsc')) {
                $settings->save(Settings::DOMAIN . 'lscUriPrimary', '');
                $settings->save(Settings::DOMAIN . 'lscUriBackup', '');
                $output->writeln('<info>Removed the swap provider codes.</info>');
            }
            if ($given !== []) {
                $code = trim((string) stream_get_contents($this->stdin ?? STDIN));
                if ($code === '') {
                    $output->writeln('<error>stdin was empty. Pipe the code in: bin/console openreceive:configure --nwc-uri=- < /path/to/code-file</error>');

                    return Command::FAILURE;
                }
                $key = array_values($given)[0];
                $settings->save($key, $code);
                $output->writeln($key === Settings::NWC_KEY
                    ? '<info>Saved the receive-only wallet code, encrypted. The wallet answered as receive-only.</info>'
                    : '<info>Saved the swap provider code, encrypted.</info>');
            }
        } catch (\Throwable $error) {
            $output->writeln('<error>' . $this->runtime->errorMessage($error) . '</error>');

            return Command::FAILURE;
        }

        $context = Context::createCLIContext();
        if (!$this->runtime->ready()) {
            $output->writeln('The payment method stays off until a wallet code is saved: bin/console openreceive:configure --nwc-uri=- < /path/to/code-file');

            return Command::SUCCESS;
        }
        $this->paymentMethods->setActive(true, $context);
        if (!$input->getOption('no-sales-channels')) {
            foreach ($this->paymentMethods->assignToSalesChannels($context) as $name) {
                $output->writeln('Added "' . PaymentMethods::NAME . "\" to the sales channel {$name}.");
            }
        }
        $channels = $this->paymentMethods->salesChannelNames($context);
        $output->writeln($channels === []
            ? 'The payment method is on, but no sales channel offers it: add it under Sales Channels > Payment and shipping.'
            : 'Checkout offers "' . PaymentMethods::NAME . '" in: ' . implode(', ', $channels) . '. Check everything with: bin/console openreceive:doctor');

        return Command::SUCCESS;
    }
}
