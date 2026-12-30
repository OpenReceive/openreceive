<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Server;

use Nyholm\Psr7\Factory\Psr17Factory;
use OpenReceive\Host;
use OpenReceive\Http\CallableTransport;
use OpenReceive\Http\TransportException;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;
use OpenReceive\Server\Engine;
use OpenReceive\Server\Service;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\PdoConnection;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Swap\FixedFloatProvider;
use OpenReceive\Swap\GuardedSwapProvider;
use OpenReceive\Swap\SwapProvider;
use OpenReceive\Swap\SwapProviderLimits;
use OpenReceive\Swap\SwapProviderRuntime;
use OpenReceive\Swap\TransientCache;
use OpenReceive\Swap\WeightBudget;
use OpenReceive\Testing\FakeWallet;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\ResponseInterface;
use Psr\Log\AbstractLogger;
use Psr\Log\LoggerInterface;

/**
 * A swap provider call that fails reaches the payer as the 502/503 the swap
 * routes declare (the JS throughProvider), never the opaque 500 "Internal
 * server error." the WooCommerce plugin showed on its USDT step: a refused
 * /create, a provider 429 or outage, and this process's own weight budget,
 * which a payer pressing Try again a few times spends.
 */
final class SwapProviderFailuresTest extends TestCase
{
    private const ORDER = [
        'id' => 'ORD1', 'token' => 'fixture-private-token', 'status' => 'NEW',
        'from' => ['address' => 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb', 'amount' => '200.1'],
        'time' => ['expiration' => 1_700_001_800],
    ];

    /** @var array<string, array{status: int, body: string}|\Throwable> */
    private array $replies = [];
    /** @var list<string> */
    private array $calls = [];
    /** @var list<string> */
    private array $logs = [];
    /** @var list<array{level: string, message: string, context: array<string, mixed>}> */
    private array $records = [];
    private SqlPaymentRepository $repository;
    private FakeWallet $wallet;

    /** @return array{status: int, body: string} */
    private static function api(mixed $data, int $code = 0, string $msg = 'OK'): array
    {
        return ['status' => 200, 'body' => json_encode(['code' => $code, 'msg' => $msg, 'data' => $data], JSON_THROW_ON_ERROR)];
    }

    private function engine(): Engine
    {
        $this->replies = [
            'ccies' => self::api(['ccies' => [
                ['code' => 'USDTTRC', 'coin' => 'USDT', 'network' => 'TRC20', 'recv' => true, 'send' => true],
                ['code' => 'BTCLN', 'coin' => 'BTC', 'network' => 'Lightning', 'recv' => true, 'send' => true],
            ]]),
            'create' => self::api(self::ORDER),
            'order' => self::api(self::ORDER),
        ];
        $clock = static fn (): int => 1_700_000_000;
        $transport = new CallableTransport(function (string $method, string $url, array $headers, ?string $body): array {
            $path = substr($url, strrpos($url, '/') + 1);
            $this->calls[] = $path;
            $reply = $this->replies[$path] ?? ['status' => 404, 'body' => ''];
            if ($reply instanceof \Throwable) {
                throw $reply;
            }
            return $reply;
        });
        // FixedFloat's own host, the one the guard counts for; the scripted transport answers.
        $provider = new FixedFloatProvider('synthetic-key', 'synthetic-secret', 'fixedfloat', 'https://ff.io', null, $transport, $clock);
        $logger = $this->logger();
        $db = new PdoConnection(new \PDO('sqlite::memory:'));
        PaymentsSchema::migrate($db);
        $this->repository = new SqlPaymentRepository($db, $clock);
        $this->wallet = new FakeWallet($clock);
        $service = new Service($this->wallet, false, [$provider], ['USD'], $clock, logger: $logger);
        $host = new class implements Host {
            public function authorize(AuthorizeContext $context): bool
            {
                return true;
            }

            public function amountFor(string $reference): ?array
            {
                return ['sats' => 200_000];
            }

            public function onPaid(PaymentSettlement $settlement): void
            {
            }
        };
        return new Engine($host, $this->repository, $service, logger: $logger, responseFactory: new Psr17Factory());
    }

    /** Every line lands in `$this->logs` as "level: message", and in `$this->records` with its context. */
    private function logger(): LoggerInterface
    {
        $logs = &$this->logs;
        $records = &$this->records;
        return new class ($logs, $records) extends AbstractLogger {
            /**
             * @param list<string> $lines
             * @param list<array{level: string, message: string, context: array<string, mixed>}> $records
             */
            public function __construct(private array &$lines, private array &$records)
            {
            }

            public function log($level, string|\Stringable $message, array $context = []): void
            {
                $this->lines[] = "{$level}: {$message}";
                $this->records[] = ['level' => (string) $level, 'message' => (string) $message, 'context' => $context];
            }
        };
    }

    /** @return list<array{level: string, message: string, context: array<string, mixed>}> */
    private function rateLimitLines(): array
    {
        return array_values(array_filter($this->records, static fn (array $record): bool => str_starts_with($record['message'], 'swap.provider.rate_limited: ')));
    }

    /** @param array<string, mixed> $body @return array{0: int, 1: array<string, mixed>} */
    private function post(Engine $engine, string $path, array $body): array
    {
        $factory = new Psr17Factory();
        $request = $factory->createServerRequest('POST', "http://shop.test/openreceive{$path}", ['REMOTE_ADDR' => '203.0.113.5'])
            ->withHeader('content-type', 'application/json')
            ->withBody($factory->createStream(json_encode($body, JSON_THROW_ON_ERROR)));
        $response = $engine->psr15Handler()->handle($request);
        return [$response->getStatusCode(), self::json($response)];
    }

    /** @return array<string, mixed> */
    private static function json(ResponseInterface $response): array
    {
        return json_decode((string) $response->getBody(), true, 512, JSON_THROW_ON_ERROR);
    }

    /** @return array{0: int, 1: array<string, mixed>} */
    private function createSwap(Engine $engine): array
    {
        return $this->post($engine, '/swaps', ['reference' => 'order-swap', 'pay_in_asset' => 'USDT_TRON']);
    }

    public function testARefusedCreateIsA502WithThePayerSentence(): void
    {
        $engine = $this->engine();
        $this->replies['create'] = self::api(null, 1, 'Order could not be created');
        [$status, $body] = $this->createSwap($engine);
        self::assertSame(502, $status, json_encode($body, JSON_THROW_ON_ERROR));
        self::assertSame(['code', 'message', 'request_id'], array_keys($body));
        self::assertSame('INTERNAL', $body['code']);
        self::assertSame('The swap provider refused this request.', $body['message']);
        // The invoice minted for the swap is withheld: no attempt row exists.
        self::assertSame([], $this->repository->listForReference('order-swap'));
        // The operator still reads the provider's own words; the payer never does.
        self::assertStringContainsString('Order could not be created', implode("\n", $this->logs));
    }

    public function testTheWeightBudgetAfterAFewTryAgainsIsARetryable503(): void
    {
        $engine = $this->engine();
        $this->replies['create'] = self::api(null, 1, 'Order could not be created');
        // /ccies spent 1 and each Try again spends a create weight (50) before the
        // provider answers, so the fourth press would pass the 200 soft cap.
        self::assertSame(502, $this->createSwap($engine)[0]);
        self::assertSame(502, $this->createSwap($engine)[0]);
        self::assertSame(502, $this->createSwap($engine)[0]);
        $creates = count(array_keys($this->calls, 'create', true));
        [$status, $body] = $this->createSwap($engine);
        self::assertSame(503, $status, json_encode($body, JSON_THROW_ON_ERROR));
        self::assertSame('INTERNAL', $body['code']);
        self::assertSame('The swap provider is rate limited. Please try again shortly.', $body['message']);
        self::assertTrue($body['retryable']);
        self::assertSame($creates, count(array_keys($this->calls, 'create', true)), 'the budget refused before the provider');
    }

    /** @return iterable<string, array{0: array{status: int, body: string}|\Throwable, 1: string}> */
    public static function outages(): iterable
    {
        yield 'provider 429' => [['status' => 429, 'body' => '{"code":429,"msg":"Too many requests"}'], 'The swap provider is rate limited. Please try again shortly.'];
        yield 'provider 502' => [['status' => 502, 'body' => 'bad gateway'], 'The swap provider is temporarily unreachable. Please try again shortly.'];
        yield 'connection refused' => [new TransportException('connection refused'), 'The swap provider is temporarily unreachable. Please try again shortly.'];
        yield 'timeout' => [new TransportException('timed out', true), 'The swap provider is temporarily unreachable. Please try again shortly.'];
    }

    /** @param array{status: int, body: string}|\Throwable $reply */
    #[\PHPUnit\Framework\Attributes\DataProvider('outages')]
    public function testAProviderOutageOr429IsARetryable503(array|\Throwable $reply, string $message): void
    {
        $engine = $this->engine();
        $this->replies['create'] = $reply;
        [$status, $body] = $this->createSwap($engine);
        self::assertSame(503, $status, json_encode($body, JSON_THROW_ON_ERROR));
        self::assertSame('INTERNAL', $body['code']);
        self::assertSame($message, $body['message']);
        self::assertTrue($body['retryable']);
    }

    /**
     * The rates feed is the provider too. Down, or answering with no rate in it,
     * the quote route answers the retryable 503, and the same again while the
     * failure is remembered. Both used to be "Internal server error.".
     *
     * @param array{status: int, body: string}|\Throwable $rates
     */
    #[\PHPUnit\Framework\Attributes\DataProvider('ratesOutages')]
    public function testARatesOutageIsARetryable503OnTheQuoteRouteEveryTime(array|\Throwable $rates): void
    {
        $engine = $this->engine();
        $this->replies['fixed.xml'] = $rates;
        foreach ([1, 2, 3] as $press) {
            [$status, $body] = $this->post($engine, '/swaps/quote', ['reference' => 'order-swap', 'pay_in_asset' => 'USDT_TRON']);
            self::assertSame(503, $status, "press {$press}: " . json_encode($body, JSON_THROW_ON_ERROR));
            self::assertSame(['code', 'message', 'request_id', 'retryable'], array_keys($body));
            self::assertSame('INTERNAL', $body['code']);
            self::assertSame('The swap provider is temporarily unreachable. Please try again shortly.', $body['message']);
            self::assertTrue($body['retryable']);
        }
        self::assertSame(1, count(array_keys($this->calls, 'fixed.xml', true)), 'the provider is asked once; the failure is remembered');
        self::assertStringNotContainsString('Just a moment', json_encode($body, JSON_THROW_ON_ERROR));
    }

    /** @return iterable<string, array{0: array{status: int, body: string}|\Throwable}> */
    public static function ratesOutages(): iterable
    {
        yield 'error status' => [['status' => 503, 'body' => 'upstream error']];
        yield 'connection refused' => [new TransportException('connection refused')];
        yield 'an HTML page' => [['status' => 200, 'body' => '<!doctype html><html><body>Just a moment...</body></html>']];
        yield 'an empty body' => [['status' => 200, 'body' => '']];
        yield 'an empty list' => [['status' => 200, 'body' => '<rates></rates>']];
    }

    private const RATES_XML = '<rates><item><from>USDTTRC</from><to>BTCLN</to><in>1 USDTTRC</in><out>0.00001 BTCLN</out><amount>1000</amount><minamount>10 USDTTRC</minamount><maxamount>5000 USDTTRC</maxamount><tofee>0.000001 BTC</tofee></item></rates>';

    /** @var array<string, string> what each provider host does now: ok, rates-down, rates-empty or down */
    private array $hosts = [];
    /** @var array<string, list<array<string, mixed>>> a host's own currency list, when it differs */
    private array $ccies = [];
    /** @var list<string> "host path" of every provider call */
    private array $hostCalls = [];
    private int $now = 1_700_000_000;

    /**
     * A primary and a backup whose behaviour and clock a test changes while the
     * service runs (the JS suite's createChangingService).
     */
    private function changingService(): Service
    {
        $this->hosts = ['primary.example' => 'ok', 'backup.example' => 'ok'];
        $clock = fn (): int => $this->now;
        $transport = new CallableTransport(function (string $method, string $url, array $headers, ?string $body): array {
            $host = (string) parse_url($url, PHP_URL_HOST);
            $path = substr($url, strrpos($url, '/') + 1);
            $mode = $this->hosts[$host];
            $this->hostCalls[] = "{$host} {$path}";
            if ($mode === 'down') {
                throw new TransportException("connection refused by {$host}");
            }
            return match ($path) {
                'fixed.xml' => match ($mode) {
                    'rates-down' => ['status' => 503, 'body' => 'upstream error'],
                    'rates-empty' => ['status' => 200, 'body' => '<html><body>Just a moment...</body></html>'],
                    default => ['status' => 200, 'body' => self::RATES_XML],
                },
                'ccies' => self::api(['ccies' => $this->ccies[$host] ?? [
                    ['code' => 'USDTTRC', 'coin' => 'USDT', 'network' => 'TRC20', 'recv' => true, 'send' => true],
                    ['code' => 'BTCLN', 'coin' => 'BTC', 'network' => 'Lightning', 'recv' => true, 'send' => true],
                ]]),
                'create' => self::api([
                    'id' => "ORDER-{$host}", 'token' => 'fixture-private-token', 'status' => 'NEW',
                    'from' => ['address' => 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb', 'amount' => '20.1', 'usd' => '20.10'],
                    'to' => ['usd' => '19.90'],
                    'time' => ['expiration' => $this->now + 550],
                ]),
                default => ['status' => 404, 'body' => ''],
            };
        });
        $providers = [
            new FixedFloatProvider('synthetic-key', 'synthetic-secret', 'primary-example', 'https://primary.example', null, $transport, $clock),
            new FixedFloatProvider('synthetic-key', 'synthetic-secret', 'backup-example', 'https://backup.example', null, $transport, $clock),
        ];
        return new Service(new FakeWallet($clock), false, $providers, ['USD'], $clock, env: [], logger: $this->logger());
    }

    /** @return array<string, mixed> */
    private static function quote(Service $service): array
    {
        return $service->quoteSwap(['amount' => ['sats' => 20_000], 'pay_in_asset' => 'USDT_TRON']);
    }

    /** @return list<string> */
    private function callsTo(string $host, ?string $path = null): array
    {
        return array_values(array_filter($this->hostCalls, static fn (string $call): bool => $path === null ? str_starts_with($call, "{$host} ") : $call === "{$host} {$path}"));
    }

    /**
     * A provider's currency list is cached for a day and served for two more
     * after a failed refresh, so "the list answered" says nothing about the
     * provider now. The payment-method list already judged a provider by its
     * whole catalog (currencies and rates); the quote and the order follow the
     * same provider, the one whose options the payer was shown.
     */
    #[\PHPUnit\Framework\Attributes\DataProvider('primaryOutages')]
    public function testAPrimaryThatFailsAfterItsCurrencyListWasCachedHandsTheQuoteAndTheOrderToTheBackup(string $outage): void
    {
        $service = $this->changingService();
        self::assertSame('primary-example', self::quote($service)['provider']);
        self::assertSame([], $this->callsTo('backup.example'));

        $this->hosts['primary.example'] = $outage;
        $this->now += 3600; // the rates are due again; the currency list is not

        $shown = array_column($service->listSwapOptions(20_000_000), null, 'pay_in_asset')['USDT_TRON'];
        self::assertSame('backup-example', $shown['provider']);

        $quoted = self::quote($service);
        self::assertSame('backup-example', $quoted['provider']);
        self::assertTrue($quoted['available']);

        $swap = $service->createSwap(['reference' => "order-{$outage}", 'amount' => ['sats' => 20_000], 'pay_in_asset' => 'USDT_TRON']);
        self::assertSame('backup-example', $swap['provider']);
        self::assertSame([], $this->callsTo('primary.example', 'create'), 'no order is asked of the provider that is away');

        // Back again: the primary takes the next quote once its rates are due.
        $this->hosts['primary.example'] = 'ok';
        $this->now += 3600;
        self::assertSame('primary-example', self::quote($service)['provider']);
    }

    /** @return iterable<string, array{0: string}> */
    public static function primaryOutages(): iterable
    {
        yield 'its rates feed is down' => ['rates-down'];
        yield 'its rates feed answers with no rate in it' => ['rates-empty'];
        yield 'it is down' => ['down'];
    }

    public function testARatesOutageWithNoBackupToTurnToIsARetryable503OnEveryCall(): void
    {
        $service = $this->changingService();
        self::quote($service);
        $this->hosts = ['primary.example' => 'rates-down', 'backup.example' => 'down'];
        $this->now += 3600;
        // The second call is answered from the remembered failure, not a new fetch:
        // it must be the same answer, not "Internal server error.".
        foreach ([0, 5] as $later) {
            $this->now += $later;
            try {
                self::quote($service);
                self::fail('the quote was answered without rates');
            } catch (\OpenReceive\Server\Errors\ServiceError $error) {
                self::assertSame(503, $error->status);
                self::assertTrue($error->retryable);
                self::assertStringContainsString('temporarily unreachable', $error->getMessage());
            }
        }
        self::assertCount(2, $this->callsTo('primary.example', 'fixed.xml'), 'one fetch when the service started, one when the rates were due');
        // The currency list still answers from its cache, so an order is still
        // asked of the primary, as before: its rates feed is not needed for one.
        $swap = $service->createSwap(['reference' => 'order-rates-only', 'amount' => ['sats' => 20_000], 'pay_in_asset' => 'USDT_TRON']);
        self::assertSame('primary-example', $swap['provider']);
    }

    public function testAHealthyBackupThatDoesNotListTheAssetDoesNotTakeItFromThePrimary(): void
    {
        $service = $this->changingService();
        self::quote($service);
        $this->hosts['primary.example'] = 'rates-down';
        $this->now += 3600;
        // The backup learns its list now, without USDT.
        $this->ccies['backup.example'] = [
            ['code' => 'USDCSOL', 'coin' => 'USDC', 'network' => 'SOL', 'recv' => true, 'send' => true],
            ['code' => 'BTCLN', 'coin' => 'BTC', 'network' => 'Lightning', 'recv' => true, 'send' => true],
        ];
        try {
            self::quote($service);
            self::fail('the quote was answered without rates');
        } catch (\OpenReceive\Server\Errors\ServiceError $error) {
            self::assertSame(503, $error->status);
        }
        $swap = $service->createSwap(['reference' => 'order-backup-lacks', 'amount' => ['sats' => 20_000], 'pay_in_asset' => 'USDT_TRON']);
        self::assertSame('primary-example', $swap['provider']);
        self::assertSame([], $this->callsTo('backup.example', 'create'));
    }

    public function testAQuoteTheProviderCouldNotAnswerIsARetryable503(): void
    {
        $quoting = new class implements SwapProvider {
            public ?\Throwable $failure = null;
            public function name(): string { return 'ff-io'; }
            public function supportedPayInAssets(): array { return ['USDT_TRON']; }
            public function payInAssetCatalog(): array { return []; }
            public function invoiceExpirySeconds(?string $payInAsset = null): int { return 1800; }
            public function quote(string $payInAsset, int $invoiceAmountMsats): array { throw $this->failure ?? new \LogicException('unset'); }
            public function createSwap(string $payInAsset, string $bolt11, int $invoiceAmountMsats): array { throw new \LogicException('not created'); }
            public function getStatus(array $order): array { throw new \LogicException('not polled'); }
            public function requestRefund(array $order, string $refundAddress): void {}
        };
        $service = new Service(new FakeWallet(), false, [$quoting], ['USD'], logger: $this->logger());
        $quote = static fn (): array => $service->quoteSwap(['amount' => ['sats' => 20_000], 'pay_in_asset' => 'USDT_TRON']);
        foreach ([['timeout', null, 503], ['http', 502, 503], ['rate_limited', 429, 503], ['api', null, 502]] as [$kind, $httpStatus, $status]) {
            $quoting->failure = new \OpenReceive\Swap\FixedFloatApiError('ccies', $kind, "FixedFloat ccies {$kind}", $httpStatus);
            try {
                $quote();
                self::fail('the quote failure was not mapped');
            } catch (\OpenReceive\Server\Errors\ServiceError $error) {
                self::assertSame($status, $error->status, $kind);
                self::assertSame($status === 503 ? true : null, $error->retryable, $kind);
            }
        }
    }

    public function testStatusAndRefundCallsMapTheSameWay(): void
    {
        $engine = $this->engine();
        [$status, $body] = $this->createSwap($engine);
        self::assertSame(201, $status, json_encode($body, JSON_THROW_ON_ERROR));
        $hash = $body['swap']['payment_hash'];
        $this->replies['order'] = self::api(null, 1, 'Order not found');
        [$status, $body] = $this->post($engine, '/swaps/status', ['reference' => 'order-swap', 'payment_hash' => $hash]);
        self::assertSame(502, $status);
        self::assertSame('The swap provider refused this request.', $body['message']);
        $this->replies['order'] = ['status' => 503, 'body' => ''];
        [$status, $body] = $this->post($engine, '/swaps/refunds', ['reference' => 'order-swap', 'payment_hash' => $hash, 'refund_address' => 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf']);
        self::assertSame(503, $status);
        self::assertTrue($body['retryable']);
    }

    public function testACreateTheGuardWouldRefuseIsRefusedBeforeAnInvoiceIsMade(): void
    {
        $engine = $this->engine();
        $this->replies['create'] = self::api(null, 1, 'Order could not be created');
        // /ccies spent 1 and each refused create 50, so a fourth create would pass the 200 soft cap.
        self::assertSame(502, $this->createSwap($engine)[0]);
        self::assertSame(502, $this->createSwap($engine)[0]);
        self::assertSame(502, $this->createSwap($engine)[0]);
        self::assertCount(3, $this->wallet->listInvoices(), 'a create the provider answers needs its invoice first');
        $creates = count(array_keys($this->calls, 'create', true));
        for ($attempt = 0; $attempt < 2; $attempt++) {
            [$status, $body] = $this->createSwap($engine);
            self::assertSame(503, $status, json_encode($body, JSON_THROW_ON_ERROR));
            self::assertSame('The swap provider is rate limited. Please try again shortly.', $body['message']);
            self::assertTrue($body['retryable']);
        }
        self::assertCount(3, $this->wallet->listInvoices(), 'a refused swap made no invoice');
        self::assertSame($creates, count(array_keys($this->calls, 'create', true)), 'and reached no provider');
        self::assertSame([], $this->repository->listForReference('order-swap'));
        // Two refusals, one log line: status polls must not bury the log.
        $lines = $this->rateLimitLines();
        self::assertCount(1, $lines);
        self::assertSame('warning', $lines[0]['level']);
        self::assertSame('swap.provider.rate_limited: Swap provider call refused locally: this process reached the per-minute limit it keeps for FixedFloat.', $lines[0]['message']);
        self::assertSame(['provider' => 'fixedfloat', 'path' => 'create', 'reason' => 'exhausted', 'used' => 151, 'gate' => 200], $lines[0]['context']);
    }

    public function testARateRefusalIsLoggedOnceAMinutePerCauseAndAnUnguardedProviderIsNotAsked(): void
    {
        $now = 1_700_000_000;
        $clock = static function () use (&$now): int {
            return $now;
        };
        // A custom provider: it takes the guard the service attaches and answers the check from it.
        $guarded = new class implements SwapProvider, SwapProviderRuntime, GuardedSwapProvider {
            public ?WeightBudget $budget = null;
            public int $creates = 0;
            public function name(): string { return 'ff-io'; }
            public function supportedPayInAssets(): array { return ['USDT_TRON']; }
            public function payInAssetCatalog(): array { return []; }
            public function invoiceExpirySeconds(?string $payInAsset = null): int { return 1800; }
            public function quote(string $payInAsset, int $invoiceAmountMsats): array { throw new \LogicException('not quoted'); }
            public function createSwap(string $payInAsset, string $bolt11, int $invoiceAmountMsats): array
            {
                $this->creates++;
                throw new \LogicException('the provider must not be asked');
            }
            public function getStatus(array $order): array { throw new \LogicException('not polled'); }
            public function requestRefund(array $order, string $refundAddress): void {}
            public function attachSwapCache(TransientCache $cache): void {}
            public function attachWeightBudget(WeightBudget $budget): void { $this->budget = $budget; }
            public function limits(): SwapProviderLimits { return SwapProviderLimits::fixedFloat(); }
            public function assertCreateAvailable(): void { $this->budget?->assertAvailable('create'); }
        };
        $wallet = new FakeWallet($clock);
        $service = new Service($wallet, false, [$guarded], ['USD'], $clock, logger: $this->logger());
        $budget = $guarded->budget;
        self::assertNotNull($budget);
        self::assertSame('fixedfloat', $budget->limits()->profile, 'the service builds the guard from the provider\'s limits');
        $refuse = static function (Service $service): void {
            try {
                $service->createSwap(['reference' => 'order-busy', 'amount' => ['sats' => 20_000], 'pay_in_asset' => 'USDT_TRON']);
                self::fail('the swap was not refused');
            } catch (\OpenReceive\Server\Errors\ServiceError $error) {
                self::assertSame(503, $error->status);
                self::assertSame('The swap provider is rate limited. Please try again shortly.', $error->getMessage());
                self::assertTrue($error->retryable);
            }
        };
        for ($i = 0; $i < 4; $i++) {
            $budget->reserve('create');
        }
        $refuse($service);
        $refuse($service);
        self::assertCount(1, $this->rateLimitLines());
        self::assertSame(
            "swap.provider.rate_limited: Swap provider call refused locally: this process reached the per-minute limit it keeps for FixedFloat.",
            $this->rateLimitLines()[0]['message'],
        );
        self::assertSame(
            ['provider' => 'ff-io', 'path' => 'create', 'reason' => 'exhausted', 'used' => 200, 'gate' => 200],
            $this->rateLimitLines()[0]['context'],
        );
        // Another cause is its own line: the provider's 429 started a stand-off.
        $budget->markRateLimited('create', 200);
        $refuse($service);
        $refuse($service);
        $lines = $this->rateLimitLines();
        self::assertCount(2, $lines);
        self::assertSame("swap.provider.rate_limited: Swap provider call refused locally: standing off after the provider's 429.", $lines[1]['message']);
        self::assertSame('backoff', $lines[1]['context']['reason']);
        self::assertSame($now + 200, $lines[1]['context']['backoff_until']);
        // The same cause is said again a minute later, not before.
        $now += 59;
        $refuse($service);
        self::assertCount(2, $this->rateLimitLines());
        $now += 1;
        $refuse($service);
        self::assertCount(3, $this->rateLimitLines());
        self::assertSame([], $wallet->listInvoices(), 'no refused swap made an invoice');
        self::assertSame(0, $guarded->creates);

        // A provider without the check is not asked: its create makes the invoice, then reserves.
        $this->records = [];
        $unguarded = new class implements SwapProvider, SwapProviderRuntime {
            public ?WeightBudget $budget = null;
            public function name(): string { return 'custom'; }
            public function supportedPayInAssets(): array { return ['USDT_TRON']; }
            public function payInAssetCatalog(): array { return []; }
            public function invoiceExpirySeconds(?string $payInAsset = null): int { return 1800; }
            public function quote(string $payInAsset, int $invoiceAmountMsats): array { throw new \LogicException('not quoted'); }
            public function createSwap(string $payInAsset, string $bolt11, int $invoiceAmountMsats): array
            {
                $this->budget?->reserve('create');
                throw new \LogicException('the spent guard must refuse this create');
            }
            public function getStatus(array $order): array { throw new \LogicException('not polled'); }
            public function requestRefund(array $order, string $refundAddress): void {}
            public function attachSwapCache(TransientCache $cache): void {}
            public function attachWeightBudget(WeightBudget $budget): void { $this->budget = $budget; }
        };
        $wallet = new FakeWallet($clock);
        $service = new Service($wallet, false, [$unguarded], ['USD'], $clock, logger: $this->logger());
        self::assertSame('provider-only', $unguarded->budget?->limits()->profile, 'a provider that states no limits is never counted locally');
        for ($i = 0; $i < 500; $i++) {
            $unguarded->budget?->reserve('create');
        }
        // Only the provider's own 429 stops it.
        $unguarded->budget?->markRateLimited('create', 30);
        $refuse($service);
        self::assertCount(1, $wallet->listInvoices());
        self::assertCount(1, $this->rateLimitLines());
        self::assertSame(
            ['provider' => 'custom', 'path' => 'create', 'reason' => 'backoff', 'backoff_until' => $now + 30],
            $this->rateLimitLines()[0]['context'],
        );
    }

    public function testAProvider429IsLoggedOnceAMinuteWithTheProvidersOwnWords(): void
    {
        $engine = $this->engine();
        $this->replies['create'] = ['status' => 429, 'headers' => ['retry-after' => '90'], 'body' => '{"code":429,"msg":"Too many requests"}'];
        self::assertSame(503, $this->createSwap($engine)[0]);
        $lines = $this->rateLimitLines();
        self::assertCount(1, $lines);
        self::assertSame('swap.provider.rate_limited: The swap provider answered 429 (rate limited); new calls stand off until its wait is over.', $lines[0]['message']);
        self::assertStringContainsString('Too many requests', $lines[0]['context']['error']);
        // The next press is refused by the stand-off the 429 started, for the wait it named.
        self::assertSame(503, $this->createSwap($engine)[0]);
        $lines = $this->rateLimitLines();
        self::assertCount(2, $lines);
        self::assertSame(['provider' => 'fixedfloat', 'path' => 'create', 'reason' => 'backoff', 'used' => 0, 'gate' => 200, 'backoff_until' => 1_700_000_090], $lines[1]['context']);
        self::assertCount(1, $this->wallet->listInvoices(), 'only the create the provider answered made an invoice');
    }
}
