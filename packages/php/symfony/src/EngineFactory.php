<?php

declare(strict_types=1);

namespace OpenReceive\Symfony;

use OpenReceive\ConfigurationError;
use OpenReceive\Host;
use OpenReceive\Http\HttpTransport;
use OpenReceive\Http\Psr18Transport;
use OpenReceive\Http\StreamTransport;
use OpenReceive\Kernel;
use OpenReceive\Nwc\NostrPhpNwcReceiveClient;
use OpenReceive\Nwc\NwcUriParseError;
use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Rates\PriceProvider;
use OpenReceive\Server\Engine;
use OpenReceive\Server\Service;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Swap\SwapProvider;
use OpenReceive\Symfony\Cache\PoolSharedCache;
use OpenReceive\Symfony\Storage\DbalConnection;
use OpenReceive\Symfony\Wallet\CachedWalletInfo;
use Psr\Cache\CacheItemPoolInterface;
use Psr\Container\ContainerInterface;
use Psr\Log\LoggerInterface;
use Psr\Log\NullLogger;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Contracts\Service\ResetInterface;

/**
 * Builds the engine lazily, once per request or command: the Host from your service, the
 * repository over the configured DBAL connection, the Service (wallet from
 * NWC_URI unless a client service is set), the routes' prefix. Nothing here
 * runs until an OpenReceive route, command or the production boot check asks,
 * so `cache:clear` and `doctrine:migrations:migrate` need no wallet code.
 *
 * A kernel that lives on between requests (FrankenPHP's worker mode,
 * RoadRunner, a Messenger worker) keeps its services. This one is tagged
 * `kernel.reset`, so Symfony makes it forget the engine between two requests
 * and after each message: the next one builds it from the codes the runtime
 * settings hold then, as a new PHP-FPM request would.
 *
 * Seams a host (or a test) may define as services, read through the locator:
 *   openreceive.wallet_client   a ReceiveNwcClient (replaces NWC_URI)
 *   openreceive.price_provider  a PriceProvider (StaticPriceProvider in tests)
 *   openreceive.runtime_settings  a RuntimeSettings: codes and currencies from the app's own data
 *   services tagged openreceive.swap_provider (replace the LSC_URI_* auto-build)
 */
final class EngineFactory implements ResetInterface
{
    private ?Service $service = null;
    private ?Engine $engine = null;

    /**
     * @param array<string, mixed> $config the processed `openreceive` config
     * @param iterable<SwapProvider> $swapProviders
     */
    public function __construct(
        private readonly array $config,
        private readonly ContainerInterface $locator,
        private readonly iterable $swapProviders = [],
    ) {
    }

    /** Forgets the engine and its service; the next call builds them again. */
    public function reset(): void
    {
        $this->service = null;
        $this->engine = null;
    }

    public function host(): Host
    {
        $host = $this->locator->get('host');
        if (!$host instanceof Host) {
            throw new ConfigurationError(get_debug_type($host) . ' must implement OpenReceive\\Host.');
        }
        return $host;
    }

    public function connection(): DbalConnection
    {
        $connection = $this->locator->get('connection');
        \assert($connection instanceof DbalConnection);
        return $connection;
    }

    public function prefix(): string
    {
        return '/' . trim((string) ($this->config['route_prefix'] ?? 'openreceive'), '/');
    }

    /**
     * The environment the engine reads: the process environment, the bundle
     * config's codes over it, and then the app's runtime settings, if any.
     *
     * @return array<string, mixed>
     */
    public function environment(): array
    {
        $env = self::engineEnvironment($this->config);
        return $this->runtimeSettings()?->environment($env) ?? $env;
    }

    /** @return list<string> */
    public function priceCurrencies(): array
    {
        $configured = array_values(array_map('strval', (array) ($this->config['price_currencies'] ?? ['USD'])));
        $currencies = $this->runtimeSettings()?->priceCurrencies($configured) ?? $configured;
        return array_values(array_unique(array_map(static fn (string $code): string => strtoupper(trim($code)), $currencies)));
    }

    public function engine(): Engine
    {
        return $this->engine ??= new Engine(
            $this->host(),
            new SqlPaymentRepository($this->connection()),
            $this->service(),
            $this->config['opportunistic_reconcile'] ?? true,
            $this->config['rate_limiting'] ?? false,
            null,
            // The Symfony request reaches the extractor, so the framework's
            // trusted_proxies setting decides who the payer is.
            static fn (mixed $request): ?string => $request instanceof Request ? $request->getClientIp() : Engine::defaultClientIp($request),
            $this->logger(),
            $this->prefix(),
        );
    }

    /** The Service, and with it the receive-only wallet preflight, which throws on a missing, dead or spend-capable wallet. */
    public function service(): Service
    {
        if ($this->service !== null) {
            return $this->service;
        }
        $env = $this->environment();
        $currencies = $this->priceCurrencies();
        $priceProvider = $this->optional('price_provider', PriceProvider::class);
        $swapProviders = [];
        foreach ($this->swapProviders as $provider) {
            $swapProviders[] = $provider;
        }
        $logger = $this->logger();
        $client = $this->optional('wallet_client', ReceiveNwcClient::class) ?? $this->clientFromEnvironment($env, $logger);
        $pool = $this->cachePool();
        return $this->service = new Service(
            $client,
            $priceProvider,
            $swapProviders === [] ? null : $swapProviders,
            $currencies,
            null,
            (bool) ($this->config['allow_spend_capable_wallet'] ?? false),
            $env,
            $logger,
            self::httpTransport(),
            $pool === null ? null : new PoolSharedCache($pool),
        );
    }

    /**
     * The environment the engine reads: the process environment (Symfony's
     * Dotenv fills $_ENV from .env and .env.local), with any code set in the
     * bundle config laid over it.
     *
     * @param array<string, mixed> $config
     * @return array<string, mixed>
     */
    public static function engineEnvironment(array $config): array
    {
        $env = Service::processEnvironment();
        foreach (['nwc_uri' => 'NWC_URI', 'lsc_uri_primary' => 'LSC_URI_PRIMARY', 'lsc_uri_backup' => 'LSC_URI_BACKUP'] as $key => $name) {
            $value = $config[$key] ?? null;
            if (is_string($value) && trim($value) !== '') {
                $env[$name] = $value;
            }
        }
        return $env;
    }

    /**
     * @param array<string, mixed> $env
     */
    private function clientFromEnvironment(array $env, LoggerInterface $logger): ReceiveNwcClient
    {
        $connection = trim((string) ($env['NWC_URI'] ?? ''));
        if ($connection === '') {
            throw new ConfigurationError(
                "OpenReceive needs a receive-only NWC code to receive payments.\n"
                . "Set NWC_URI in .env.local to your receive-only Nostr Wallet Connect connection string.\n"
                . 'Get one here: ' . Kernel::NWC_CODE_HELP_URL
            );
        }
        try {
            $client = new NostrPhpNwcReceiveClient($connection, $logger);
        } catch (NwcUriParseError $e) {
            throw new ConfigurationError(
                "NWC_URI is set, but it is not a valid NWC code.\nReason: {$e->getMessage()}\n"
                . 'Get a receive-only NWC code here: ' . Kernel::NWC_CODE_HELP_URL,
                0,
                $e,
            );
        }
        $ttl = (int) ($this->config['wallet_info_cache_seconds'] ?? 600);
        $pool = $this->cachePool();
        if ($ttl <= 0 || $pool === null) {
            return $client;
        }
        return new CachedWalletInfo($client, $pool, CachedWalletInfo::keyFor($connection), $ttl, $logger);
    }

    private function runtimeSettings(): ?RuntimeSettings
    {
        return $this->optional('runtime_settings', RuntimeSettings::class);
    }

    public function logger(): LoggerInterface
    {
        return $this->optional('logger', LoggerInterface::class) ?? new NullLogger();
    }

    private function cachePool(): ?CacheItemPoolInterface
    {
        return $this->optional('cache', CacheItemPoolInterface::class);
    }

    /** The configured cache pool as the engine's SharedCache, or null when there is none. */
    public function sharedCache(): ?PoolSharedCache
    {
        $pool = $this->cachePool();
        return $pool === null ? null : new PoolSharedCache($pool);
    }

    /**
     * @template T of object
     * @param class-string<T> $type
     * @return T|null
     */
    private function optional(string $id, string $type): ?object
    {
        if (!$this->locator->has($id)) {
            return null;
        }
        $service = $this->locator->get($id);
        if ($service === null) {
            return null;
        }
        if (!$service instanceof $type) {
            throw new ConfigurationError("The openreceive {$id} service must be a {$type}, got " . get_debug_type($service) . '.');
        }
        return $service;
    }

    /**
     * Guzzle or Symfony's PSR-18 client when the app ships one, the engine's stream transport otherwise.
     * Psr18Transport bounds each request with its own timeout; the clients'
     * defaults are the same 10 s in total (Symfony's `timeout` alone is only
     * an idle timeout), so nothing they send can wait forever.
     */
    public static function httpTransport(): ?HttpTransport
    {
        if (!class_exists(\Nyholm\Psr7\Factory\Psr17Factory::class)) {
            return null;
        }
        $factory = new \Nyholm\Psr7\Factory\Psr17Factory();
        $seconds = StreamTransport::DEFAULT_TIMEOUT_MS / 1000;
        if (class_exists(\Symfony\Component\HttpClient\Psr18Client::class)) {
            $client = \Symfony\Component\HttpClient\HttpClient::create(['timeout' => $seconds, 'max_duration' => $seconds]);
            return new Psr18Transport(new \Symfony\Component\HttpClient\Psr18Client($client, $factory, $factory), $factory, $factory);
        }
        if (class_exists(\GuzzleHttp\Client::class)) {
            return new Psr18Transport(new \GuzzleHttp\Client(['http_errors' => false, 'timeout' => $seconds, 'connect_timeout' => $seconds]), $factory, $factory);
        }
        return null;
    }
}
