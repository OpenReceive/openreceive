<?php

declare(strict_types=1);

namespace OpenReceive\Laravel\Tests;

use Illuminate\Cache\ArrayStore;
use Illuminate\Cache\Repository;
use OpenReceive\Laravel\Wallet\CachedWalletInfo;
use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Server\Service;
use OpenReceive\Testing\FakeWallet;
use PHPUnit\Framework\TestCase as PlainTestCase;

final class CachedWalletInfoTest extends PlainTestCase
{
    public function testTwoCodesForOneWalletKeyAndRelayDoNotShareAnAnswer(): void
    {
        // A wallet service can issue a receive-only code and a spend-capable one for the same
        // wallet key and relay. The second must never be served what the first was told.
        $code = static fn (string $secret): string => 'nostr+walletconnect://' . str_repeat('a', 64) . '?relay=wss://relay.example&secret=' . str_repeat($secret, 64);
        self::assertNotSame(CachedWalletInfo::keyFor($code('1')), CachedWalletInfo::keyFor($code('2')));
        self::assertSame(CachedWalletInfo::keyFor($code('1')), CachedWalletInfo::keyFor(' ' . $code('1') . "\n"));
        self::assertStringStartsWith('openreceive:wallet-info:', CachedWalletInfo::keyFor($code('1')));
        self::assertStringNotContainsString(str_repeat('1', 64), CachedWalletInfo::keyFor($code('1')));
    }

    public function testTheSecondServiceInTheSameCacheSkipsTheLivePreflight(): void
    {
        $counting = new class implements ReceiveNwcClient {
            public int $preflights = 0;
            public bool $stopped = false;
            private readonly FakeWallet $inner;

            public function __construct()
            {
                $this->inner = new FakeWallet();
            }

            public function preflight(): array
            {
                $this->preflights++;
                return $this->inner->preflight();
            }

            public function makeInvoice(array $request): array
            {
                return $this->inner->makeInvoice($request);
            }

            public function listTransactions(array $request): array
            {
                return $this->inner->listTransactions($request);
            }

            public function subscribeNotifications(callable $handler, ?callable $onIdle = null): void
            {
                $this->inner->subscribeNotifications($handler, $onIdle);
            }

            public function stopNotifications(): void
            {
                $this->stopped = true;
            }
        };
        $cache = new Repository(new ArrayStore());
        $build = static fn (): Service => new Service(new CachedWalletInfo($counting, $cache, 'k', 600), false, [], ['USD']);

        $build();
        $build();
        $third = $build();
        self::assertSame(1, $counting->preflights, 'one live get_info per TTL, however many requests boot the engine');
        self::assertSame(['make_invoice', 'list_transactions'], $cache->get('k')['methods']);
        // Requests still go to the wallet: the cache holds the info event only.
        self::assertSame(str_repeat('0', 63) . '1', $third->createCheckout(['reference' => 'r', 'amount' => ['sats' => 2000]])['payment_hash']);

        $third->stopNotifications();
        self::assertTrue($counting->stopped, "the worker's SIGTERM reaches the listener through the wrapper");

        // TTL 0 = every construction preflights.
        new Service(new CachedWalletInfo($counting, $cache, 'k', 0), false, [], ['USD']);
        self::assertSame(2, $counting->preflights);
    }
}
