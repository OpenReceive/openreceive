<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Server;

use OpenReceive\Nwc\NwcRequestError;
use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Nwc\WalletUnavailableError;
use OpenReceive\Server\Errors\HttpError;
use OpenReceive\Server\Errors\WalletPreflightError;
use OpenReceive\Server\RequestHandler;
use OpenReceive\Server\Service;
use OpenReceive\Testing\FakeSwapProvider;
use OpenReceive\Testing\FakeWallet;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use Psr\Log\AbstractLogger;

final class BoundarySafetyTest extends TestCase
{
    private function handler(Service $service, array $resolved = [], ?\Psr\Log\LoggerInterface $logger = null): RequestHandler
    {
        return new RequestHandler($service, static fn (): bool => true, static fn (): array => $resolved,
            static fn () => null, static fn () => null, logger: $logger);
    }

    public function testPublicErrorsAndDiagnosticContextExcludeNestedCredentials(): void
    {
        $logger = new class extends AbstractLogger {
            public array $events = [];
            public function log($level, string|\Stringable $message, array $context = []): void { $this->events[] = [$message, $context]; }
        };
        $handler = $this->handler(new Service(new FakeWallet(), false, []), logger: $logger);
        $error = new HttpError(503, 'WALLET_UNAVAILABLE', 'via NOSTR+WALLETCONNECT:invalid-fixture?secret=invalid-secret', true,
            ['provider_token' => 'invalid-token', 'cause' => ['stack' => 'invalid-secret']]);
        [$status, , $body] = $handler->errorResponse($error, 'safe-request');
        self::assertSame(503, $status);
        self::assertSame('WALLET_UNAVAILABLE', $body['code']);
        self::assertTrue($body['retryable']);
        self::assertSame('via [REDACTED_NWC]', $body['message']);
        self::assertArrayNotHasKey('details', $body);
        self::assertSame('invalid-token', $error->details['provider_token'], 'projection must not alter its source');
        $handler->errorResponse(new \RuntimeException('invalid-secret'), 'safe-request');
        self::assertCount(1, $logger->events);
        self::assertStringNotContainsString('invalid-secret', json_encode($logger->events));
        self::assertSame([], $logger->events[0][1], 'no raw exception attached to the host logger');
    }

    /** @return iterable<string, array{\Throwable, int, string, bool, string}> */
    public static function walletFailures(): iterable
    {
        yield 'the wallet refuses, in its own words' => [
            new NwcRequestError('RATE_LIMITED', 'relay wss://relay.internal.example:4848 throttled node lnd-7: too many htlcs'),
            503, 'RATE_LIMITED', true, 'NWC wallet service rate limited this request.',
        ];
        yield 'a transport failure that names the relay' => [
            new \RuntimeException('Connection to wss://relay.internal.example:4848 refused'),
            502, 'OTHER', false, 'NWC wallet service returned an unknown error.',
        ];
    }

    /** What a wallet or relay says can name a relay or quote a node's own error: the payer gets the code's fixed sentence. */
    #[DataProvider('walletFailures')]
    public function testAWalletFailureReachesThePayerAsTheFixedSentenceForItsCode(\Throwable $failure, int $expectedStatus, string $code, bool $retryable, string $sentence): void
    {
        $wallet = new class ($failure) implements ReceiveNwcClient {
            public function __construct(private readonly \Throwable $failure) {}
            public function preflight(): array { return ['methods' => ['make_invoice', 'list_transactions'], 'encryption' => ['nip04']]; }
            public function makeInvoice(array $request): array { throw $this->failure; }
            public function listTransactions(array $request): array { return ['transactions' => []]; }
            public function subscribeNotifications(callable $handler, ?callable $onIdle = null): void {}
        };
        $logger = new class extends AbstractLogger {
            public array $lines = [];
            public function log($level, string|\Stringable $message, array $context = []): void { $this->lines[] = "{$level}: {$message}"; }
        };
        $handler = $this->handler(new Service($wallet, false, []), ['amount' => ['sats' => 21]], $logger);
        [$status, , $body] = $handler->createCheckout('{"reference":"order"}', ['CONTENT_TYPE' => 'application/json'], 'request-7');
        self::assertSame($expectedStatus, $status);
        self::assertSame($code, $body['code']);
        self::assertSame($retryable, $body['retryable']);
        self::assertSame($sentence, $body['message']);
        self::assertStringNotContainsString('relay.internal.example', json_encode($body, JSON_THROW_ON_ERROR));
        self::assertStringNotContainsString('lnd-7', json_encode($body, JSON_THROW_ON_ERROR));
        self::assertCount(1, $logger->lines, 'the merchant still reads what the wallet said');
        self::assertStringStartsWith("warning: [openreceive] wallet call failed with {$code} (request_id=request-7): ", $logger->lines[0]);
        self::assertStringContainsString('relay.internal.example', $logger->lines[0]);
    }

    public function testAPreflightTheRelayDidNotAnswerKeepsThatCause(): void
    {
        $wallet = new class implements ReceiveNwcClient {
            public function preflight(): array { throw new WalletUnavailableError('Configured NWC relays are unavailable.'); }
            public function makeInvoice(array $request): array { throw new \LogicException('must not mint'); }
            public function listTransactions(array $request): array { return ['transactions' => []]; }
            public function subscribeNotifications(callable $handler, ?callable $onIdle = null): void {}
        };
        try {
            new Service($wallet, false, []);
            self::fail('a wallet that cannot be read must fail preflight');
        } catch (WalletPreflightError $error) {
            // A host tells "the relay did not answer" from "the code is wrong" by the cause, not the text.
            self::assertInstanceOf(WalletUnavailableError::class, $error->getPrevious());
            self::assertStringContainsString('could not read wallet info (WalletUnavailableError: Configured NWC relays are unavailable.)', $error->getMessage());
        }
    }

    public function testInvalidHostAmountsAre500BeforeAnyWalletMint(): void
    {
        $wallet = new class implements ReceiveNwcClient {
            public int $mints = 0;
            public function preflight(): array { return ['methods' => ['make_invoice', 'list_transactions'], 'encryption' => ['nip04']]; }
            public function makeInvoice(array $request): array { $this->mints++; throw new \LogicException('must not mint'); }
            public function listTransactions(array $request): array { return ['transactions' => []]; }
            public function subscribeNotifications(callable $handler, ?callable $onIdle = null): void {}
        };
        foreach ([['sats' => 0], ['sats' => 1.5], ['currency' => 'USD', 'value' => -1], ['currency' => 'INVALID', 'value' => '1']] as $amount) {
            $handler = $this->handler(new Service($wallet, false, []), ['amount' => $amount]);
            [$status, , $body] = $handler->createCheckout('{"reference":"order"}', ['CONTENT_TYPE' => 'application/json'], 'request');
            self::assertSame(500, $status);
            self::assertSame('INTERNAL', $body['code']);
        }
        self::assertSame(0, $wallet->mints);
    }

    public function testIncompleteRefundNetworkFailsBeforeProviderIo(): void
    {
        $provider = new FakeSwapProvider();
        $service = new Service(new FakeWallet(), false, [$provider]);
        foreach ([null, 'UNKNOWN_NETWORK'] as $asset) {
            $data = ['version' => 1, 'provider_order' => ['provider' => $provider->name(), 'provider_order_id' => 'synthetic-order']];
            if ($asset !== null) $data['provider_order']['pay_in_asset'] = $asset;
            $handler = $this->handler($service, ['payment_hash' => str_repeat('a', 64), 'swap_data' => $data]);
            [$status, , $body] = $handler->refundSwap(json_encode(['reference' => 'order', 'payment_hash' => str_repeat('a', 64), 'refund_address' => 'invalid-address']), ['CONTENT_TYPE' => 'application/json'], 'request');
            self::assertSame(500, $status);
            self::assertSame('INTERNAL', $body['code']);
        }
        self::assertSame(0, $provider->counters()['status_calls']);
        self::assertSame([], $provider->counters()['refund_calls']);
    }
}
