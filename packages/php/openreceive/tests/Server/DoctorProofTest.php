<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Server;

use OpenReceive\Host;
use OpenReceive\Hosts\AllowAllAuthorize;
use OpenReceive\Hosts\LoggingOnPaid;
use OpenReceive\Nwc\NwcRequestError;
use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Nwc\WalletUnavailableError;
use OpenReceive\Server\Doctor;
use OpenReceive\Server\Service;
use OpenReceive\Tests\Support\MemorySharedCache;
use PHPUnit\Framework\TestCase;
use Psr\Log\AbstractLogger;
use RuntimeException;

/** A wallet publishes its methods for anyone, so only a signed request can show a wrong secret. */
final class DoctorProofTest extends TestCase
{
    public function testTheProofReadsOneHistoryRowAndMakesNothing(): void
    {
        $wallet = $this->createMock(ReceiveNwcClient::class);
        $wallet->expects(self::once())->method('listTransactions')->with(['limit' => 1])->willReturn(['transactions' => []]);
        $wallet->expects(self::never())->method('makeInvoice');
        Doctor::proveCodeAccepted($wallet);
    }

    public function testARefusedCodeIsNamed(): void
    {
        $wallet = $this->createStub(ReceiveNwcClient::class);
        $wallet->method('listTransactions')->willThrowException(new NwcRequestError('UNAUTHORIZED', 'this public key has no wallet connected'));
        $this->expectExceptionMessage('the wallet refused this code (UNAUTHORIZED)');
        Doctor::proveCodeAccepted($wallet);
    }

    public function testASilentWalletIsNamed(): void
    {
        $wallet = $this->createStub(ReceiveNwcClient::class);
        $wallet->method('listTransactions')->willThrowException(new WalletUnavailableError('The wallet did not answer in time.'));
        $this->expectExceptionMessage('did not answer a signed request');
        Doctor::proveCodeAccepted($wallet);
    }

    public function testAnAnonymousHostIsReportedWithoutANulByte(): void
    {
        $host = new class implements Host {
            use AllowAllAuthorize;
            use LoggingOnPaid;

            public function amountFor(string $reference): ?array
            {
                return null;
            }
        };
        $report = implode("\n", Doctor::report([], $host));
        self::assertStringContainsString('host:             an anonymous class', $report);
        self::assertStringNotContainsString("\0", $report);
    }

    /** A wallet that can spend, let through by the override: `$logs` collects what the service logs. */
    private function spendCapableService(array &$logs, ?MemorySharedCache $cache = null): Service
    {
        $wallet = $this->createStub(ReceiveNwcClient::class);
        $wallet->method('preflight')->willReturn(['methods' => ['make_invoice', 'list_transactions', 'pay_invoice'], 'encryption' => ['nip04']]);
        $wallet->method('listTransactions')->willReturn(['transactions' => []]);
        $logger = new class ($logs) extends AbstractLogger {
            /** @param list<string> $lines */
            public function __construct(private array &$lines)
            {
            }

            public function log($level, string|\Stringable $message, array $context = []): void
            {
                $this->lines[] = "{$level}: {$message}";
            }
        };
        return new Service($wallet, false, [], allowSpendCapableWallet: true, logger: $logger, sharedCache: $cache);
    }

    public function testTheSpendOverrideIsNeverQuiet(): void
    {
        $logs = [];
        $service = $this->spendCapableService($logs);
        self::assertSame(['pay_invoice'], $service->spendCapableMethods());
        self::assertCount(1, $logs);
        self::assertStringStartsWith('error: nwc.spend_capability_advertised: This NWC connection is NOT receive-only', $logs[0]);
        self::assertStringContainsString('pay_invoice', $logs[0]);
        self::assertStringContainsString('the spend-capable override is explicitly set', $logs[0]);

        $report = Doctor::report([], null, static fn (): Service => $service);
        self::assertStringContainsString('wallet preflight: FAILED — reachable but SPEND-CAPABLE (override active)', implode("\n", $report));
        self::assertStringNotContainsString('is receive-only', implode("\n", $report));
        self::assertTrue(Doctor::failed($report));
    }

    public function testAReceiveOnlyWalletIsNotWarnedAbout(): void
    {
        $wallet = $this->createStub(ReceiveNwcClient::class);
        $wallet->method('preflight')->willReturn(['methods' => ['make_invoice', 'list_transactions'], 'encryption' => ['nip04']]);
        $wallet->method('listTransactions')->willReturn(['transactions' => []]);
        $service = new Service($wallet, false, [], allowSpendCapableWallet: true);
        self::assertSame([], $service->spendCapableMethods());
        self::assertStringContainsString('wallet preflight: ok — the wallet answered and is receive-only', implode("\n", Doctor::report([], null, static fn (): Service => $service)));
    }

    /** PHP builds the service on every request: with a shared cache the warning is one line per interval. */
    public function testTheSpendOverrideWarningIsNotRepeatedOnEveryRequest(): void
    {
        $logs = [];
        $cache = new MemorySharedCache();
        $this->spendCapableService($logs, $cache);
        $this->spendCapableService($logs, $cache);
        $this->spendCapableService($logs, $cache);
        self::assertCount(1, $logs);
        self::assertSame(Service::SPEND_OVERRIDE_WARNING_INTERVAL_SECONDS, $cache->entries['openreceive:spend_override_warned']['ttl']);
    }

    public function testAnyOtherFailureIsLeftAlone(): void
    {
        $wallet = $this->createStub(ReceiveNwcClient::class);
        $wallet->method('listTransactions')->willThrowException(new RuntimeException('something else'));
        $this->expectExceptionMessage('something else');
        Doctor::proveCodeAccepted($wallet);
    }
}
