<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests;

use OpenReceive\Server\EagerPreflight;
use OpenReceive\Symfony\Tests\Fixtures\UnreachableWallet;

/**
 * Under PHP-FPM every request is a fresh process, so the prod boot check runs
 * on every main request. A relay that does not answer must not turn the
 * host's other pages into 500s: only the OpenReceive routes answer, with a
 * retryable 503.
 */
final class TransientPreflightTest extends TestCase
{
    public function testAnUnreachableWalletLeavesTheRestOfTheSiteUp(): void
    {
        $this->boot([], 'prod');
        $this->migrate();
        $wallet = new UnreachableWallet();
        $this->kernel?->getContainer()->set('openreceive.wallet_client', $wallet);
        $browser = $this->browser();

        $browser->request('GET', '/home');
        self::assertSame(200, $browser->getResponse()->getStatusCode());
        self::assertSame('home', $browser->getResponse()->getContent());
        self::assertSame(1, $wallet->preflights, 'the boot check ran, and its failure was not thrown');

        [$status, $body] = $this->json($browser, 'GET', '/openreceive/rates');
        self::assertSame(503, $status);
        self::assertSame('WALLET_UNAVAILABLE', $body['code'] ?? null);
        self::assertTrue($body['retryable'] ?? null);
        self::assertSame(EagerPreflight::UNAVAILABLE_MESSAGE, $body['message'] ?? null);
    }
}
