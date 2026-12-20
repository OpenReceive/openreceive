<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart\Commands;

use OpenReceive\Server\Doctor as CoreDoctor;
use OpenReceive\Server\Service;
use OpenReceive\Storage\MetaStore;
use OpenReceive\Swap\SwapProvider;
use OpenReceiveLiteCart\PassStatus;
use OpenReceiveLiteCart\Requirements;
use OpenReceiveLiteCart\Runtime;

/**
 * `cli.php doctor`: the install state in one command. The module, the PHP
 * requirements, the shop's address, each code as set or unset (never its
 * value), the order statuses, the payment option, the tables, the checkout
 * files, the wallet, the price feed, each swap provider, and the passes over
 * waiting payments. Exits 1 when a check fails.
 */
final class Doctor
{
    /** @var list<string> */
    private array $lines = [];

    private bool $ok = true;

    public function run(): int
    {
        $module = Runtime::module(Runtime::MODULE);
        $this->check('Module', static function () use ($module): string {
            if ($module === null) {
                throw new \RuntimeException('not installed. Install it: php ext/openreceive/cli.php install');
            }
            if ($module['status'] !== 1) {
                throw new \RuntimeException('installed but disabled. Enable it under Modules > Payment Modules in the admin panel.');
            }
            return 'installed and enabled, version ' . Runtime::VERSION . ', on LiteCart ' . PLATFORM_VERSION;
        });
        $this->check('Requirements', static function (): string {
            $missing = Requirements::missing();
            if ($missing !== []) {
                throw new \RuntimeException('missing ' . implode(', ', $missing) . '. The web server\'s PHP and the command-line PHP both need them.');
            }
            return '64-bit PHP ' . PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION . ' with GMP, sodium and mysqli';
        });
        $env = null;
        $this->check('Codes', function () use (&$env): string {
            $env = Runtime::environment();
            foreach (Runtime::SECRET_KEYS as $name) {
                $this->lines[] = '  ' . $name . ': ' . ($env[$name] === '' ? 'unset' : 'set');
            }
            if ($env['NWC_URI'] === '') {
                throw new \RuntimeException('NWC_URI is not set. Save it on the module\'s settings page, or pipe it in: php ext/openreceive/cli.php configure --nwc-uri=- < /path/to/code-file');
            }
            return 'readable';
        });
        if ($module === null) {
            return $this->report();
        }
        $url = Runtime::shopFile()->url();
        $this->lines[] = 'Shop address: ' . ($url !== '' ? $url : 'not known yet. Saving the module\'s settings in the admin panel sets it, and so does php ext/openreceive/cli.php install --url=https://shop.example/');
        $this->check('Order statuses', static function (): string {
            $awaiting = Runtime::awaitingStatus();
            if ($awaiting === 0) {
                throw new \RuntimeException('"' . Runtime::AWAITING_NAME . '" is missing. Make it again: php ext/openreceive/cli.php install');
            }
            $paid = Runtime::paidStatus();
            return '"' . Runtime::statusName($awaiting) . '" (id ' . $awaiting . ') until a payment settles, then "' . Runtime::statusName($paid) . '" (id ' . $paid . ')';
        });
        $this->check('Payment option', static fn (): string => '"' . Runtime::paymentName() . '"' . (Runtime::ready() ? '' : ' (hidden until a wallet code is saved)')
            . ', for carts in ' . implode(', ', Runtime::currencies()));
        $this->check('Tables', function (): string {
            $attention = Runtime::repository()->connection()->query('SELECT reference FROM ' . Runtime::table() . ' WHERE status = ? ORDER BY id LIMIT 50', ['attention']);
            $this->lines[] = '  orders needing attention (first 50): ' . (implode(', ', array_column($attention, 'reference')) ?: 'none');
            // Its Lightning invoice and a swap the customer had also started: the engine keeps the second, and the order keeps the first.
            $twice = Runtime::repository()->connection()->query('SELECT DISTINCT reference FROM ' . Runtime::table() . ' WHERE status = ? AND status_reason = ? ORDER BY reference LIMIT 50', ['settled', 'duplicate_settlement']);
            if ($twice !== []) {
                $this->lines[] = '  orders paid more than once (first 50), whose customer may be owed a refund: ' . implode(', ', array_column($twice, 'reference'));
            }
            return Runtime::table() . ' and ' . Runtime::metaTable();
        });
        $this->check('Checkout files', static function (): string {
            $assets = dirname(__DIR__, 2) . '/assets';
            if (!is_file($assets . '/openreceive-checkout.js') || !is_file($assets . '/openreceive-checkout.css')) {
                throw new \RuntimeException('missing from ext/openreceive/assets. Upload the whole release ZIP again.');
            }
            $manifest = json_decode((string) @file_get_contents($assets . '/MANIFEST.json'), true);
            return 'ext/openreceive/assets/openreceive-checkout.js, version ' . (is_array($manifest) ? ($manifest['version'] ?? 'unknown') : 'unknown');
        });
        $service = null;
        $this->check('Wallet preflight', static function () use (&$service, &$env): string {
            $service = Runtime::service($env);
            CoreDoctor::proveCodeAccepted($service->nwcClient());
            return 'passed (receive-only)';
        });
        if ($service instanceof Service) {
            $this->check('Price feed', static function () use ($service): string {
                $currencies = Runtime::currencies();
                $service->listRates(['currencies' => $currencies]);
                return 'available for ' . implode(', ', $currencies);
            });
            $unquoted = Runtime::unquotedCurrencies();
            if ($unquoted !== []) {
                $this->lines[] = 'Not quoted by the price feeds (OpenReceive is hidden in these): ' . implode(', ', $unquoted);
            }
            foreach ($service->swapProviders() as $provider) {
                $this->check('Swap provider ' . $provider->name(), static fn (): string => self::swapProviderStatus($provider));
            }
        } else {
            $this->lines[] = 'Price feed: not checked, because the wallet check failed';
        }
        $this->check('Reconcile', static function () use ($url): string {
            $job = Runtime::module(Runtime::JOB);
            if ($job === null) {
                throw new \RuntimeException('LiteCart does not have the OpenReceive job. Add it again: php ext/openreceive/cli.php install');
            }
            if ($job['status'] !== 1) {
                throw new \RuntimeException('the OpenReceive job is disabled. Enable it under Modules > Job Modules in the admin panel.');
            }
            $rows = Runtime::connection()->query('SELECT value FROM ' . Runtime::metaTable() . ' WHERE `key` = ?', [MetaStore::RECONCILE_GATE_KEY]);
            $gate = json_decode((string) ($rows[0]['value'] ?? ''), true);
            $last = is_array($gate) ? (int) ($gate['finished_at'] ?? $gate['claimed_at'] ?? 0) : 0;
            $pending = (int) (Runtime::connection()->query('SELECT COUNT(*) AS n FROM ' . Runtime::table() . ' WHERE status = ?', ['pending'])[0]['n'] ?? 0);
            return 'on every checkout request, and from LiteCart\'s jobs when somebody opens a page of the shop, at most once an hour. Last wallet scan: '
                . ($last > 0 ? gmdate('Y-m-d H:i', $last) . ' UTC' : 'none yet') . "; {$pending} payment(s) pending"
                . '. Last pass: ' . PassStatus::describe(Runtime::lastPass(), time())
                . '. For a pass every five minutes whoever visits, add LiteCart\'s cron line: ' . PassStatus::cronLine($url);
        });

        return $this->report();
    }

    private function report(): int
    {
        echo implode("\n", $this->lines), "\n";
        echo $this->ok ? 'OpenReceive is ready.' : 'OpenReceive is not ready: fix each FAILED line above.', "\n";
        return $this->ok ? 0 : 1;
    }

    private function check(string $name, callable $probe): void
    {
        try {
            $this->lines[] = $name . ': ' . $probe();
        } catch (\Throwable $error) {
            $this->ok = false;
            $this->lines[] = $name . ': FAILED — ' . Runtime::errorMessage($error);
        }
    }

    /** A set code proves nothing about the provider, so ask it for the catalog checkout offers. */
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
