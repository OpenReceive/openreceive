<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests;

use OpenReceive\Symfony\Tests\Fixtures\ShopHost;
use Symfony\Component\BrowserKit\Cookie;
use Symfony\Component\HttpFoundation\Request;

/** The mount: one catch-all route under the configured prefix, the engine deciding everything inside it. */
final class RoutesTest extends TestCase
{
    protected function setUp(): void
    {
        parent::setUp();
        $this->boot();
        $this->migrate();
    }

    public function testPrepareQuotesTheHostsOwnPrice(): void
    {
        $browser = $this->browser();
        $browser->getCookieJar()->set(new Cookie('shopper', 'u1'));
        [$status, $body] = $this->json($browser, 'POST', '/openreceive/checkouts/prepare', ['reference' => 'order-1']);
        self::assertSame(200, $status);
        // $1.00 at the static $50,000 rate: the one fixture every stack shares.
        self::assertSame(2_000_000, $body['amount_msats']);
        self::assertSame('One button', $body['description']);
    }

    public function testAuthorizeReceivesTheSymfonyRequest(): void
    {
        $browser = $this->browser();
        $browser->getCookieJar()->set(new Cookie('shopper', 'u1'));
        [$status] = $this->json($browser, 'POST', '/openreceive/checkouts', ['reference' => 'order-1']);
        self::assertSame(201, $status);

        self::assertCount(1, ShopHost::$authorized);
        $context = ShopHost::$authorized[0];
        self::assertSame('checkout.create', $context->action);
        self::assertInstanceOf(Request::class, $context->request);
        self::assertSame('u1', $context->request->cookies->get('shopper'));
        self::assertSame('order-1', $context->reference());
    }

    public function testAnotherBrowserIsForbidden(): void
    {
        $browser = $this->browser();
        $browser->getCookieJar()->set(new Cookie('shopper', 'someone-else'));
        [$status, $body] = $this->json($browser, 'POST', '/openreceive/checkouts/prepare', ['reference' => 'order-1']);
        self::assertSame(403, $status);
        self::assertSame('FORBIDDEN', $body['code']);
    }

    public function testRatesIsAnUnauthenticatedGet(): void
    {
        [$status, $body] = $this->json($this->browser(), 'GET', '/openreceive/rates');
        self::assertSame(200, $status);
        self::assertSame('50000.00', $body['bitcoin']['usd']);
    }

    public function testTheHandlerDecides404And405InsideThePrefix(): void
    {
        [$missing] = $this->json($this->browser(), 'GET', '/openreceive/nope');
        self::assertSame(404, $missing);
        [$wrongMethod] = $this->json($this->browser(), 'GET', '/openreceive/checkouts');
        self::assertSame(405, $wrongMethod);
    }

    public function testAPaidInvoiceSettlesOnceAndRunsBothHooks(): void
    {
        $browser = $this->browser();
        $browser->getCookieJar()->set(new Cookie('shopper', 'u1'));
        [$status, $created] = $this->json($browser, 'POST', '/openreceive/checkouts', ['reference' => 'order-1']);
        self::assertSame(201, $status);
        $hash = $created['checkout']['payment_hash'];
        self::assertMatchesRegularExpression('/^[0-9a-f]{64}$/', $hash);

        $this->wallet()->settleInvoice(['payment_hash' => $hash]);
        [$checked, $body] = $this->json($browser, 'POST', '/openreceive/payments/check', ['reference' => 'order-1', 'payment_hash' => $hash]);
        self::assertSame(200, $checked);
        self::assertSame('settled', $body['status']);
        self::assertCount(1, ShopHost::$paid);
        self::assertSame('order-1', ShopHost::$paid[0]->reference);
        self::assertCount(1, ShopHost::$afterPaid);

        $this->json($browser, 'POST', '/openreceive/payments/check', ['reference' => 'order-1', 'payment_hash' => $hash]);
        self::assertCount(1, ShopHost::$paid, 'settlement is write-once');

        $row = $this->dbal()->fetchAssociative('SELECT status, reference FROM openreceive_payments WHERE payment_hash = ?', [$hash]);
        self::assertSame(['status' => 'settled', 'reference' => 'order-1'], $row);
    }

    public function testACustomPrefixMovesTheMountAndTheEngine(): void
    {
        $this->boot(['route_prefix' => '/pay/btc']);
        [$status, $body] = $this->json($this->browser(), 'GET', '/pay/btc/rates');
        self::assertSame(200, $status);
        self::assertSame('50000.00', $body['bitcoin']['usd']);
        [$old] = $this->json($this->browser(), 'GET', '/openreceive/rates');
        self::assertSame(404, $old);
    }
}
