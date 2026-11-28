<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Tests;

use OpenReceive\Shopware\OpenReceive\Grants;
use OpenReceive\Shopware\Tests\Fixtures\Plugin;
use OpenReceive\Shopware\Tests\Fixtures\Shop;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Session\Session;
use Symfony\Component\HttpFoundation\Session\Storage\MockArraySessionStorage;

/**
 * The storefront's JSON routes, as the browser reaches them: the engine
 * answers, a write must be JSON from the same site, and only a session the
 * pay page granted (or the order's customer) may make the invoice.
 */
final class EndpointTest extends TestCase
{
    private Plugin $plugin;

    protected function setUp(): void
    {
        $this->plugin = new Plugin(Shop::open('sqlite'));
    }

    public function testTheGrantedBrowserMakesTheInvoiceAndSeesItSettle(): void
    {
        [$order, $transaction] = $this->plugin->shop->order();
        $session = new Session(new MockArraySessionStorage());
        $created = $this->post('/checkouts', ['reference' => $order], $session, grant: $order);
        self::assertSame(201, $created->getStatusCode(), (string) $created->getContent());
        self::assertStringContainsString('no-store', (string) $created->headers->get('Cache-Control'));
        $checkout = json_decode((string) $created->getContent(), true)['checkout'];
        self::assertSame($order, $checkout['reference']);
        self::assertArrayNotHasKey('amount', $checkout['fiat_quote'] ?? [], 'the browser never names an amount');

        $this->plugin->wallet->settleInvoice($checkout['payment_hash']);
        $check = $this->post('/payments/check', ['reference' => $order, 'payment_hash' => $checkout['payment_hash']], $session);
        self::assertSame(200, $check->getStatusCode(), (string) $check->getContent());
        self::assertSame('paid', $this->plugin->shop->transactionState($transaction));
    }

    public function testAStrangerIsRefused(): void
    {
        [$order] = $this->plugin->shop->order();
        $answer = $this->post('/checkouts', ['reference' => $order], new Session(new MockArraySessionStorage()));
        self::assertContains($answer->getStatusCode(), [403, 404]);
        self::assertSame([], $this->plugin->shop->payments($order));
    }

    public function testCrossSiteAndNonJsonWritesAreRefused(): void
    {
        [$order] = $this->plugin->shop->order();
        $session = new Session(new MockArraySessionStorage());
        $crossSite = $this->post('/checkouts', ['reference' => $order], $session, grant: $order, headers: ['HTTP_SEC_FETCH_SITE' => 'cross-site']);
        self::assertSame(403, $crossSite->getStatusCode());
        $form = Request::create('/openreceive/checkouts', 'POST', ['reference' => $order]);
        $form->setSession($session);
        self::assertSame(415, $this->plugin->endpoint->handle($form, '/checkouts')->getStatusCode());
        self::assertSame([], $this->plugin->shop->payments($order));
    }

    public function testOnlyTheEnginesRoutesAreServed(): void
    {
        $request = Request::create('/openreceive/../admin', 'GET');
        self::assertSame(404, $this->plugin->endpoint->handle($request, '/../admin')->getStatusCode());
        $rates = Request::create('/openreceive/rates?currencies=USD', 'GET');
        $answer = $this->plugin->endpoint->handle($rates, '/rates');
        self::assertSame(200, $answer->getStatusCode(), (string) $answer->getContent());
        self::assertStringContainsString('"usd"', (string) $answer->getContent());
    }

    /**
     * @param array<string, mixed> $body
     * @param array<string, string> $headers
     */
    private function post(string $route, array $body, Session $session, ?string $grant = null, array $headers = []): \Symfony\Component\HttpFoundation\Response
    {
        $request = Request::create('/openreceive' . $route, 'POST', [], [], [], $headers + ['CONTENT_TYPE' => 'application/json', 'HTTP_SEC_FETCH_SITE' => 'same-origin', 'REMOTE_ADDR' => '203.0.113.7'], (string) json_encode($body));
        $request->setSession($session);
        if ($grant !== null) {
            Grants::grant($request, $grant);
        }
        return $this->plugin->endpoint->handle($request, $route);
    }
}
