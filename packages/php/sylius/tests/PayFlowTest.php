<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Tests;

use OpenReceive\SyliusPlugin\Gateway\GatewaySettings;
use OpenReceive\SyliusPlugin\OpenReceive\Completion;
use Sylius\Component\Core\Model\PaymentInterface;
use Sylius\Component\Core\OrderPaymentStates;
use Sylius\Component\Payment\Model\PaymentRequestInterface;
use Sylius\Component\Payment\Resolver\PaymentMethodsResolverInterface;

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

    public function testThePayPageResumesTheInvoiceThePayerLeftOpen(): void
    {
        $order = $this->placeOrder();
        $this->openPayPage($order);
        $hash = $this->createCheckout($order);

        $html = $this->openPayPage($order);
        self::assertStringContainsString('<openreceive-checkout reference="' . $order->getId() . '" prefix="/openreceive" resumable="true" resume-payment-hash="' . $hash . '" resume-payment-rail="lightning">', $html);
        self::assertStringNotContainsString('<openreceive-checkout refund-only', $html, 'a Lightning invoice has no refund screen');
    }

    public function testThePayPageResumesTheNewestSwapAndKeepsARefundScreenForTheEarlierOne(): void
    {
        $order = $this->placeOrder();
        $first = $this->swapAttempt($order, 'USDT_TRON', 120);
        $second = $this->swapAttempt($order, 'SOL_SOL', 60);

        $html = $this->openPayPage($order);
        $checkout = '<openreceive-checkout reference="' . $order->getId() . '" prefix="/openreceive" resumable="true" resume-payment-hash="' . $second . '" resume-payment-rail="swap">';
        self::assertStringContainsString($checkout, $html);
        self::assertStringContainsString(self::refundScreen($order, $first), $html);
        self::assertLessThan(strpos($html, $checkout), strpos($html, self::refundScreen($order, $first)), 'the refund screen is above the checkout');
        self::assertSame(1, substr_count($html, '<openreceive-checkout refund-only'), 'the resumed swap shows its own refund screen in the checkout');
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

    public function testAChannelSellingInAustralianDollarsIsQuotedInAustralianDollars(): void
    {
        // The one web store channel sells in AUD for this test; the database is shared, so it goes back after.
        $channel = $this->channel();
        $aud = $this->service('sylius.factory.currency')->createNew();
        $aud->setCode('AUD');
        $this->manager()->persist($aud);
        $channel->addCurrency($aud);
        $channel->setBaseCurrency($aud);
        $this->manager()->flush();
        try {
            $settings = $this->service(GatewaySettings::class);
            \assert($settings instanceof GatewaySettings);
            self::assertContains('AUD', $settings->priceCurrencies([]), 'the channel\'s base currency is priced');
            $order = $this->placeOrder(amount: 2000, currency: 'AUD');
            $this->openPayPage($order);
            [$status, $body] = $this->json('POST', '/openreceive/checkouts/prepare', ['reference' => (string) $order->getId()]);
            self::assertSame(200, $status, json_encode($body) ?: '');
            // A$20.00 at the static BTC/AUD 80,000.00: 25,000 sats.
            self::assertSame(25_000_000, $body['amount_msats']);
            self::assertSame('AUD', $body['fiat_quote']['fiat']['currency'] ?? null, json_encode($body) ?: '');
        } finally {
            $this->channel()->setBaseCurrency($this->service('sylius.repository.currency')->findOneBy(['code' => 'USD']));
            $this->manager()->flush();
        }
    }

    public function testACurrencyThePriceFeedsNeverQuoteIsDroppedAndNotOffered(): void
    {
        // The one web store channel sells in KES for this test, which the feeds never quote.
        $channel = $this->channel();
        $kes = $this->service('sylius.repository.currency')->findOneBy(['code' => 'KES']) ?? $this->service('sylius.factory.currency')->createNew();
        $kes->setCode('KES');
        $this->manager()->persist($kes);
        $channel->addCurrency($kes);
        $channel->setBaseCurrency($kes);
        $this->manager()->flush();
        try {
            $settings = $this->service(GatewaySettings::class);
            \assert($settings instanceof GatewaySettings);
            self::assertNotContains('KES', $settings->priceCurrencies(['USD']), 'a currency the feeds never quote is not priced');
            $resolver = $this->service('sylius.resolver.payment_methods');
            \assert($resolver instanceof PaymentMethodsResolverInterface);
            $offered = fn (string $currency): bool => array_filter(
                $resolver->getSupportedMethods($this->placeOrder(currency: $currency)->getLastPayment()),
                Completion::isOpenReceive(...),
            ) !== [];
            self::assertFalse($offered('KES'), 'checkout leaves OpenReceive out in KES');
            self::assertTrue($offered('AUD'));
            self::assertTrue($offered('USD'));
        } finally {
            $this->channel()->setBaseCurrency($this->service('sylius.repository.currency')->findOneBy(['code' => 'USD']));
            $this->manager()->flush();
        }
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
