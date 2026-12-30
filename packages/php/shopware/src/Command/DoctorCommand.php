<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Command;

use OpenReceive\Server\Doctor;
use OpenReceive\Server\Service;
use OpenReceive\Shopware\OpenReceive\Runtime;
use OpenReceive\Shopware\Payment\PaymentMethods;
use OpenReceive\Shopware\Storefront\Controller\OpenReceiveController;
use OpenReceive\Storage\MetaStore;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Swap\SwapProvider;
use Shopware\Core\Framework\Context;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * Checks the install. Prints each code as set or unset, never the code.
 */
#[AsCommand(name: 'openreceive:doctor', description: 'Check the OpenReceive install: codes (set or unset), payment method, tables, checkout files and the wallet')]
final class DoctorCommand extends Command
{
    /**
     * @var list<string>
     */
    private array $lines = [];

    private bool $ok = true;

    public function __construct(
        private readonly Runtime $runtime,
        private readonly PaymentMethods $paymentMethods,
        private readonly string $publicDir,
    ) {
        parent::__construct();
    }

    protected function configure(): void
    {
        $this->addOption('no-wallet', null, InputOption::VALUE_NONE, 'Skip the wallet check (no network)');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $this->lines = [];
        $this->ok = true;
        $this->check('Plugin', static fn (): string => 'OpenReceivePayment ' . Runtime::VERSION);
        $this->check('Requirements', static function (): string {
            $missing = array_values(array_filter(['gmp', 'sodium', 'mbstring'], static fn (string $extension): bool => !extension_loaded($extension)));
            if (PHP_INT_SIZE < 8) {
                $missing[] = '64-bit PHP';
            }
            if ($missing !== []) {
                throw new \RuntimeException('missing ' . implode(', ', $missing) . '. The web server\'s PHP and the command-line PHP both need them.');
            }

            return '64-bit PHP ' . PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION . ' with GMP and sodium';
        });
        $env = null;
        $this->check('Codes', function () use (&$env): string {
            $env = $this->runtime->environment();
            foreach (['NWC_URI', 'LSC_URI_PRIMARY', 'LSC_URI_BACKUP'] as $name) {
                $this->lines[] = '  ' . $name . ': ' . (trim((string) ($env[$name] ?? '')) === '' ? 'unset' : 'set');
            }
            if (trim((string) ($env['NWC_URI'] ?? '')) === '') {
                throw new \RuntimeException('NWC_URI is not set. Save it in the plugin\'s configuration, or pipe it in: bin/console openreceive:configure --nwc-uri=- < /path/to/code-file');
            }

            return 'readable (sealed with this shop\'s APP_SECRET)';
        });
        $this->check('Payment method', function (): string {
            $context = Context::createCLIContext();
            if ($this->paymentMethods->id($context) === null) {
                throw new \RuntimeException('missing. Reinstall the plugin: bin/console plugin:install --activate --reinstall OpenReceivePayment');
            }
            $channels = $this->paymentMethods->salesChannelNames($context);

            return '"' . PaymentMethods::NAME . '" (' . PaymentMethods::TECHNICAL_NAME . '), '
                . ($this->paymentMethods->isActive($context) ? 'active' : 'inactive: it turns on when a wallet code is saved')
                . ', offered in ' . ($channels === [] ? 'no sales channel (add it under Sales Channels > Payment and shipping)' : implode(', ', $channels));
        });
        $this->check('Tables', function (): string {
            $connection = $this->runtime->repository()->connection();
            $attention = $connection->query(
                'SELECT reference FROM ' . PaymentsSchema::DEFAULT_TABLE . ' WHERE status = ? ORDER BY id LIMIT 50',
                ['attention'],
            );
            $this->lines[] = '  orders needing attention (first 50): ' . (implode(', ', array_column($attention, 'reference')) ?: 'none');
            $closed = $this->runtime->orders()->paidWhileClosed();
            $this->lines[] = '  orders paid while cancelled, moved to another method, or for another total: ' . ($closed === []
                ? 'none'
                : implode(', ', array_map(static fn (array $row): string => $row['number'] . ' (order ' . $row['state'] . ', payment ' . $row['transaction'] . ')', $closed)));

            return PaymentsSchema::DEFAULT_TABLE . ' and ' . PaymentsSchema::DEFAULT_META_TABLE . ', schema ' . PaymentsSchema::SCHEMA_VERSION;
        });
        $this->check('Checkout files', function (): string {
            $dir = rtrim($this->publicDir, '/') . '/' . OpenReceiveController::ASSET_DIR;
            if (!is_file($dir . 'openreceive-checkout.js') || !is_file($dir . 'openreceive-checkout.css')) {
                throw new \RuntimeException('missing from public/' . OpenReceiveController::ASSET_DIR . '. Run bin/console assets:install, or install the plugin\'s release package again.');
            }
            $manifest = is_file($dir . 'MANIFEST.json') ? json_decode((string) file_get_contents($dir . 'MANIFEST.json'), true) : null;

            return 'openreceive-checkout.js, version ' . (is_array($manifest) ? (string) ($manifest['version'] ?? 'unknown') : 'unknown');
        });
        $service = null;
        if ($input->getOption('no-wallet')) {
            $this->lines[] = 'Wallet preflight: skipped (--no-wallet)';
        } else {
            $this->check('Wallet preflight', function () use (&$service, &$env): string {
                $service = $this->runtime->service($env);
                Doctor::proveCodeAccepted($service->nwcClient());

                return 'passed (receive-only)';
            });
        }
        if ($service instanceof Service) {
            $this->check('Price feed', function () use ($service): string {
                $currencies = $this->runtime->currencies();
                $service->listRates(['currencies' => $currencies]);

                return 'available for ' . implode(', ', $currencies);
            });
            $unquoted = $this->runtime->unquotedCurrencies();
            if ($unquoted !== []) {
                $this->lines[] = 'Not quoted by the price feeds (OpenReceive is hidden in these): ' . implode(', ', $unquoted);
            }
            foreach ($service->swapProviders() as $provider) {
                $this->check('Swap provider ' . $provider->name(), static fn (): string => self::swapProviderStatus($provider));
            }
        } elseif (!$input->getOption('no-wallet')) {
            $this->lines[] = 'Price feed: not checked, because the wallet check failed';
        }
        $this->check('Reconcile', function (): string {
            $connection = $this->runtime->connection();
            $rows = $connection->query('SELECT value FROM ' . PaymentsSchema::DEFAULT_META_TABLE . ' WHERE `key` = ?', [MetaStore::RECONCILE_GATE_KEY]);
            $gate = json_decode((string) ($rows[0]['value'] ?? ''), true);
            $last = is_array($gate) ? (int) ($gate['finished_at'] ?? $gate['claimed_at'] ?? 0) : 0;
            $pending = (int) ($connection->query('SELECT COUNT(*) AS n FROM ' . PaymentsSchema::DEFAULT_TABLE . ' WHERE status = ?', ['pending'])[0]['n'] ?? 0);
            $task = $connection->query('SELECT status, last_execution_time FROM scheduled_task WHERE name = ?', ['openreceive.reconcile']);

            return 'on every checkout request, and from the scheduled task openreceive.reconcile every five minutes'
                . ' (' . (isset($task[0]) ? self::scheduledTaskStatus((string) $task[0]['status'], $task[0]['last_execution_time'] ?? null) : 'not registered yet: run bin/console scheduled-task:register') . ').'
                . ' Last wallet scan: ' . ($last > 0 ? gmdate('Y-m-d H:i', $last) . ' UTC' : 'none yet') . "; {$pending} payment(s) pending";
        });

        foreach ($this->lines as $line) {
            $output->writeln($line, OutputInterface::OUTPUT_RAW);
        }
        $output->writeln($this->ok ? 'OpenReceive is ready.' : 'OpenReceive is not ready: fix each FAILED line above.');

        return $this->ok ? Command::SUCCESS : Command::FAILURE;
    }

    /**
     * The scheduled task's state in words. A task that has not run yet is the
     * normal state of a new install, so the line says when its first run is
     * due and what runs it; "last run never" beside "OpenReceive is ready."
     * read as a failure.
     */
    public static function scheduledTaskStatus(string $status, mixed $lastRun): string
    {
        if ($lastRun !== null && $lastRun !== '') {
            return 'status ' . $status . ', last run ' . (string) $lastRun . ' UTC';
        }

        return 'status ' . $status . ', not run yet: the first run comes within five minutes once Shopware\'s'
            . ' scheduled tasks run (the admin worker, or bin/console scheduled-task:run with bin/console messenger:consume)';
    }

    private function check(string $name, callable $probe): void
    {
        try {
            $this->lines[] = $name . ': ' . $probe();
        } catch (\Throwable $error) {
            $this->ok = false;
            $this->lines[] = $name . ': FAILED - ' . $this->runtime->errorMessage($error);
        }
    }

    /**
     * A set code proves nothing about the provider, so ask it for the catalog checkout offers.
     */
    private static function swapProviderStatus(SwapProvider $provider): string
    {
        $catalog = $provider->payInAssetCatalog();
        $offered = array_filter($catalog, static fn (array $row): bool => ($row['available'] ?? true) !== false);
        if ($offered === []) {
            throw new \RuntimeException('answered with no available assets, so checkout offers no swaps through it.');
        }

        return sprintf('answered, %d of %d assets available', count($offered), count($catalog));
    }
}
