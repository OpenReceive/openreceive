<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Tests;

use Sylius\Component\Core\Model\PaymentInterface;
use Sylius\Component\Core\OrderPaymentStates;
use Sylius\Component\Payment\Model\PaymentRequestInterface;

/**
 * The customer's way through Sylius's own order-pay routes: the pay page
 * with the checkout, the invoice made through /openreceive/checkouts, the
 * settlement, and the order paid.
 */
final class PayFlowTest extends PluginTestCase
{
    public function testThePayPageShowsTheCheckoutForTheOrder(): void
    {
        $order = $this->placeOrder();
        $html = $this->openPayPage($order);

        self::assertStringContainsString('<openreceive-checkout reference="' . $order->getId() . '" prefix="/openreceive" resumable="true">', $html);
        self::assertStringContainsString('/bundles/openreceivesyliusplugin/openreceive-checkout.js?v=', $html);
        self::assertStringContainsString('Pay for order #' . $order->getNumber(), $html);
        // One amount on a swap screen: the page shows no order total beside the checkout.
        self::assertStringNotContainsString('12.50', $html);

        $requests = $this->service('sylius.repository.payment_request')->findBy(['payment' => $order->getLastPayment()]);
        self::assertCount(1, $requests);
        self::assertSame(PaymentRequestInterface::ACTION_CAPTURE, $requests[0]->getAction());
        self::assertSame(PaymentRequestInterface::STATE_PROCESSING, $requests[0]->getState(), 'the capture moved the payment request on');
        self::assertSame(PaymentInterface::STATE_NEW, $this->reload($order)->getLastPayment()?->getState(), 'the payment waits for the invoice');
    }

    public function testTheCheckoutQuotesTheOrdersOwnTotal(): void
    {
        $order = $this->placeOrder(amount: 1250);
        $this->openPayPage($order);
        [$status, $body] = $this->json('POST', '/openreceive/checkouts/prepare', ['reference' => (string) $order->getId()]);
        self::assertSame(200, $status, json_encode($body) ?: '');
        // $12.50 at the static $50,000: 25,000 sats.
        self::assertSame(25_000_000, $body['amount_msats']);
        self::assertSame('Order #' . $order->getNumber(), $body['description']);
    }

    public function testAnotherBrowserMayNotPayTheOrder(): void
    {
        $order = $this->placeOrder();
        [$status, $body] = $this->json('POST', '/openreceive/checkouts', ['reference' => (string) $order->getId()]);
        self::assertSame(403, $status, 'no page granted this browser the order');
        self::assertSame('FORBIDDEN', $body['code']);
    }

    public function testASettledInvoicePaysTheOrder(): void
    {
        $order = $this->placeOrder();
        $this->openPayPage($order);
        $hash = $this->createCheckout($order);

        $this->wallet()->settleInvoice(['payment_hash' => $hash]);
        [$status, $body] = $this->json('POST', '/openreceive/payments/check', ['reference' => (string) $order->getId(), 'payment_hash' => $hash]);
        self::assertSame(200, $status, json_encode($body) ?: '');
        self::assertSame('settled', $body['status']);

        $paid = $this->reload($order);
        self::assertSame(OrderPaymentStates::STATE_PAID, $paid->getPaymentState());
        $payment = $paid->getLastPayment();
        self::assertSame(PaymentInterface::STATE_COMPLETED, $payment?->getState());
        self::assertSame($hash, $payment->getDetails()['openreceive']['payment_hash'] ?? null);
        foreach ($this->service('sylius.repository.payment_request')->findBy(['payment' => $payment]) as $request) {
            self::assertSame(PaymentRequestInterface::STATE_COMPLETED, $request->getState());
        }
        $row = $this->manager()->getConnection()->fetchAssociative('SELECT status, reference FROM openreceive_payments WHERE payment_hash = ?', [$hash]);
        self::assertSame(['status' => 'settled', 'reference' => (string) $order->getId()], $row);
    }

    public function testComingBackAfterPayingLandsOnTheThankYouPage(): void
    {
        $order = $this->placeOrder();
        $this->openPayPage($order);
        $hash = $this->createCheckout($order);
        $this->wallet()->settleInvoice(['payment_hash' => $hash]);
        $this->json('POST', '/openreceive/payments/check', ['reference' => (string) $order->getId(), 'payment_hash' => $hash]);

        $request = $this->service('sylius.repository.payment_request')->findOneBy(['payment' => $order->getLastPayment(), 'action' => 'capture']);
        $this->client->request('GET', '/en_US/order/after-pay/' . $request->getId());
        self::assertTrue($this->client->getResponse()->isRedirect());
        self::assertStringEndsWith('/order/thank-you', (string) $this->client->getResponse()->headers->get('Location'));
    }

    public function testComingBackBeforePayingLandsOnTheOrderToPayAgain(): void
    {
        $order = $this->placeOrder();
        $this->openPayPage($order);
        $request = $this->service('sylius.repository.payment_request')->findOneBy(['payment' => $order->getLastPayment(), 'action' => 'capture']);
        $this->client->request('GET', '/en_US/order/after-pay/' . $request->getId());
        self::assertTrue($this->client->getResponse()->isRedirect());
        self::assertStringEndsWith('/order/' . $order->getTokenValue(), (string) $this->client->getResponse()->headers->get('Location'));

        // Paying again reuses the open capture and shows the same checkout.
        $html = $this->openPayPage($order);
        self::assertStringContainsString('reference="' . $order->getId() . '"', $html);
        self::assertCount(1, $this->service('sylius.repository.payment_request')->findBy(['payment' => $order->getLastPayment(), 'action' => 'capture']));
    }

    public function testAPaidOrderIsNeverInvoicedAgain(): void
    {
        $order = $this->placeOrder();
        $this->openPayPage($order);
        $hash = $this->createCheckout($order);
        $this->wallet()->settleInvoice(['payment_hash' => $hash]);
        $this->json('POST', '/openreceive/payments/check', ['reference' => (string) $order->getId(), 'payment_hash' => $hash]);

        [$status] = $this->json('POST', '/openreceive/checkouts', ['reference' => (string) $order->getId()]);
        self::assertContains($status, [404, 409], 'a settled order has nothing left to pay');
    }

    public function testASignedInCustomerMayPayTheirOwnOrderWithoutAGrant(): void
    {
        $user = $this->shopUser('signed-in@openreceive.org');
        $order = $this->placeOrder(email: 'signed-in@openreceive.org');
        $this->client->loginUser($user, 'shop');
        $this->createCheckout($order);

        $stranger = $this->shopUser('someone-else@openreceive.org');
        $this->client->loginUser($stranger, 'shop');
        [$status] = $this->json('POST', '/openreceive/checkouts', ['reference' => (string) $order->getId()]);
        self::assertSame(403, $status);
    }
}
