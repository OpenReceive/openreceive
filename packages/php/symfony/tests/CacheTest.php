<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests;

use OpenReceive\Symfony\Cache\PoolSharedCache;
use OpenReceive\Symfony\EventListener\EagerPreflightListener;
use OpenReceive\Symfony\Wallet\CachedWalletInfo;
use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Testing\FakeWallet;
use Symfony\Component\Cache\Adapter\ArrayAdapter;

final class CacheTest extends TestCase
{
    public function testSharedCacheRoundTripsKeysPsr6WouldRefuse(): void
    {
        $cache = new PoolSharedCache(new ArrayAdapter());
        $cache->set('rates:btc/usd{x}', '50000', 60);
        self::assertSame('50000', $cache->get('rates:btc/usd{x}'));
        self::assertNull($cache->get('missing'));
    }

    public function testTwoCodesForOneWalletKeyAndRelayDoNotShareAnAnswer(): void
    {
        // A wallet service can issue a receive-only code and a spend-capable one for the same
        // wallet key and relay. The second must never be served what the first was told.
        $code = static fn (string $secret): string => 'nostr+walletconnect://' . str_repeat('a', 64) . '?relay=wss://relay.example&secret=' . str_repeat($secret, 64);
        self::assertNotSame(CachedWalletInfo::keyFor($code('1')), CachedWalletInfo::keyFor($code('2')));
        self::assertSame(CachedWalletInfo::keyFor($code('1')), CachedWalletInfo::keyFor(' ' . $code('1') . "\n"));
        self::assertStringStartsWith('openreceive.wallet_info.', CachedWalletInfo::keyFor($code('1')));
        self::assertStringNotContainsString(str_repeat('1', 64), CachedWalletInfo::keyFor($code('1')));
    }

    public function testWalletInfoIsRememberedAcrossClients(): void
    {
        $pool = new ArrayAdapter();
        $wallet = new class implements ReceiveNwcClient {
            public int $calls = 0;
            private FakeWallet $inner;

            public function __construct()
            {
                $this->inner = new FakeWallet();
            }

            public function preflight(): array
            {
                $this->calls++;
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
        };
        $first = (new CachedWalletInfo($wallet, $pool, 'openreceive.wallet_info.test', 600))->preflight();
        $second = (new CachedWalletInfo($wallet, $pool, 'openreceive.wallet_info.test', 600))->preflight();
        self::assertSame($first, $second);
        self::assertSame(1, $wallet->calls);
    }

    public function testTheEagerPreflightListenerIsWiredUnlessTurnedOff(): void
    {
        $this->boot();
        self::assertTrue($this->kernel?->getContainer()->get('test.service_container')->has(EagerPreflightListener::class));
        $this->boot(['eager_preflight' => false]);
        self::assertFalse($this->kernel?->getContainer()->get('test.service_container')->has(EagerPreflightListener::class));
    }

    public function testTheFirstProdRequestRunsTheWalletPreflight(): void
    {
        $this->boot([], 'prod');
        $this->migrate();
        $wallet = $this->wallet();
        $before = count($wallet->listInvoices());
        $browser = $this->browser();
        $browser->request('GET', '/openreceive/rates');
        self::assertSame(200, $browser->getResponse()->getStatusCode());
        self::assertSame($before, count($wallet->listInvoices()), 'the preflight reads wallet info, it mints nothing');
    }
}
