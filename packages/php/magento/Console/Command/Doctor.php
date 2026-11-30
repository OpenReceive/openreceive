<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Console\Command;

use Magento\Framework\App\Config\ScopeConfigInterface;
use Magento\Framework\App\ResourceConnection;
use Magento\Framework\Module\Dir;
use OpenReceive\Magento\Vendor\OpenReceive\Server\Doctor as CoreDoctor;
use OpenReceive\Magento\Vendor\OpenReceive\Server\Service;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\MetaStore;
use OpenReceive\Magento\Vendor\OpenReceive\Swap\SwapProvider;
use OpenReceive\Payment\Model\Completion;
use OpenReceive\Payment\Model\CronStatus;
use OpenReceive\Payment\Model\Requirements;
use OpenReceive\Payment\Model\Runtime;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * `bin/magento openreceive:doctor`: the install in one command. The PHP
 * requirements, each code as set or unset (never its value), the payment
 * method, the tables, the checkout files, the wallet, the price feed, each
 * swap provider, the last reconcile pass and Magento's cron. Exits 1 when a
 * check fails.
 */
class Doctor extends Command
{
    /** @var Runtime */
    private Runtime $runtime;

    /** @var ScopeConfigInterface */
    private ScopeConfigInterface $config;

    /** @var ResourceConnection */
    private ResourceConnection $resource;

    /** @var Dir */
    private Dir $moduleDir;

    /** @var list<string> */
    private array $lines = [];

    /** @var bool */
    private bool $ok = true;

    /**
     * @param Runtime $runtime
     * @param ScopeConfigInterface $config
     * @param ResourceConnection $resource
     * @param Dir $moduleDir
     */
    public function __construct(Runtime $runtime, ScopeConfigInterface $config, ResourceConnection $resource, Dir $moduleDir)
    {
        $this->runtime = $runtime;
        $this->config = $config;
        $this->resource = $resource;
        $this->moduleDir = $moduleDir;
        parent::__construct();
    }

    /**
     * @inheritDoc
     */
    protected function configure(): void
    {
        $this->setName('openreceive:doctor');
        $this->setDescription('Check OpenReceive\'s install: codes (set or unset only), method, tables, wallet, prices, swaps, reconcile, cron');
    }

    /**
     * @inheritDoc
     */
    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $this->lines = [];
        $this->ok = true;
        $this->check('Module', static fn (): string => 'OpenReceive_Payment ' . Runtime::VERSION);
        $this->check('Requirements', static function (): string {
            $missing = Requirements::missing();
            if ($missing !== []) {
                throw new \RuntimeException('missing ' . implode(', ', $missing) . '. The web server\'s PHP and the command-line PHP both need them.');
            }
            return '64-bit PHP ' . PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION . ' with GMP and sodium';
        });
        $env = null;
        $this->check('Codes', function () use (&$env): string {
            $env = $this->runtime->environment();
            foreach (Runtime::SECRET_KEYS as $name) {
                $this->lines[] = '  ' . $name . ': ' . ($env[$name] === '' ? 'unset' : 'set');
            }
            if ($env['NWC_URI'] === '') {
                throw new \RuntimeException(
                    'NWC_URI is not set. Save it under Stores > Configuration > Sales > Payment Methods, or pipe it in: bin/magento openreceive:configure --nwc-uri=- < /path/to/code-file'
                );
            }
            return 'readable';
        });
        $this->check('Payment method', function (): string {
            $active = $this->config->isSetFlag(Runtime::ACTIVE_PATH);
            return '"' . $this->runtime->title() . '" (payment/openreceive), '
                . ($active ? 'enabled' : 'disabled at the default scope: enable it in the settings or with openreceive:configure')
                . ($this->runtime->ready() ? '' : ', hidden at checkout until a wallet code is saved');
        });
        $this->check('Tables', function (): string {
            $repository = $this->runtime->repository();
            $attention = $repository->connection()->query(
                'SELECT reference FROM ' . $this->runtime->table() . ' WHERE status = ? ORDER BY id LIMIT 50',
                ['attention']
            );
            $this->lines[] = '  orders needing attention (first 50): ' . (implode(', ', array_column($attention, 'reference')) ?: 'none');
            $closed = Completion::paidWhileClosed($repository->connection(), $this->resource->getTableName('sales_order'), $this->runtime->table());
            $this->lines[] = '  orders paid while canceled, on hold or closed: ' . ($closed === []
                ? 'none'
                : implode(', ', array_map(static fn (array $row): string => '#' . $row['increment_id'] . ' (' . $row['state'] . ')', $closed)));
            return $this->runtime->table() . ' and ' . $this->runtime->metaTable();
        });
        $this->check('Checkout files', function (): string {
            $files = $this->moduleDir->getDir('OpenReceive_Payment', Dir::MODULE_VIEW_DIR) . '/frontend/web/checkout';
            if (!is_file($files . '/openreceive-checkout.js') || !is_file($files . '/openreceive-checkout.css')) {
                throw new \RuntimeException('missing from view/frontend/web/checkout. Install the module\'s release package again.');
            }
            $manifest = json_decode((string) file_get_contents($files . '/MANIFEST.json'), true);
            return 'openreceive-checkout.js, version ' . (is_array($manifest) ? ($manifest['version'] ?? 'unknown') : 'unknown');
        });
        $service = null;
        $this->check('Wallet preflight', function () use (&$service, &$env): string {
            $service = $this->runtime->service($env);
            CoreDoctor::proveCodeAccepted($service->nwcClient());
            return 'passed (receive-only)';
        });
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
        } else {
            $this->lines[] = 'Price feed: not checked, because the wallet check failed';
        }
        $this->check('Reconcile', function (): string {
            $connection = $this->runtime->connection();
            $rows = $connection->query('SELECT value FROM ' . $this->runtime->metaTable() . ' WHERE `key` = ?', [MetaStore::RECONCILE_GATE_KEY]);
            $gate = json_decode((string) ($rows[0]['value'] ?? ''), true);
            $last = is_array($gate) ? (int) ($gate['finished_at'] ?? $gate['claimed_at'] ?? 0) : 0;
            $pending = (int) ($connection->query('SELECT COUNT(*) AS n FROM ' . $this->runtime->table() . ' WHERE status = ?', ['pending'])[0]['n'] ?? 0);
            return 'on every checkout request, and from Magento\'s cron every minute. Last wallet scan: '
                . ($last > 0 ? gmdate('Y-m-d H:i', $last) . ' UTC' : 'none yet') . "; {$pending} payment(s) pending"
                . '. Last cron run: ' . CronStatus::describe($this->runtime->lastCronRun(), time());
        });

        foreach ($this->lines as $line) {
            $output->writeln($line);
        }
        $output->writeln($this->ok ? 'OpenReceive is ready.' : 'OpenReceive is not ready: fix each FAILED line above.');
        return $this->ok ? Command::SUCCESS : Command::FAILURE;
    }

    /**
     * Runs one check and records its line.
     *
     * @param string $name
     * @param callable $probe
     * @return void
     */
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
     *
     * @param SwapProvider $provider
     * @return string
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
