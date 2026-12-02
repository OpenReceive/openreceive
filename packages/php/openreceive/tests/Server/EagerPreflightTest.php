<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Server;

use OpenReceive\ConfigurationError;
use OpenReceive\Nwc\NwcRequestError;
use OpenReceive\Nwc\WalletUnavailableError;
use OpenReceive\Server\EagerPreflight;
use OpenReceive\Server\Errors\SpendCapableWalletError;
use OpenReceive\Server\Errors\WalletPreflightError;
use OpenReceive\Tests\Support\MemorySharedCache;
use PHPUnit\Framework\TestCase;

final class EagerPreflightTest extends TestCase
{
    public function testOnlyAWalletThatDidNotAnswerIsTransient(): void
    {
        self::assertTrue(EagerPreflight::isTransient(new WalletPreflightError('could not read wallet info.', new WalletUnavailableError())));
        self::assertTrue(EagerPreflight::isTransient(new WalletPreflightError('could not read wallet info.', new NwcRequestError('RATE_LIMITED', 'slow down'))));
        self::assertTrue(EagerPreflight::isTransient(new WalletPreflightError('could not read wallet info.', new \RuntimeException('socket closed'))));
        // Answers that refuse the wallet stay fatal.
        self::assertFalse(EagerPreflight::isTransient(new SpendCapableWalletError(['pay_invoice'])));
        self::assertFalse(EagerPreflight::isTransient(new WalletPreflightError('the wallet does not advertise make_invoice and list_transactions.')));
        self::assertFalse(EagerPreflight::isTransient(new WalletPreflightError('could not read wallet info.', new NwcRequestError('UNAUTHORIZED', 'no wallet'))));
        self::assertFalse(EagerPreflight::isTransient(new ConfigurationError('NWC_URI is not set')));
    }

    public function testASpendCapableWalletStillStopsTheBoot(): void
    {
        $this->expectException(SpendCapableWalletError::class);
        EagerPreflight::run(static function (): never { throw new SpendCapableWalletError(['pay_invoice']); });
    }

    public function testAnUnreachableWalletStandsOffInsteadOfThrowing(): void
    {
        $cache = new MemorySharedCache();
        $calls = 0;
        $build = static function () use (&$calls): never {
            $calls++;
            throw new WalletPreflightError('could not read wallet info.', new WalletUnavailableError());
        };
        self::assertFalse(EagerPreflight::run($build, null, $cache));
        self::assertFalse(EagerPreflight::run($build, null, $cache));
        self::assertSame(1, $calls, 'the second boot within the stand-off does not wait on the relay again');
        self::assertTrue(EagerPreflight::run(static fn (): bool => true));
    }
}
