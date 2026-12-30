<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model;

use Magento\Framework\App\Cache\TypeListInterface;
use Magento\Framework\App\Config\ReinitableConfigInterface;
use Magento\Framework\App\Config\ScopeConfigInterface;
use Magento\Framework\App\Config\Storage\WriterInterface;
use Magento\Framework\App\DeploymentConfig;
use Magento\Framework\App\ResourceConnection;
use Magento\Framework\Encryption\EncryptorInterface;
use Magento\Framework\FlagManager;
use Magento\Framework\HTTP\PhpEnvironment\RemoteAddress;
use Magento\Sales\Api\Data\OrderInterface;
use Magento\Sales\Model\ResourceModel\Order as OrderResource;
use Magento\Store\Model\StoreManagerInterface;
use OpenReceive\Magento\Vendor\OpenReceive\Nwc\Errors;
use OpenReceive\Magento\Vendor\OpenReceive\Rates\Rates;
use OpenReceive\Magento\Vendor\OpenReceive\Server\Engine;
use OpenReceive\Magento\Vendor\OpenReceive\Server\ReturnAttempts;
use OpenReceive\Magento\Vendor\OpenReceive\Server\Service;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Magento\Vendor\OpenReceive\Swap\LscUri;

/**
 * Everything the module wires into Magento: the codes in its encrypted
 * configuration, the engine's tables in Magento's database, the pay page's
 * address and the engine itself.
 */
class Runtime
{
    public const VERSION = '0.6.20';

    /** The payment method's code: payment/openreceive/* in the configuration. */
    public const METHOD = 'openreceive';

    /** Settings that hold a code, and the engine's names for them. */
    public const SECRET_KEYS = ['nwc_uri' => 'NWC_URI', 'lsc_uri_primary' => 'LSC_URI_PRIMARY'];

    /** Where Magento's configuration keeps each code, encrypted with the install's key. */
    public const CODE_PATHS = [
        'nwc_uri' => 'payment/openreceive/nwc_uri',
        'lsc_uri_primary' => 'payment/openreceive/lsc_uri_primary',
    ];

    public const TITLE_PATH = 'payment/openreceive/title';

    public const ACTIVE_PATH = 'payment/openreceive/active';

    public const DEFAULT_TITLE = 'Bitcoin Lightning';

    public const SWAP_TITLE = 'Bitcoin & stablecoins';

    /** The path the engine sees its routes under, and the storefront serves them at. */
    public const ENGINE_PREFIX = '/openreceive';

    /** @var Engine|null */
    private ?Engine $engine = null;

    /** @var ResourceConnection */
    private ResourceConnection $resource;

    /** @var ScopeConfigInterface */
    private ScopeConfigInterface $config;

    /** @var WriterInterface */
    private WriterInterface $writer;

    /** @var ReinitableConfigInterface */
    private ReinitableConfigInterface $reinitable;

    /** @var TypeListInterface */
    private TypeListInterface $cacheTypes;

    /** @var EncryptorInterface */
    private EncryptorInterface $encryptor;

    /** @var DeploymentConfig */
    private DeploymentConfig $deployment;

    /** @var StoreManagerInterface */
    private StoreManagerInterface $stores;

    /** @var FlagManager */
    private FlagManager $flags;

    /** @var RemoteAddress */
    private RemoteAddress $remoteAddress;

    /** @var OrderResource */
    private OrderResource $orderResource;

    /** @var Host */
    private Host $host;

    /** @var Logger */
    private Logger $logger;

    /**
     * @param ResourceConnection $resource
     * @param ScopeConfigInterface $config
     * @param WriterInterface $writer
     * @param ReinitableConfigInterface $reinitable
     * @param TypeListInterface $cacheTypes
     * @param EncryptorInterface $encryptor
     * @param DeploymentConfig $deployment
     * @param StoreManagerInterface $stores
     * @param FlagManager $flags
     * @param RemoteAddress $remoteAddress
     * @param OrderResource $orderResource
     * @param Host $host
     * @param Logger $logger
     */
    public function __construct(
        ResourceConnection $resource,
        ScopeConfigInterface $config,
        WriterInterface $writer,
        ReinitableConfigInterface $reinitable,
        TypeListInterface $cacheTypes,
        EncryptorInterface $encryptor,
        DeploymentConfig $deployment,
        StoreManagerInterface $stores,
        FlagManager $flags,
        RemoteAddress $remoteAddress,
        OrderResource $orderResource,
        Host $host,
        Logger $logger
    ) {
        $this->resource = $resource;
        $this->config = $config;
        $this->writer = $writer;
        $this->reinitable = $reinitable;
        $this->cacheTypes = $cacheTypes;
        $this->encryptor = $encryptor;
        $this->deployment = $deployment;
        $this->stores = $stores;
        $this->flags = $flags;
        $this->remoteAddress = $remoteAddress;
        $this->orderResource = $orderResource;
        $this->host = $host;
        $this->logger = $logger;
    }

    /**
     * The saved codes, decrypted; '' when unset.
     *
     * @return array<string, string> setting name => code
     */
    public function codes(): array
    {
        $codes = [];
        foreach (self::CODE_PATHS as $key => $path) {
            $stored = trim((string) $this->config->getValue($path));
            $codes[$key] = $stored === '' ? '' : $this->reveal($key, $stored);
        }
        return $codes;
    }

    /**
     * A stored code in plain text. One set in app/etc/env.php or an environment variable is plain already.
     *
     * @param string $key
     * @param string $stored
     * @return string
     */
    private function reveal(string $key, string $stored): string
    {
        if (preg_match('#\A[a-z][a-z0-9+.-]*://#i', $stored)) {
            return $stored;
        }
        $plain = trim((string) $this->encryptor->decrypt($stored));
        if ($plain === '') {
            throw new \RuntimeException(
                'The saved ' . self::SECRET_KEYS[$key] . ' cannot be decrypted with this install\'s key. Save the code again.'
            );
        }
        return $plain;
    }

    /**
     * A swap provider code as it is saved: trimmed, and a lightning+swapconnect:// code.
     *
     * The engine does not start on a swap code it cannot read, and that takes
     * the Lightning checkout down with the swaps. So one that is not a swap
     * provider code is refused before it is saved, by the console command
     * and by the settings page (the SwapCode backend model).
     *
     * @param string $code
     * @return string
     * @throws \InvalidArgumentException
     */
    public static function swapCode(string $code): string
    {
        $code = trim($code);
        try {
            LscUri::parse($code);
        } catch (\InvalidArgumentException $error) {
            throw new \InvalidArgumentException(
                self::SECRET_KEYS['lsc_uri_primary'] . ' is not a swap provider code: ' . $error->getMessage(),
                0,
                $error
            );
        }
        return $code;
    }

    /**
     * Saves codes (one or both), after the wallet answered as receive-only, and the method's title.
     *
     * The settings page saves through the WalletCode backend model instead;
     * this is the console's way (`openreceive:configure`), and it turns the
     * payment method on once a wallet code is saved.
     *
     * @param array<string, string> $codes setting name => code; a blank code keeps the saved one
     * @param string|null $title
     * @return string the method's title
     */
    public function saveCodes(array $codes, ?string $title = null): string
    {
        $codes = array_filter(
            array_map(static fn (string $code): string => trim($code), array_intersect_key($codes, self::SECRET_KEYS)),
            static fn (string $code): bool => $code !== '',
        );
        if (isset($codes['lsc_uri_primary'])) {
            $codes['lsc_uri_primary'] = self::swapCode($codes['lsc_uri_primary']);
        }
        if (isset($codes['nwc_uri'])) {
            $this->proveReceiveOnly($codes['nwc_uri']);
        }
        foreach ($codes as $key => $code) {
            $this->writer->save(self::CODE_PATHS[$key], $this->encryptor->encrypt($code));
        }
        $title = $title === null ? '' : trim($title);
        if ($title === '' && isset($codes['lsc_uri_primary']) && $this->title() === self::DEFAULT_TITLE) {
            $title = self::SWAP_TITLE;
        }
        if ($title !== '') {
            $this->writer->save(self::TITLE_PATH, $title);
        }
        if (isset($codes['nwc_uri'])) {
            $this->writer->save(self::ACTIVE_PATH, '1');
        }
        $this->cacheTypes->cleanType('config');
        $this->reinitable->reinit();
        $this->engine = null;
        return $this->title();
    }

    /**
     * Throws unless the wallet behind the code answers, as receive-only.
     *
     * @param string $code
     * @return void
     */
    public function proveReceiveOnly(string $code): void
    {
        $env = Service::processEnvironment();
        unset($env['LSC_URI_PRIMARY'], $env['LSC_URI_BACKUP']);
        Service::fromEnvironment(['NWC_URI' => $code] + $env, $this->currencies(), walletInfoCacheSeconds: 0);
    }

    /**
     * The payment method's title at checkout and on the order, at the default scope.
     *
     * @return string
     */
    public function title(): string
    {
        $title = trim((string) $this->config->getValue(self::TITLE_PATH));
        return $title === '' ? self::DEFAULT_TITLE : $title;
    }

    /**
     * Whether checkout may offer the method: a wallet code is saved and readable.
     *
     * @return bool
     */
    public function ready(): bool
    {
        try {
            return $this->codes()['nwc_uri'] !== '';
        } catch (\Throwable $error) {
            return false;
        }
    }

    /**
     * Whether a swap provider code is saved.
     *
     * @return bool
     */
    public function swapsConfigured(): bool
    {
        try {
            return $this->codes()['lsc_uri_primary'] !== '';
        } catch (\Throwable $error) {
            return false;
        }
    }

    /**
     * The engine's environment: the process environment for OpenReceive's optional knobs, the codes only from the settings.
     *
     * @return array<string, mixed>
     */
    public function environment(): array
    {
        $env = Service::processEnvironment();
        foreach ($this->codes() as $key => $code) {
            $env[self::SECRET_KEYS[$key]] = $code;
        }
        unset($env['LSC_URI_BACKUP']);
        return $env;
    }

    /**
     * Every store's base and display currencies the price feeds quote, the
     * default store's base currency first; USD when there are none.
     *
     * @return list<string>
     */
    public function currencies(): array
    {
        $codes = self::quotedCurrencies($this->storeCurrencies());
        return $codes === [] ? ['USD'] : $codes;
    }

    /**
     * The stores' currencies the price feeds never quote: checkout hides OpenReceive in these.
     *
     * @return list<string>
     */
    public function unquotedCurrencies(): array
    {
        $codes = $this->storeCurrencies();
        return array_values(array_diff($codes, self::quotedCurrencies($codes)));
    }

    /**
     * Whether the price feeds quote BTC in this currency. A fixed list, so
     * checkout can ask without a network call or an engine.
     *
     * @param string $code
     * @return bool
     */
    public static function quoted(string $code): bool
    {
        return in_array(strtolower(trim($code)), explode(',', Rates::PRICE_FEED_VS_CURRENCIES), true);
    }

    /**
     * The codes the price feeds quote, in order.
     *
     * @param list<string> $codes
     * @return list<string>
     */
    public static function quotedCurrencies(array $codes): array
    {
        return array_values(array_filter($codes, [self::class, 'quoted']));
    }

    /**
     * Every store's base and display currencies, the default store's base currency first.
     *
     * @return list<string>
     */
    private function storeCurrencies(): array
    {
        $codes = [];
        try {
            $codes[] = (string) $this->stores->getStore()->getBaseCurrencyCode();
            foreach ($this->stores->getStores() as $store) {
                $codes[] = (string) $store->getBaseCurrencyCode();
                foreach ((array) $store->getAvailableCurrencyCodes(true) as $code) {
                    $codes[] = (string) $code;
                }
            }
        } catch (\Throwable $error) {
            $this->logger->warning('Could not read the stores\' currencies: ' . $this->errorMessage($error));
        }
        return array_values(array_unique(array_filter(array_map('strtoupper', $codes))));
    }

    /**
     * The engine's service over the saved codes, or the given environment.
     *
     * @param array<string, mixed>|null $env
     * @return Service
     */
    public function service(?array $env = null): Service
    {
        return Service::fromEnvironment($env ?? $this->environment(), $this->currencies(), logger: $this->logger);
    }

    /**
     * The payment attempts table, with Magento's table prefix.
     *
     * @return string
     */
    public function table(): string
    {
        return $this->resource->getTableName(PaymentsSchema::DEFAULT_TABLE);
    }

    /**
     * The engine's meta table (the reconcile gate and the schema version), with Magento's table prefix.
     *
     * @return string
     */
    public function metaTable(): string
    {
        return $this->resource->getTableName(PaymentsSchema::DEFAULT_META_TABLE);
    }

    /**
     * Magento's own sales connection, as the engine's database seam.
     *
     * @return MagentoConnection
     */
    public function connection(): MagentoConnection
    {
        $pdo = $this->orderResource->getConnection()->getConnection();
        if (!$pdo instanceof \PDO) {
            throw new \RuntimeException('Magento\'s database connection is not PDO.');
        }
        return new MagentoConnection($pdo, $this->orderResource);
    }

    /**
     * The engine's repository over the module's two tables.
     *
     * @return SqlPaymentRepository
     */
    public function repository(): SqlPaymentRepository
    {
        $repository = new SqlPaymentRepository($this->connection(), null, $this->table(), $this->metaTable());
        if ($repository->meta()->storedSchemaVersion() !== PaymentsSchema::SCHEMA_VERSION) {
            throw new \RuntimeException('The OpenReceive tables are missing. Run bin/magento setup:upgrade.');
        }
        return $repository;
    }

    /**
     * What the pay page brings back of an order's earlier attempts: the one
     * the checkout of an order still waiting for its payment resumes, and the
     * swaps that may still owe the customer a refund, newest first, without
     * the resumed one. Nothing when the attempts cannot be read: the checkout
     * shows that error itself.
     *
     * @param string $reference
     * @param bool $pending
     * @return array{resume: array{payment_hash: string, rail: string}|null, refunds: list<string>}
     */
    public function returnAttempts(string $reference, bool $pending): array
    {
        try {
            $repository = $this->repository();
            $resume = $pending ? ReturnAttempts::resumableAttempt($repository, $reference) : null;
            $refunds = ReturnAttempts::refundableSwapAttempts($repository, $reference, $resume['payment_hash'] ?? null);
        } catch (\Throwable $error) {
            return ['resume' => null, 'refunds' => []];
        }
        return ['resume' => $resume, 'refunds' => $refunds];
    }

    /**
     * The engine, built once per request or command.
     *
     * @return Engine
     */
    public function engine(): Engine
    {
        if ($this->engine === null) {
            $remote = $this->remoteAddress;
            $this->engine = new Engine(
                $this->host,
                $this->repository(),
                $this->service(),
                clientIp: static fn (): ?string => PHP_SAPI === 'cli' ? '127.0.0.1' : ((string) $remote->getRemoteAddress() ?: null),
                logger: $this->logger,
                prefix: self::ENGINE_PREFIX,
            );
        }
        return $this->engine;
    }

    /**
     * One gated reconcile pass; before a wallet code is saved there is nothing to scan.
     *
     * @return void
     */
    public function reconcile(): void
    {
        if ($this->environment()['NWC_URI'] === '') {
            return;
        }
        $this->engine()->maybeReconcile();
    }

    /**
     * The order's pay page token.
     *
     * @param OrderInterface $order
     * @return string
     */
    public function payToken(OrderInterface $order): string
    {
        return PayToken::make((int) $order->getEntityId(), (string) $order->getProtectCode(), $this->cryptKey());
    }

    /**
     * Whether a browser's token is the order's.
     *
     * @param OrderInterface $order
     * @param mixed $sent
     * @return bool
     */
    public function payTokenMatches(OrderInterface $order, mixed $sent): bool
    {
        return PayToken::matches((int) $order->getEntityId(), (string) $order->getProtectCode(), $this->cryptKey(), $sent);
    }

    /**
     * The order's pay page, on its own store's address.
     *
     * @param OrderInterface $order
     * @return string
     */
    public function payUrl(OrderInterface $order): string
    {
        $base = (string) $this->stores->getStore((int) $order->getStoreId())->getBaseUrl();
        return rtrim($base, '/') . '/openreceive/pay?' . http_build_query([
            'order' => (int) $order->getEntityId(),
            'token' => $this->payToken($order),
        ]);
    }

    /**
     * The install's newest crypt key.
     *
     * @return string
     */
    private function cryptKey(): string
    {
        $key = PayToken::newestKey((string) $this->deployment->get('crypt/key'));
        if ($key === '') {
            throw new \RuntimeException('app/etc/env.php has no crypt/key.');
        }
        return $key;
    }

    /**
     * Records a finished cron pass, so the settings page knows the job runs.
     *
     * @return void
     */
    public function recordCronRun(): void
    {
        $this->flags->saveFlag(CronStatus::FLAG, time());
    }

    /**
     * Unix seconds of the last finished cron pass; 0 for never.
     *
     * @return int
     */
    public function lastCronRun(): int
    {
        return (int) $this->flags->getFlagData(CronStatus::FLAG);
    }

    /**
     * An error's message with every saved code removed, safe for a log line or a terminal.
     *
     * @param \Throwable $error
     * @return string
     */
    public function errorMessage(\Throwable $error): string
    {
        $message = $error->getMessage();
        try {
            foreach ($this->codes() as $code) {
                if (strlen($code) > 4) {
                    $message = str_replace($code, '[REDACTED]', $message);
                }
            }
        } catch (\Throwable $ignored) {
            // A database or decryption failure has no code in its text.
            unset($ignored);
        }
        return Errors::redactErrorText($message);
    }
}
