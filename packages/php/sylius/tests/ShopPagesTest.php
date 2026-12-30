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

    /** Makes the order's Lightning invoice, from a browser Sylius showed its thank-you page to. */
    private function invoice(OrderInterface $order): string
    {
        $this->thankYouPage($order);
        return $this->createCheckout($order);
    }

    /** Pays that invoice in the wallet; the checkout's next request finds it. */
    private function pay(OrderInterface $order, string $hash): void
    {
        $this->wallet()->settleInvoice(['payment_hash' => $hash]);
        $this->json('POST', '/openreceive/payments/check', ['reference' => (string) $order->getId(), 'payment_hash' => $hash]);
        self::assertSame(OrderPaymentStates::STATE_PAID, $this->reload($order)->getPaymentState());
    }

    /** Whether the browser's session may ask the checkout's routes about this attempt of the order. */
    private function mayAsk(OrderInterface $order, string $hash): bool
    {
        [$status] = $this->json('POST', '/openreceive/payments/check', ['reference' => (string) $order->getId(), 'payment_hash' => $hash]);
        self::assertContains($status, [200, 403]);
        return $status === 200;
    }

    public function testTheThankYouPageResumesTheNewestSwapAndKeepsARefundScreenForTheEarlierOne(): void
    {
        $order = $this->placeOrder();
        $first = $this->swapAttempt($order, 'USDT_TRON', 120);
        $second = $this->swapAttempt($order, 'SOL_SOL', 60);

        $html = $this->thankYouPage($order);
        $checkout = '<openreceive-checkout reference="' . $order->getId() . '" prefix="/openreceive" resumable="true" resume-payment-hash="' . $second . '" resume-payment-rail="swap">';
        self::assertStringContainsString($checkout, $html);
        self::assertLessThan(strpos($html, $checkout), strpos($html, self::refundScreen($order, $first)), 'the refund screen is above the checkout');
        self::assertSame(1, substr_count($html, '<openreceive-checkout refund-only'));
    }

    public function testAPaidOrdersThankYouPageKeepsTheRefundScreenOfASwapThatDidNotPayIt(): void
    {
        $order = $this->placeOrder();
        $hash = $this->invoice($order);
        // Written after the invoice was made: a waiting swap would have that request run the
        // one pass over the wallet these few seconds allow, and pay() needs it.
        $swap = $this->swapAttempt($order, 'USDT_TRON');
        $this->pay($order, $hash);

        // The payer comes back in a new session: Sylius shows them the order, and the page grants it.
        $html = $this->thankYouPage($this->reload($order));
        self::assertStringContainsString('Your Bitcoin payment arrived', $html);
        self::assertStringContainsString(self::refundScreen($order, $swap), $html);
        self::assertSame(1, substr_count($html, '<openreceive-checkout'), 'the refund screen and no checkout');
        self::assertStringContainsString('openreceive-checkout.js?v=', $html);
        self::assertStringContainsString('openreceive-checkout.css?v=', $html);
        self::assertTrue($this->mayAsk($order, $swap), 'the refund screen reaches the routes');
    }

    public function testAPaidOrderWithNothingToRefundGetsNoCheckoutFilesAndNoGrant(): void
    {
        $order = $this->placeOrder();
        $hash = $this->invoice($order);
        $this->pay($order, $hash);

        $html = $this->thankYouPage($this->reload($order));
        self::assertStringContainsString('Your Bitcoin payment arrived', $html);
        self::assertStringNotContainsString('<openreceive-checkout', $html);
        self::assertStringNotContainsString('openreceive-checkout.js', $html);
        self::assertStringNotContainsString('openreceive-checkout.css', $html);
        self::assertFalse($this->mayAsk($order, $hash), 'a paid order with nothing to refund grants nothing');
    }

    public function testACancelledOrdersThankYouPageShowsTheRefundScreenAndNothingElse(): void
    {
        $order = $this->placeOrder();
        $swap = $this->swapAttempt($order, 'USDT_TRON');
        $this->service('sylius_abstraction.state_machine')->apply($order, 'sylius_order', 'cancel');
        $this->manager()->flush();

        $html = $this->thankYouPage($this->reload($order));
        self::assertStringContainsString(self::refundScreen($order, $swap), $html);
        self::assertSame(1, substr_count($html, '<openreceive-checkout'), 'no checkout for an order that cannot be paid');
        self::assertStringNotContainsString('Your Bitcoin payment arrived', $html);
        self::assertStringContainsString('openreceive-checkout.js?v=', $html);
        self::assertTrue($this->mayAsk($order, $swap));
    }

    public function testACancelledOrderWithNothingToRefundShowsNothingAndGrantsNothing(): void
    {
        $order = $this->placeOrder();
        $this->thankYouPage($order);
        $hash = $this->createCheckout($order);
        $order = $this->reload($order);
        $this->service('sylius_abstraction.state_machine')->apply($order, 'sylius_order', 'cancel');
        $this->manager()->flush();

        $html = $this->thankYouPage($this->reload($order));
        self::assertStringNotContainsString('openreceive', $html);
        self::assertFalse($this->mayAsk($order, $hash));
    }

    public function testAnOrderMovedToAnotherMethodKeepsTheRefundScreenOfItsSwap(): void
    {
        $order = $this->placeOrder();
        $swap = $this->swapAttempt($order, 'USDT_TRON');
        $order->getLastPayment()?->setMethod($this->paymentMethod(self::OFFLINE_METHOD, 'offline'));
        $this->manager()->flush();

        $html = $this->thankYouPage($this->reload($order));
        self::assertStringContainsString(self::refundScreen($order, $swap), $html);
        self::assertSame(1, substr_count($html, '<openreceive-checkout'));
        self::assertStringNotContainsString('Your Bitcoin payment arrived', $html);
    }

    public function testABrowserSyliusDoesNotShowTheOrderToGetsNoRefundScreenAndNoGrant(): void
    {
        $order = $this->placeOrder();
        $swap = $this->swapAttempt($order, 'USDT_TRON');
        $this->service('sylius_abstraction.state_machine')->apply($order, 'sylius_order', 'cancel');
        $this->manager()->flush();

        // No session holds the order: Sylius's thank-you page sends this browser away.
        $this->client->getCookieJar()->clear();
        $this->client->request('GET', '/en_US/order/thank-you');
        self::assertTrue($this->client->getResponse()->isRedirect());
        self::assertStringNotContainsString('openreceive', (string) $this->client->getResponse()->getContent());
        self::assertFalse($this->mayAsk($order, $swap));

        // A signed-in customer is shown another customer's order by nobody, and the routes refuse them.
        $this->client->loginUser($this->shopUser('other@openreceive.org'), 'shop');
        self::assertFalse($this->mayAsk($order, $swap));
    }

    /**
     * The order's own page, by the token link Sylius's emails and buttons carry, in a browser
     * with no session. A closed order's old pay link ends here too, and this page no longer
     * offers the way on to the thank-you page.
     */
    private function orderPage(OrderInterface $order): string
    {
        $this->client->getCookieJar()->clear();
        $this->client->request('GET', '/en_US/order/' . $order->getTokenValue());
        self::assertSame(200, $this->client->getResponse()->getStatusCode(), substr((string) $this->client->getResponse()->getContent(), 0, 1500));
        return (string) $this->client->getResponse()->getContent();
    }

    /** The refund screen on the order's own page says its address brings the customer back. */
    private static function ownPageRefundScreen(OrderInterface $order, string $hash): string
    {
        return str_replace('"></openreceive-checkout>', '" resumable="true"></openreceive-checkout>', self::refundScreen($order, $hash));
    }

    public function testACancelledOrdersOwnPageShowsTheRefundScreen(): void
    {
        $order = $this->placeOrder();
        $swap = $this->swapAttempt($order, 'USDT_TRON');
        $this->service('sylius_abstraction.state_machine')->apply($order, 'sylius_order', 'cancel');
        $this->manager()->flush();

        $html = $this->orderPage($this->reload($order));
        self::assertStringContainsString(self::ownPageRefundScreen($order, $swap), $html);
        self::assertSame(1, substr_count($html, '<openreceive-checkout'), 'the refund screen and no checkout');
        self::assertStringContainsString('openreceive-checkout.js?v=', $html);
        self::assertStringContainsString('openreceive-checkout.css?v=', $html);
        self::assertTrue($this->mayAsk($order, $swap), 'the refund screen reaches the routes');
    }

    public function testAPaidOrdersOwnPageShowsTheRefundScreenOfASwapThatDidNotPayIt(): void
    {
        $order = $this->placeOrder();
        $hash = $this->invoice($order);
        $swap = $this->swapAttempt($order, 'USDT_TRON');
        $this->pay($order, $hash);

        $html = $this->orderPage($this->reload($order));
        self::assertStringContainsString(self::ownPageRefundScreen($order, $swap), $html);
        self::assertSame(1, substr_count($html, '<openreceive-checkout'));
        self::assertTrue($this->mayAsk($order, $swap));
    }

    public function testAnOrdersOwnPageIsUntouchedWhileItCanBePaidAndWhenNothingIsOwed(): void
    {
        // Cancelled, and its one attempt was a Lightning invoice.
        $closed = $this->placeOrder();
        $hash = $this->invoice($closed);
        $closed = $this->reload($closed);
        $this->service('sylius_abstraction.state_machine')->apply($closed, 'sylius_order', 'cancel');
        $this->manager()->flush();
        self::assertStringNotContainsString('openreceive', $this->orderPage($this->reload($closed)));
        self::assertFalse($this->mayAsk($closed, $hash), 'nothing to refund grants nothing');

        // Waiting for its payment: the pay page has the checkout and the refund screens.
        $waiting = $this->placeOrder(email: 'waiting@openreceive.org');
        $this->swapAttempt($waiting, 'USDT_TRON');
        self::assertStringNotContainsString('openreceive-checkout', $this->orderPage($waiting));

        // Another payment method's order. Its page may offer this method, by name, as a way to pay.
        $other = $this->placeOrder($this->paymentMethod(self::OFFLINE_METHOD, 'offline'), email: 'other-method@openreceive.org');
        self::assertStringNotContainsString('openreceive-checkout', $this->orderPage($other));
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
