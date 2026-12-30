<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Command;

use Doctrine\ORM\EntityManagerInterface;
use Doctrine\Persistence\ManagerRegistry;
use OpenReceive\Nwc\Errors;
use OpenReceive\Swap\LscUri;
use OpenReceive\SyliusPlugin\Gateway\GatewaySettings;
use OpenReceive\SyliusPlugin\Gateway\WalletCheck;
use OpenReceive\SyliusPlugin\OpenReceiveSyliusPlugin;
use Sylius\Bundle\PayumBundle\Model\GatewayConfigInterface as PayumGatewayConfigInterface;
use Sylius\Component\Core\Factory\PaymentMethodFactoryInterface;
use Sylius\Component\Core\Model\ChannelInterface;
use Sylius\Component\Core\Model\PaymentMethodInterface;
use Sylius\Component\Locale\Model\LocaleInterface;
use Sylius\Resource\Doctrine\Persistence\RepositoryInterface;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Input\StreamableInputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * `bin/console openreceive:configure --nwc-uri=- < /path/to/code-file` saves a
 * code read from stdin into the OpenReceive payment method's gateway
 * configuration, which Sylius encrypts. A code never travels as a command
 * argument, where the shell history and the process list keep it, and the
 * command prints only whether each code is set.
 *
 * A new wallet code is saved only after the wallet answered as receive-only,
 * and a swap code only when it is a lightning+swapconnect:// code, as the
 * admin form does. The first OpenReceive method by position is
 * updated; without one, the command makes it ("Bitcoin Lightning", code
 * `openreceive`, on every channel).
 */
#[AsCommand(name: 'openreceive:configure', description: 'Save OpenReceive\'s codes (read from stdin, stored encrypted) in its Sylius payment method, making the method if there is none')]
final class ConfigureCommand extends Command
{
    public const METHOD_CODE = 'openreceive';

    public const DEFAULT_NAME = 'Bitcoin Lightning';

    /** Flag => gateway configuration key. */
    private const FLAGS = ['nwc-uri' => 'nwc_uri', 'lsc-uri-primary' => 'lsc_uri_primary', 'lsc-uri-backup' => 'lsc_uri_backup'];

    /**
     * @param PaymentMethodFactoryInterface<PaymentMethodInterface> $methods
     * @param RepositoryInterface<ChannelInterface> $channels
     * @param RepositoryInterface<LocaleInterface> $locales
     */
    public function __construct(
        private readonly GatewaySettings $settings,
        private readonly WalletCheck $walletCheck,
        private readonly PaymentMethodFactoryInterface $methods,
        private readonly RepositoryInterface $channels,
        private readonly RepositoryInterface $locales,
        private readonly ManagerRegistry $registry,
        private readonly string $paymentMethodClass,
    ) {
        parent::__construct();
    }

    protected function configure(): void
    {
        $this->addOption('nwc-uri', null, InputOption::VALUE_REQUIRED, 'Use - to read the receive-only wallet code from stdin');
        $this->addOption('lsc-uri-primary', null, InputOption::VALUE_REQUIRED, 'Use - to read the swap provider code from stdin');
        $this->addOption('lsc-uri-backup', null, InputOption::VALUE_REQUIRED, 'Use - to read the backup swap provider code from stdin');
        $this->addOption('remove-lsc', null, InputOption::VALUE_NONE, 'Remove both saved swap provider codes');
        $this->addOption('name', null, InputOption::VALUE_REQUIRED, 'The payment method\'s name at checkout (default "' . self::DEFAULT_NAME . '" for a new method)');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $given = array_filter(self::FLAGS, static fn (string $flag): bool => $input->getOption($flag) !== null, ARRAY_FILTER_USE_KEY);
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
        $removeSwaps = (bool) $input->getOption('remove-lsc');
        if ($removeSwaps && array_intersect(array_values($given), ['lsc_uri_primary', 'lsc_uri_backup']) !== []) {
            $output->writeln('<error>--remove-lsc removes the swap codes; save a new one in another run.</error>');
            return Command::FAILURE;
        }

        $codes = [];
        if ($given !== []) {
            $stream = $input instanceof StreamableInputInterface && $input->getStream() !== null ? $input->getStream() : STDIN;
            $code = trim((string) stream_get_contents($stream));
            if ($code === '') {
                $output->writeln('<error>stdin was empty. Pipe the code in, for example: bin/console openreceive:configure --nwc-uri=- < /path/to/code-file</error>');
                return Command::FAILURE;
            }
            $codes[array_values($given)[0]] = $code;
        }
        foreach (array_diff_key($codes, ['nwc_uri' => true]) as $code) {
            try {
                LscUri::parse($code);
            } catch (\InvalidArgumentException $error) {
                $output->writeln('<error>Nothing was saved: this is not a swap provider code: ' . $error->getMessage() . '</error>');
                return Command::FAILURE;
            }
        }
        if (isset($codes['nwc_uri'])) {
            $problem = $this->walletCheck->problem($codes['nwc_uri']);
            if ($problem !== null) {
                $output->writeln('<error>Nothing was saved: the wallet did not pass the receive-only check: ' . $problem . '</error>');
                return Command::FAILURE;
            }
        }

        try {
            $method = $this->settings->methods()[0] ?? null;
            $created = $method === null;
            if ($method === null) {
                if (!isset($codes['nwc_uri'])) {
                    $output->writeln('<error>There is no OpenReceive payment method yet. Save the wallet code first: bin/console openreceive:configure --nwc-uri=- < /path/to/code-file</error>');
                    return Command::FAILURE;
                }
                $method = $this->create(is_string($input->getOption('name')) ? $input->getOption('name') : self::DEFAULT_NAME);
            } elseif (is_string($input->getOption('name')) && trim($input->getOption('name')) !== '') {
                $this->rename($method, trim($input->getOption('name')));
            }
            $gateway = $method->getGatewayConfig();
            \assert($gateway !== null);
            $config = array_merge(GatewaySettings::codesOf($method), $codes);
            if ($removeSwaps) {
                $config['lsc_uri_primary'] = '';
                $config['lsc_uri_backup'] = '';
            }
            $gateway->setConfig($config);
            if ($gateway instanceof PayumGatewayConfigInterface) {
                $gateway->setUsePayum(false);
            }
            if (isset($codes['nwc_uri'])) {
                $method->setEnabled(true);
            }
            $this->manager()->flush();
        } catch (\Throwable $error) {
            $message = $error->getMessage();
            foreach ($codes as $code) {
                $message = str_replace($code, '[REDACTED]', $message);
            }
            $output->writeln('<error>Nothing was saved: ' . Errors::redactErrorText($message) . '</error>');
            return Command::FAILURE;
        }

        if (isset($codes['nwc_uri'])) {
            $output->writeln('<info>Saved the receive-only wallet code, encrypted. The wallet answered as receive-only.</info>');
        } elseif ($codes !== []) {
            $output->writeln('<info>Saved the swap provider code, encrypted.</info>');
        }
        if ($removeSwaps) {
            $output->writeln('<info>Removed the swap provider codes.</info>');
        }
        $saved = GatewaySettings::codesOf($method);
        $output->writeln(sprintf(
            '%s payment method %s ("%s"), %s.',
            $created ? 'Made the' : 'The',
            (string) $method->getCode(),
            (string) $method->getName(),
            $method->isEnabled() ? 'enabled' : 'disabled',
        ));
        $output->writeln('  NWC code:                ' . ($saved['nwc_uri'] !== '' ? 'set' : 'unset'));
        $output->writeln('  swap provider code:      ' . ($saved['lsc_uri_primary'] !== '' ? 'set' : 'unset'));
        $output->writeln('  backup swap provider:    ' . ($saved['lsc_uri_backup'] !== '' ? 'set' : 'unset'));
        $output->writeln('Check everything with: bin/console openreceive:doctor');
        return Command::SUCCESS;
    }

    /** "Bitcoin Lightning" on every channel, named in every locale the shop has, without Payum. */
    private function create(string $name): PaymentMethodInterface
    {
        $method = $this->methods->createWithGateway(OpenReceiveSyliusPlugin::GATEWAY);
        $code = self::METHOD_CODE;
        $repository = $this->manager()->getRepository($this->paymentMethodClass);
        for ($n = 2; $repository->findOneBy(['code' => $code]) !== null; $n++) {
            $code = self::METHOD_CODE . '_' . $n;
        }
        $method->setCode($code);
        $this->rename($method, $name);
        $method->setEnabled(true);
        foreach ($this->channels->findAll() as $channel) {
            $method->addChannel($channel);
        }
        $method->getGatewayConfig()?->setGatewayName($code);
        $this->manager()->persist($method);
        return $method;
    }

    private function rename(PaymentMethodInterface $method, string $name): void
    {
        $locales = array_map(static fn (LocaleInterface $locale): string => (string) $locale->getCode(), $this->locales->findAll());
        foreach ($locales === [] ? ['en_US'] : $locales as $locale) {
            $method->setCurrentLocale($locale);
            $method->setFallbackLocale($locale);
            $method->setName($name);
        }
    }

    private function manager(): EntityManagerInterface
    {
        $manager = $this->registry->getManagerForClass($this->paymentMethodClass);
        \assert($manager instanceof EntityManagerInterface);
        return $manager;
    }
}
