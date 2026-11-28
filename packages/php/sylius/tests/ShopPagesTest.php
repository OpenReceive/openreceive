<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Tests;

use OpenReceive\SyliusPlugin\OpenReceive\Amounts;
use OpenReceive\SyliusPlugin\OpenReceive\Grants;
use Sylius\Component\Core\Model\OrderInterface;
use Sylius\Component\Core\OrderPaymentStates;
use Symfony\Bundle\FrameworkBundle\Console\Application;
use Symfony\Component\BrowserKit\Cookie;
use Symfony\Component\Console\Tester\CommandTester;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Session\Session;
use Symfony\Component\HttpFoundation\Session\Storage\MockArraySessionStorage;

/** The thank-you page's checkout, the test-invoice command, and the small pieces. */
final class ShopPagesTest extends PluginTestCase
{
    /** The thank-you page as Sylius shows it after checkout: the session holds the order. */
    private function thankYouPage(OrderInterface $order): string
    {
        $session = $this->service('session.factory')->createSession();
        $session->set('sylius_order_id', $order->getId());
        $session->save();
        $this->client->getCookieJar()->set(new Cookie($session->getName(), $session->getId()));
        $this->client->request('GET', '/en_US/order/thank-you');
        self::assertSame(200, $this->client->getResponse()->getStatusCode(), substr((string) $this->client->getResponse()->getContent(), 0, 1500));
        return (string) $this->client->getResponse()->getContent();
    }

    public function testTheThankYouPageShowsTheCheckoutWhileTheOrderIsUnpaid(): void
    {
        $order = $this->placeOrder();
        $html = $this->thankYouPage($order);
        self::assertStringContainsString('<openreceive-checkout reference="' . $order->getId() . '"', $html);

        // The page granted this browser the order: its checkout may make the invoice.
        $this->createCheckout($order);
    }

    public function testTheThankYouPageSaysPaidOncePaid(): void
    {
        $order = $this->placeOrder();
        $this->thankYouPage($order);
        $hash = $this->createCheckout($order);
        $this->wallet()->settleInvoice(['payment_hash' => $hash]);
        $this->json('POST', '/openreceive/payments/check', ['reference' => (string) $order->getId(), 'payment_hash' => $hash]);

        $html = $this->thankYouPage($this->reload($order));
        self::assertStringNotContainsString('<openreceive-checkout', $html);
        self::assertStringContainsString('Your Bitcoin payment arrived', $html);
    }

    public function testTheThankYouPageOfAnotherMethodIsUntouched(): void
    {
        $order = $this->placeOrder($this->paymentMethod(self::OFFLINE_METHOD, 'offline'));
        $html = $this->thankYouPage($order);
        self::assertStringNotContainsString('openreceive', $html);
    }

    public function testTestInvoiceMakesTheOrdersInvoiceThroughTheRoute(): void
    {
        $order = $this->placeOrder(amount: 500);
        $tester = new CommandTester((new Application($this->client->getKernel()))->find('openreceive:test-invoice'));
        self::assertSame(0, $tester->execute(['order' => (string) $order->getId()]), $tester->getDisplay());
        self::assertStringContainsString('Invoice: lnbc', $tester->getDisplay());
        self::assertStringContainsString('10,000 sats for 5.00 USD', $tester->getDisplay());
        self::assertSame(OrderPaymentStates::STATE_AWAITING_PAYMENT, $this->reload($order)->getPaymentState());

        self::assertSame(1, $tester->execute(['order' => '424242']));
    }

    public function testAmountsAreExactDecimals(): void
    {
        self::assertSame('0.00', Amounts::decimal(0));
        self::assertSame('0.05', Amounts::decimal(5));
        self::assertSame('12.50', Amounts::decimal(1250));
        self::assertSame('92233720368547758.07', Amounts::decimal(PHP_INT_MAX));
        $this->expectException(\InvalidArgumentException::class);
        Amounts::decimal(-1);
    }

    public function testGrantsKeepTheRecentOrdersOfOneSession(): void
    {
        $request = new Request();
        $request->setSession(new Session(new MockArraySessionStorage()));
        $orders = [];
        for ($i = 0; $i <= Grants::LIMIT; $i++) {
            $order = $this->createStub(OrderInterface::class);
            $order->method('getTokenValue')->willReturn('token-' . $i);
            Grants::grant($request, $order);
            $orders[] = $order;
        }
        self::assertFalse(Grants::allows($request, $orders[0]), 'the oldest grant made room');
        self::assertTrue(Grants::allows($request, $orders[Grants::LIMIT]));
        self::assertFalse(Grants::allows(new Request(), $orders[Grants::LIMIT]), 'no session, no grant');
    }
}
