<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

use Doctrine\DBAL\Connection;
use OpenReceive\Nwc\Errors;
use OpenReceive\Rates\Rates;
use OpenReceive\Server\Engine;
use OpenReceive\Server\ReturnAttempts;
use OpenReceive\Server\Service;
use OpenReceive\Shopware\Storage\DbalConnection;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\SqlPaymentRepository;
use Psr\Log\LoggerInterface;
use Psr\Log\NullLogger;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Contracts\Service\ResetInterface;

/**
 * Everything the plugin wires into Shopware: the codes from its sealed
 * settings, the engine's two tables in Shopware's database on Shopware's
 * own connection, and the engine itself, built once per request or command.
 *
 * A queue worker lives for many messages. The service is tagged
 * `kernel.reset`, so the worker forgets the engine after each message it
 * handled, as it forgets Shopware's own copy of the system configuration:
 * the next reconcile task builds the engine from the codes saved then.
 */
final class Runtime implements ResetInterface
{
    public const VERSION = '0.6.19';

    /**
     * The path the engine sees its routes under, and the storefront serves them at.
     */
    public const ENGINE_PREFIX = '/openreceive';

    private ?Engine $engine = null;

    /**
     * @var (\Closure(array<string, mixed>, list<string>): Service)|null
     */
    private readonly ?\Closure $serviceFactory;

    /**
     * @param (callable(array<string, mixed>, list<string>): Service)|null $serviceFactory replaces the wallet and price feed (tests)
     */
    public function __construct(
        private readonly Connection $connection,
        private readonly Settings $settings,
        private readonly Host $host,
        private readonly Orders $orders,
        private readonly LoggerInterface $logger = new NullLogger(),
        ?callable $serviceFactory = null,
    ) {
        $this->serviceFactory = $serviceFactory === null ? null : \Closure::fromCallable($serviceFactory);
    }

    public function settings(): Settings
    {
        return $this->settings;
    }

    public function orders(): Orders
    {
        return $this->orders;
    }

    /**
     * The engine's environment: the process environment for OpenReceive's
     * optional knobs, the codes only from the plugin's settings.
     *
     * @return array<string, mixed>
     */
    public function environment(): array
    {
        $env = Service::processEnvironment();
        foreach ($this->settings->codes() as $name => $code) {
            $env[$name] = $code;
        }

        return $env;
    }

    /**
     * Whether checkout may offer the method: a wallet code is saved and readable.
     */
    public function ready(): bool
    {
        try {
            return $this->settings->codes()['NWC_URI'] !== '';
        } catch (\Throwable) {
            return false;
        }
    }

    /**
     * @return list<string> the shop's currencies the price feeds quote; EUR when there are none
     */
    public function currencies(): array
    {
        $codes = array_values(array_filter($this->storeCurrencies(), self::quoted(...)));

        return $codes === [] ? ['EUR'] : $codes;
    }

    /**
     * @return list<string> the shop's currencies the price feeds never quote: OpenReceive is hidden in these
     */
    public function unquotedCurrencies(): array
    {
        return array_values(array_filter($this->storeCurrencies(), static fn (string $code): bool => !self::quoted($code)));
    }

    /**
     * Whether the price feeds quote BTC in this currency. A fixed list, so
     * checkout can ask without a network call or an engine.
     */
    public static function quoted(string $code): bool
    {
        return \in_array(strtolower(trim($code)), explode(',', Rates::PRICE_FEED_VS_CURRENCIES), true);
    }

    /**
     * @return list<string>
     */
    private function storeCurrencies(): array
    {
        try {
            return $this->orders->currencies();
        } catch (\Throwable $error) {
            $this->logger->warning('OpenReceive could not read the shop\'s currencies: ' . $this->errorMessage($error));

            return ['EUR'];
        }
    }

    /**
     * The engine's service over the saved codes, or the given environment.
     * Building it runs the wallet's receive-only preflight.
     *
     * @param array<string, mixed>|null $env
     */
    public function service(?array $env = null): Service
    {
        $env ??= $this->environment();
        if ($this->serviceFactory !== null) {
            return ($this->serviceFactory)($env, $this->currencies());
        }

        return Service::fromEnvironment($env, $this->currencies(), logger: $this->logger);
    }

    /**
     * Throws unless the wallet behind the code answers, as receive-only.
     */
    public function proveReceiveOnly(string $code): void
    {
        $env = Service::processEnvironment();
        unset($env['LSC_URI_PRIMARY'], $env['LSC_URI_BACKUP']);
        $env['NWC_URI'] = $code;
        if ($this->serviceFactory !== null) {
            ($this->serviceFactory)($env, $this->currencies());

            return;
        }
        Service::fromEnvironment($env, $this->currencies(), logger: $this->logger, walletInfoCacheSeconds: 0);
    }

    /**
     * Shopware's own connection, as the engine's database seam.
     */
    public function connection(): DbalConnection
    {
        return new DbalConnection($this->connection);
    }

    public function repository(): SqlPaymentRepository
    {
        $repository = new SqlPaymentRepository($this->connection());
        if ($repository->meta()->storedSchemaVersion() !== PaymentsSchema::SCHEMA_VERSION) {
            throw new \RuntimeException('The OpenReceive tables are missing. Run bin/console database:migrate --all OpenReceivePayment, or reinstall the plugin.');
        }

        return $repository;
    }

    /**
     * What the pay page brings back of an order's earlier attempts: the one
     * the checkout of an order that can still be paid resumes, and the swaps
     * that may still owe the customer a refund, newest first, without the
     * resumed one. Nothing when the attempts cannot be read: the checkout
     * shows that error itself.
     *
     * @return array{resume: array{payment_hash: string, rail: 'swap'|'lightning'}|null, refunds: list<string>}
     */
    public function returnAttempts(string $orderId, bool $payable): array
    {
        try {
            $repository = $this->repository();
            $resume = $payable ? ReturnAttempts::resumableAttempt($repository, $orderId) : null;

            return ['resume' => $resume, 'refunds' => ReturnAttempts::refundableSwapAttempts($repository, $orderId, $resume['payment_hash'] ?? null)];
        } catch (\Throwable) {
            return ['resume' => null, 'refunds' => []];
        }
    }

    public function engine(): Engine
    {
        return $this->engine ??= new Engine(
            $this->host,
            $this->repository(),
            $this->service(),
            // Shopware's trusted proxy settings decide who the payer is.
            clientIp: static fn (mixed $request): ?string => $request instanceof Request
                ? $request->getClientIp()
                : ((PHP_SAPI === 'cli' || PHP_SAPI === 'phpdbg') ? '127.0.0.1' : Engine::defaultClientIp($request)),
            logger: $this->logger,
            prefix: self::ENGINE_PREFIX,
        );
    }

    /**
     * Forgets the engine: after the codes changed in this process, and
     * between a worker's messages, since another process may have changed them.
     */
    public function reset(): void
    {
        $this->engine = null;
    }

    /**
     * One reconciliation pass and the repair of orders it left behind;
     * before a wallet code is saved there is nothing to scan.
     *
     * @return array{checked: int, repaired: int}
     */
    public function reconcile(Settlement $settlement): array
    {
        if (!$this->ready()) {
            return ['checked' => 0, 'repaired' => $settlement->repair()];
        }
        $checks = $this->engine()->reconcile();

        return ['checked' => count($checks), 'repaired' => $settlement->repair()];
    }

    /**
     * The order's pay page. On the storefront address the request came in on
     * when there is one, else on the order's own sales channel domain.
     *
     * @param array{deep_link_code: string, sales_channel_id: string, language_id: string} $order
     */
    public function payUrl(array $order, ?string $storefrontUrl = null, ?string $returnUrl = null): string
    {
        $base = $storefrontUrl ?? $this->orders->storefrontUrl($order['sales_channel_id'], $order['language_id']);
        if ($base === null || $base === '') {
            throw new \RuntimeException('The order\'s sales channel has no storefront domain to show its pay page on.');
        }
        $url = rtrim($base, '/') . self::ENGINE_PREFIX . '/pay/' . rawurlencode($order['deep_link_code']);

        return $returnUrl === null ? $url : $url . '?' . http_build_query(['return' => $returnUrl]);
    }

    /**
     * An error's message with every saved code removed, safe for a log line or a terminal.
     */
    public function errorMessage(\Throwable $error): string
    {
        $message = $error->getMessage();
        try {
            foreach ($this->settings->codes() as $code) {
                if (strlen($code) > 4) {
                    $message = str_replace($code, '[REDACTED]', $message);
                }
            }
        } catch (\Throwable) {
            // A database or decryption failure has no code in its text.
        }

        return Errors::redactErrorText($message);
    }
}
