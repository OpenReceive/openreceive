<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

use Grav\Common\Data\Data;
use Grav\Common\Grav;
use Grav\Common\Page\Interfaces\PageInterface;
use Grav\Common\User\Interfaces\UserInterface;
use OpenReceive\Nwc\Errors;
use OpenReceive\Rates\Rates;
use OpenReceive\Server\Engine;
use OpenReceive\Server\Service;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\PdoConnection;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Swap\LscUri;

/**
 * Everything the plugin wires into Grav: the codes in its settings, one
 * SQLite file in user/data, the folder of paid files and the engine itself.
 */
final class Runtime
{
    public const VERSION = '0.6.19';

    /** The path the plugin's routes live under, from the site's root. */
    public const PREFIX = '/openreceive';

    /** Settings that hold a code, and the engine's names for them. */
    public const SECRET_KEYS = ['nwc_uri' => 'NWC_URI', 'lsc_uri_primary' => 'LSC_URI_PRIMARY'];

    private static ?PdoConnection $connection = null;

    private static ?Engine $engine = null;

    private static function setting(string $name): string
    {
        $value = Grav::instance()['config']->get('plugins.openreceive.' . $name);
        return is_scalar($value) ? trim((string) $value) : '';
    }

    /**
     * The engine's environment: the process environment (a container's, or
     * Grav's .env file), with the codes saved in the plugin's settings first.
     *
     * @return array<string, mixed>
     */
    public static function environment(): array
    {
        $env = Service::processEnvironment();
        foreach (self::SECRET_KEYS as $key => $name) {
            $env[$name] = self::setting($key) ?: trim((string) ($env[$name] ?? ''));
        }
        return $env;
    }

    /** The currency of a price whose tag names none. */
    public static function currency(): string
    {
        return strtoupper(self::setting('currency')) ?: 'USD';
    }

    /**
     * A page's offers, as the page has them now.
     *
     * @return list<Offer>
     */
    public static function offers(PageInterface $page): array
    {
        return Offers::parse((string) $page->rawMarkdown(), self::route($page), self::currency());
    }

    /** A page as its offers and orders name it: the route its folders give it, the same in every language. */
    public static function route(PageInterface $page): string
    {
        return (string) $page->rawRoute();
    }

    /** A published page by that name that this visitor may read, with the offers it has now; null when there is none. */
    public static function page(string $route): ?PageInterface
    {
        $page = $route === '' ? null : Grav::instance()['pages']->find($route, true);
        return $page instanceof PageInterface && $page->published() && self::route($page) === $route && self::mayRead($page) ? $page : null;
    }

    /**
     * Whether this visitor may read the page by the site's own access rules:
     * the Login plugin's `access:` in a page's header, or in a parent's when
     * the site has parent_acl on. Login applies them once Grav has routed a
     * page; the plugin's routes answer before that, so they ask Login
     * themselves. A page a visitor may not open sells and opens nothing to
     * them. A site without Login has no such rules.
     */
    public static function mayRead(PageInterface $page): bool
    {
        $grav = Grav::instance();
        $login = $grav['login'] ?? null;
        $user = $grav['user'] ?? null;
        if (!is_object($login) || !method_exists($login, 'isUserAuthorizedForPage') || !$user instanceof UserInterface) {
            return true;
        }
        // Login's settings with the page's own `login:` header over them, as Login reads them for a page.
        $header = $page->header();
        $own = is_object($header) ? ($header->login ?? null) : null;
        $config = new Data(array_merge((array) $grav['config']->get('plugins.login', []), is_array($own) ? $own : []));
        return (bool) $login->isUserAuthorizedForPage($user, $page, $config);
    }

    /**
     * Where paid files are. The default is in user/config because that is the
     * one folder of a Grav site whose every file both Grav's .htaccess and its
     * nginx.conf refuse to serve: PDFs, audio and images in user/data or beside
     * a page are public.
     */
    public static function filesFolder(): string
    {
        $folder = self::setting('files') ?: 'user://config/openreceive/files';
        if (str_contains($folder, '://')) {
            $folder = (string) Grav::instance()['locator']->findResource($folder, true, true);
        }
        return rtrim(str_starts_with($folder, '/') || preg_match('~\A[A-Za-z]:[\\\\/]~', $folder) ? $folder : GRAV_ROOT . '/' . $folder, '/\\');
    }

    /** A paid file's path, or null when the folder has no such file. */
    public static function file(string $name): ?string
    {
        $path = self::filesFolder() . '/' . $name;
        return $name !== '' && basename($name) === $name && !str_starts_with($name, '.') && is_file($path) && is_readable($path) ? $path : null;
    }

    /** The SQLite file with the orders and the payments. Grav's .htaccess and nginx.conf refuse to serve it. */
    public static function databasePath(): string
    {
        return Grav::instance()['locator']->findResource('user://data', true, true) . '/openreceive/openreceive.sqlite';
    }

    /** The database, with its tables made on first use. */
    public static function connection(): PdoConnection
    {
        if (self::$connection !== null) {
            return self::$connection;
        }
        $path = self::databasePath();
        $folder = dirname($path);
        if (!is_dir($folder) && !@mkdir($folder, 0770, true) && !is_dir($folder)) {
            throw new \RuntimeException("The folder {$folder} could not be made. The web server's user needs to write to user/data.");
        }
        if (!is_file($folder . '/.htaccess')) {
            // Grav's own rules already refuse this folder; this holds for an Apache site that changed them.
            @file_put_contents($folder . '/.htaccess', "Require all denied\n");
        }
        $connection = PdoConnection::fromDsn('sqlite:' . $path);
        $repository = new SqlPaymentRepository($connection);
        try {
            $current = $repository->meta()->storedSchemaVersion() === PaymentsSchema::SCHEMA_VERSION;
        } catch (\PDOException) {
            $current = false;
        }
        if (!$current) {
            // The orders first: the engine's version row says that every table is there.
            (new Orders($connection))->migrate();
            PaymentsSchema::migrate($connection);
        }
        return self::$connection = $connection;
    }

    public static function orders(): Orders
    {
        return new Orders(self::connection());
    }

    /** @param array<string, mixed>|null $env */
    public static function service(?array $env = null): Service
    {
        return Service::fromEnvironment($env ?? self::environment(), self::priceCurrencies(self::currency()), logger: new Logger());
    }

    /**
     * The currencies a price may be in. A tag names its own
     * (currency="EUR"), whatever the site's is, so it is every currency the
     * price feeds quote, the site's own first. A price in sats needs no quote.
     *
     * @return list<string>
     */
    public static function priceCurrencies(string $own): array
    {
        $quoted = explode(',', strtoupper(Rates::PRICE_FEED_VS_CURRENCIES));
        $own = strtoupper(trim($own));
        return array_values(array_unique(in_array($own, $quoted, true) ? [$own, ...$quoted] : $quoted));
    }

    /** Whether a wallet code is saved. */
    public static function ready(): bool
    {
        return self::environment()['NWC_URI'] !== '';
    }

    public static function engine(): Engine
    {
        return self::$engine ??= new Engine(
            new Host(),
            new SqlPaymentRepository(self::connection()),
            self::service(),
            clientIp: static fn (): ?string => PHP_SAPI === 'cli' ? '127.0.0.1' : Grav::instance()['uri']->ip(),
            logger: new Logger(),
            prefix: self::PREFIX,
        );
    }

    /** One pass over the waiting payments. Before a wallet code is saved there is nothing to look for. */
    public static function reconcile(): void
    {
        if (self::ready()) {
            self::engine()->maybeReconcile();
        }
    }

    /**
     * Throws unless this wallet code answers as receive-only. A settings
     * form that carries the swap code too passes it, so the wallet is asked
     * beside the swap code about to be saved, not the one it replaces.
     */
    public static function checkWalletCode(string $code, ?string $swapCode = null): void
    {
        $env = self::environment();
        if ($swapCode !== null) {
            $env['LSC_URI_PRIMARY'] = trim($swapCode) ?: trim((string) (Service::processEnvironment()['LSC_URI_PRIMARY'] ?? ''));
        }
        Service::fromEnvironment(['NWC_URI' => $code] + $env, self::priceCurrencies(self::currency()), walletInfoCacheSeconds: 0);
    }

    /**
     * Throws unless this reads as a swap code. One that does not would take
     * every checkout down with it, Lightning too. The reason never holds the code.
     */
    public static function checkSwapCode(string $code): void
    {
        LscUri::parse($code);
    }

    /** An error's message with every saved code removed, safe for a log line, a terminal or the admin. */
    public static function errorMessage(\Throwable $error, string ...$codes): string
    {
        $message = $error->getMessage();
        $env = self::environment();
        foreach ([...$codes, ...array_map(static fn (string $name): string => (string) $env[$name], array_values(self::SECRET_KEYS))] as $code) {
            if (strlen($code) > 4) {
                $message = str_replace($code, '[REDACTED]', $message);
            }
        }
        return Errors::redactErrorText($message);
    }
}
