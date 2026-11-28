<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Tests\Fixtures;

use OpenReceive\Rates\StaticPriceProvider;
use OpenReceive\Server\Service;
use OpenReceive\Shopware\OpenReceive\Codes;
use OpenReceive\Shopware\OpenReceive\Endpoint;
use OpenReceive\Shopware\OpenReceive\Host;
use OpenReceive\Shopware\OpenReceive\Orders;
use OpenReceive\Shopware\OpenReceive\Runtime;
use OpenReceive\Shopware\OpenReceive\Settings;
use OpenReceive\Shopware\OpenReceive\Settlement;
use OpenReceive\Testing\FakeWallet;
use Psr\Log\AbstractLogger;
use Shopware\Core\Test\Stub\SystemConfigService\StaticSystemConfigService;

/**
 * The plugin's own classes wired as services.php wires them, over a Shop
 * fixture, with the engine's FakeWallet and static prices (BTC/USD) in place of the
 * wallet and the price feed. The saved wallet code is a placeholder sealed
 * with the test APP_SECRET: the fake wallet never reads it.
 */
final class Plugin
{
    public const APP_SECRET = 'openreceive-test-app-secret';

    /** Not a wallet code: the fake wallet stands behind it. */
    public const PLACEHOLDER_CODE = 'nostr+walletconnect://placeholder-for-the-fake-wallet';

    public readonly FakeWallet $wallet;
    public readonly RecordingStates $states;
    public readonly Orders $orders;
    public readonly Settlement $settlement;
    public readonly Host $host;
    public readonly Settings $settings;
    public readonly Runtime $runtime;
    public readonly Endpoint $endpoint;
    public readonly StaticSystemConfigService $config;

    /** @var list<string> */
    public array $logs = [];

    /** The wallet's and the engine's clock; reconcile() moves it past the scan gate. */
    public int $now;

    public function __construct(public readonly Shop $shop)
    {
        $this->now = time();
        $clock = fn (): int => $this->now;
        $this->wallet = new FakeWallet($clock);
        $this->states = new RecordingStates($shop);
        $logs = &$this->logs;
        $logger = new class ($logs) extends AbstractLogger {
            /** @param list<string> $logs */
            public function __construct(private array &$logs)
            {
            }

            public function log($level, \Stringable|string $message, array $context = []): void
            {
                $this->logs[] = $level . ': ' . $message;
            }
        };
        $this->orders = new Orders($shop->connection);
        $this->settlement = new Settlement($this->orders, $this->states, $logger);
        $this->host = new Host($this->orders, $this->settlement);
        $this->config = new StaticSystemConfigService([
            Settings::NWC_KEY => Codes::seal(self::PLACEHOLDER_CODE, self::APP_SECRET),
        ]);
        $this->settings = new Settings($this->config, self::APP_SECRET);
        $wallet = $this->wallet;
        $this->runtime = new Runtime(
            $shop->connection,
            $this->settings,
            $this->host,
            $this->orders,
            $logger,
            static fn (array $env, array $currencies): Service => new Service($wallet, new StaticPriceProvider(), [], $currencies, $clock, env: $env),
        );
        $this->endpoint = new Endpoint($this->runtime, $logger);
    }

    /**
     * The checkout element's create request, from the console (the merchant).
     *
     * @return array{status: int, body: array<string, mixed>}
     */
    public function createCheckout(string $orderId): array
    {
        return $this->endpoint->console('POST', '/checkouts', ['reference' => $orderId]);
    }

    /** Makes an invoice for the order and returns its payment hash. */
    public function invoice(string $orderId): string
    {
        $answer = $this->createCheckout($orderId);
        if ($answer['status'] !== 201 && $answer['status'] !== 200) {
            throw new \RuntimeException('checkout create answered ' . $answer['status'] . ': ' . json_encode($answer['body']));
        }
        return (string) $answer['body']['checkout']['payment_hash'];
    }

    /** The wallet settles the invoice; one reconcile pass (the scheduled task's) discovers it. */
    public function payAndReconcile(string $hash): void
    {
        $this->wallet->settleInvoice($hash);
        $this->reconcile();
    }

    /**
     * The scheduled task's pass, a little later: the engine's gate allows
     * one wallet scan every few seconds.
     *
     * @return array{checked: int, repaired: int}
     */
    public function reconcile(): array
    {
        $this->now += 15;
        return $this->runtime->reconcile($this->settlement);
    }
}
