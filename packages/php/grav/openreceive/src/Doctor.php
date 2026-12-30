<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

use Grav\Common\Grav;
use OpenReceive\Server\Doctor as CoreDoctor;
use OpenReceive\Server\Service;
use OpenReceive\Storage\MetaStore;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Swap\SwapProvider;

/**
 * `bin/plugin openreceive doctor`: the install state in one command, with each
 * code as set or unset and never its value.
 */
final class Doctor
{
    /** @var list<string> */
    private array $lines = [];

    private bool $ok = true;

    /** @return array{ok: bool, lines: list<string>} */
    public function run(): array
    {
        $this->check('Plugin', static fn (): string => 'enabled, version ' . Runtime::VERSION . ', on Grav ' . GRAV_VERSION);
        $this->check('Requirements', static function (): string {
            $missing = Requirements::missing();
            if ($missing !== []) {
                throw new \RuntimeException('missing ' . implode(', ', $missing) . '. The web server\'s PHP and the command-line PHP both need them.');
            }
            return '64-bit PHP ' . PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION . ' with GMP, sodium and SQLite';
        });
        $this->check('Codes', function (): string {
            $env = Runtime::environment();
            foreach (Runtime::SECRET_KEYS as $name) {
                $this->lines[] = '  ' . $name . ': ' . ($env[$name] === '' ? 'unset' : 'set');
            }
            if ($env['NWC_URI'] === '') {
                throw new \RuntimeException('no wallet code. Save it in the admin under Plugins > OpenReceive, or pipe it in: bin/plugin openreceive configure --nwc-uri=- < /path/to/code-file');
            }
            return 'readable';
        });
        $this->check('Orders', static function (): string {
            $path = Runtime::databasePath();
            $counts = array_column(Runtime::connection()->query('SELECT status, COUNT(*) AS n FROM openreceive_orders GROUP BY status'), 'n', 'status');
            $owner = fileowner($path);
            if ($owner !== fileowner(dirname($path, 2))) {
                throw new \RuntimeException("{$path} belongs to another user than the folder it is in, so the web server may not be able to write to it. Run bin/plugin as the web server's user, and give it the file.");
            }
            return $path . ', ' . (int) ($counts[Orders::PAID] ?? 0) . ' paid, ' . (int) ($counts[Orders::AWAITING] ?? 0) . ' not paid';
        });
        $this->check('Tags', function (): string {
            $sold = 0;
            $problems = [];
            foreach (Grav::instance()['pages']->instances() as $page) {
                if (stripos((string) $page->rawMarkdown(), '[openreceive') === false) {
                    continue;
                }
                foreach (Runtime::offers($page) as $offer) {
                    $problem = $offer->problem ?: ($offer->kind === Offer::FILE && Runtime::file($offer->file) === null ? "the file {$offer->file} is not in " . Runtime::filesFolder() : '');
                    if ($problem !== '') {
                        $problems[] = Runtime::route($page) . ': ' . $problem;
                    } else {
                        $sold++;
                        $this->lines[] = '  ' . Runtime::route($page) . ': ' . $offer->kind . ' "' . ($offer->name ?: 'no name') . '" for ' . $offer->priceText();
                    }
                }
            }
            if ($problems !== []) {
                throw new \RuntimeException(implode('; ', $problems));
            }
            return $sold === 0 ? 'none on the site yet' : $sold . ' on the site\'s pages';
        });
        $this->check('Checkout files', static function (): string {
            $assets = dirname(__DIR__) . '/assets';
            $manifest = json_decode((string) @file_get_contents($assets . '/MANIFEST.json'), true);
            if (!is_file($assets . '/openreceive-checkout.js') || !is_array($manifest)) {
                throw new \RuntimeException('missing from user/plugins/openreceive/assets. Install the whole release again.');
            }
            return 'version ' . ($manifest['version'] ?? 'unknown');
        });
        $service = null;
        $this->check('Wallet preflight', static function () use (&$service): string {
            $service = Runtime::service();
            CoreDoctor::proveCodeAccepted($service->nwcClient());
            return 'passed (receive-only)';
        });
        if ($service instanceof Service) {
            $this->check('Price feed', static function () use ($service): string {
                // The site's own currency, or the first quoted one for a site that prices in sats.
                $currency = Runtime::priceCurrencies(Runtime::currency())[0];
                $service->listRates(['currencies' => [$currency]]);
                return 'available for ' . $currency;
            });
            foreach ($service->swapProviders() as $provider) {
                $this->check('Swap provider ' . $provider->name(), static fn (): string => self::swapProviderStatus($provider));
            }
        } else {
            $this->lines[] = 'Price feed: not checked, because the wallet check failed';
        }
        $this->check('Waiting payments', static function (): string {
            $db = Runtime::connection();
            $rows = $db->query('SELECT value FROM ' . PaymentsSchema::DEFAULT_META_TABLE . ' WHERE key = ?', [MetaStore::RECONCILE_GATE_KEY]);
            $gate = json_decode((string) ($rows[0]['value'] ?? ''), true);
            $last = is_array($gate) ? (int) ($gate['finished_at'] ?? $gate['claimed_at'] ?? 0) : 0;
            $pending = (int) ($db->query('SELECT COUNT(*) AS n FROM ' . PaymentsSchema::DEFAULT_TABLE . ' WHERE status = ?', ['pending'])[0]['n'] ?? 0);
            $attention = array_column($db->query('SELECT reference FROM ' . PaymentsSchema::DEFAULT_TABLE . ' WHERE status = ? ORDER BY id LIMIT 50', ['attention']), 'reference');
            return $pending . ', last looked for ' . ($last > 0 ? gmdate('Y-m-d H:i', $last) . ' UTC' : 'never') . '. Looked for whenever a checkout is open, and every five minutes once Grav\'s scheduler has its cron line: '
                . '* * * * * ' . Grav::instance()['scheduler']->getSchedulerCommand() . '. Orders needing attention: ' . (implode(', ', $attention) ?: 'none');
        });
        return ['ok' => $this->ok, 'lines' => $this->lines];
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
