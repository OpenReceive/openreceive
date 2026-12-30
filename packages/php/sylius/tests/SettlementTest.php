<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Tests;

use OpenReceive\PaymentSettlement;
use OpenReceive\SyliusPlugin\OpenReceive\Completion;
use OpenReceive\SyliusPlugin\OpenReceive\Host;
use OpenReceive\SyliusPlugin\OpenReceiveSyliusPlugin;
use OpenReceive\SyliusPlugin\Tests\Fixtures\CompletionGuard;
use Sylius\Component\Core\Model\OrderInterface;
use Sylius\Component\Core\Model\PaymentInterface;
use Sylius\Component\Core\OrderPaymentStates;
use Sylius\Component\Order\Model\OrderInterface as BaseOrderInterface;
use Symfony\Bundle\FrameworkBundle\Console\Application;
use Symfony\Component\Console\Tester\CommandTester;

/**
 * The design claims behind onPaid: Sylius's order and the engine's payment
 * row commit in one transaction; a settlement whose order could not move
 * is finished by the repair pass; an order the merchant moved on stays as
 * it is; replays change nothing.
 */
final class SettlementTest extends PluginTestCase
{
    private function host(): Host
    {
        $host = $this->service(Host::class);
        \assert($host instanceof Host);
        return $host;
    }

    private function completion(): Completion
    {
        $completion = $this->service(Completion::class);
        \assert($completion instanceof Completion);
        return $completion;
    }

    /** Pays the order's invoice in the wallet and lets one reconcile pass find it. */
    private function payInWallet(OrderInterface $order): string
    {
        $this->openPayPage($order);
        $hash = $this->createCheckout($order);
        $this->wallet()->settleInvoice(['payment_hash' => $hash]);
        return $hash;
    }

    private function reconcileCommand(): CommandTester
    {
        $kernel = $this->client->getKernel();
        $tester = new CommandTester((new Application($kernel))->find('openreceive:reconcile'));
        $tester->execute([]);
        return $tester;
    }

    private function rowStatus(string $hash): ?string
    {
        $status = $this->manager()->getConnection()->fetchOne('SELECT status FROM openreceive_payments WHERE payment_hash = ?', [$hash]);
        return $status === false ? null : (string) $status;
    }

    public function testTheOrderAndThePaymentRowRollBackTogether(): void
    {
        $order = $this->placeOrder();
        $this->openPayPage($order);
        $hash = $this->createCheckout($order);
        $settlement = new PaymentSettlement((string) $order->getId(), $hash, time(), null);

        try {
            // The engine's settlement transaction, as SqlPaymentRepository opens it.
            $this->engine()->connection()->transaction(function () use ($settlement): never {
                $this->host()->onPaid($settlement);
                throw new \RuntimeException('the settlement write failed after onPaid');
            });
        } catch (\RuntimeException) {
        }

        $order = $this->reload($order);
        self::assertSame(OrderPaymentStates::STATE_AWAITING_PAYMENT, $order->getPaymentState());
        self::assertSame(PaymentInterface::STATE_NEW, $order->getLastPayment()?->getState());
    }

    public function testOnPaidRefusesAnEntityManagerOnAnotherConnection(): void
    {
        $order = $this->placeOrder();
        $completion = new Completion(
            $this->service('doctrine'),
            $order::class,
            $this->service('sylius_abstraction.state_machine'),
            $this->service('sylius.repository.payment_request'),
            new \OpenReceive\Symfony\EngineFactory([], new class implements \Psr\Container\ContainerInterface {
                public function get(string $id): mixed
                {
                    return new \OpenReceive\Symfony\Storage\DbalConnection(\Doctrine\DBAL\DriverManager::getConnection(['driver' => 'pdo_sqlite', 'memory' => true]));
                }

                public function has(string $id): bool
                {
                    return $id === 'connection';
                }
            }),
        );
        $this->expectException(\OpenReceive\ConfigurationError::class);
        $completion->onPaid(new PaymentSettlement((string) $order->getId(), str_repeat('a', 64), time(), null));
    }

    public function testAHeldBackCompletionIsFinishedByTheReconcileCommand(): void
    {
        $order = $this->placeOrder();
        $hash = $this->payInWallet($order);

        CompletionGuard::$block = true;
        $this->json('POST', '/openreceive/payments/check', ['reference' => (string) $order->getId(), 'payment_hash' => $hash]);
        self::assertSame('settled', $this->rowStatus($hash), 'the payment row commits: the wallet has the money');
        self::assertSame(OrderPaymentStates::STATE_AWAITING_PAYMENT, $this->reload($order)->getPaymentState(), 'the shop rule held the order back');
        self::assertSame([(string) $order->getId()], $this->completion()->pending());

        CompletionGuard::$block = false;
        $tester = $this->reconcileCommand();
        self::assertSame(0, $tester->getStatusCode(), $tester->getDisplay());
        self::assertSame(OrderPaymentStates::STATE_PAID, $this->reload($order)->getPaymentState());
        self::assertSame([], $this->completion()->pending());
    }

    public function testTheReconcileCommandSettlesAPaymentWhosePayerLeft(): void
    {
        $order = $this->placeOrder();
        $hash = $this->payInWallet($order);
        // The payer closed the page: nothing asks the checkout's routes again.
        $tester = $this->reconcileCommand();
        self::assertSame(0, $tester->getStatusCode(), $tester->getDisplay());
        self::assertSame('settled', $this->rowStatus($hash));
        self::assertSame(OrderPaymentStates::STATE_PAID, $this->reload($order)->getPaymentState());
    }

    public function testAPayerReturningToThePayPageSeesTheRepairedOrderPaid(): void
    {
        $order = $this->placeOrder();
        $hash = $this->payInWallet($order);
        CompletionGuard::$block = true;
        $this->json('POST', '/openreceive/payments/check', ['reference' => (string) $order->getId(), 'payment_hash' => $hash]);
        CompletionGuard::$block = false;

        $request = $this->service('sylius.repository.payment_request')->findOneBy(['payment' => $order->getLastPayment(), 'action' => 'capture']);
        $this->client->request('GET', '/en_US/order/after-pay/' . $request->getId());
        self::assertStringEndsWith('/order/thank-you', (string) $this->client->getResponse()->headers->get('Location'), 'the status request completed it');
        self::assertSame(OrderPaymentStates::STATE_PAID, $this->reload($order)->getPaymentState());
    }

    public function testACancelledOrderIsLeftAsTheMerchantLeftIt(): void
    {
        $order = $this->placeOrder();
        $hash = $this->payInWallet($order);
        $order = $this->reload($order);
        $this->service('sylius_abstraction.state_machine')->apply($order, 'sylius_order', 'cancel');
        $this->manager()->flush();

        $this->json('POST', '/openreceive/payments/check', ['reference' => (string) $order->getId(), 'payment_hash' => $hash]);
        self::assertSame('settled', $this->rowStatus($hash));
        $order = $this->reload($order);
        self::assertSame(BaseOrderInterface::STATE_CANCELLED, $order->getState());
        self::assertNotSame(OrderPaymentStates::STATE_PAID, $order->getPaymentState());
        self::assertSame([], $this->completion()->pending(), 'a cancelled order is not repaired');
    }

    /**
     * An invoice stays payable after the order behind it changed. The
     * payment row settles, the order is not paid, the payment's details say
     * what was paid, and later passes change nothing.
     *
     * @return iterable<string, array{0: int, 1: string, 2: string}>
     */
    public static function changedOrders(): iterable
    {
        yield 'another total' => [8000, 'USD', '80.00 USD'];
        yield 'another currency' => [5000, 'EUR', '50.00 EUR'];
    }

    #[\PHPUnit\Framework\Attributes\DataProvider('changedOrders')]
    public function testAPaymentForAnEarlierPriceLeavesTheOrderUnpaid(int $amount, string $currency, string $now): void
    {
        $order = $this->placeOrder(amount: 5000);
        $hash = $this->payInWallet($order);
        // The order's payment changes after its invoice was made for $50.00.
        $payment = $this->reload($order)->getLastPayment();
        \assert($payment instanceof PaymentInterface);
        $payment->setAmount($amount);
        $payment->setCurrencyCode($currency);
        $this->manager()->flush();

        $this->json('POST', '/openreceive/payments/check', ['reference' => (string) $order->getId(), 'payment_hash' => $hash]);
        self::assertSame('settled', $this->rowStatus($hash), 'the money is recorded');
        $order = $this->reload($order);
        self::assertSame(OrderPaymentStates::STATE_AWAITING_PAYMENT, $order->getPaymentState(), 'not paid: the invoice was for 50.00 USD, the payment is ' . $now);
        $payment = $order->getLastPayment();
        self::assertSame(PaymentInterface::STATE_NEW, $payment?->getState());
        self::assertSame(
            ['payment_hash' => $hash, 'reference' => (string) $order->getId(), 'paid_price' => '50.00 USD', 'other_total' => $hash],
            $payment?->getDetails()['openreceive'] ?? null,
        );
        $notedAt = $payment?->getUpdatedAt();
        self::assertNull($this->host()->amountFor((string) $order->getId()), 'no further invoice: the customer has paid once');
        [$status] = $this->json('POST', '/openreceive/checkouts', ['reference' => (string) $order->getId()]);
        self::assertNotSame(201, $status);

        // Replays: the cron pass, the repair, onPaid again.
        $this->reconcileCommand();
        self::assertFalse($this->completion()->completeIfSettled($this->reload($order)));
        $this->engine()->connection()->transaction(fn () => $this->host()->onPaid(new PaymentSettlement((string) $order->getId(), $hash, time(), null)));
        $order = $this->reload($order);
        self::assertSame(OrderPaymentStates::STATE_AWAITING_PAYMENT, $order->getPaymentState());
        self::assertCount(1, $order->getPayments());
        self::assertSame(PaymentInterface::STATE_NEW, $order->getLastPayment()?->getState());
        self::assertEquals($notedAt, $order->getLastPayment()?->getUpdatedAt(), 'noted once');
    }

    public function testAReplayedSettlementChangesNothing(): void
    {
        $order = $this->placeOrder();
        $hash = $this->payInWallet($order);
        $this->json('POST', '/openreceive/payments/check', ['reference' => (string) $order->getId(), 'payment_hash' => $hash]);
        $paidAt = $this->reload($order)->getLastPayment()?->getUpdatedAt();

        $this->engine()->connection()->transaction(fn () => $this->host()->onPaid(new PaymentSettlement((string) $order->getId(), $hash, time(), null)));
        $this->reconcileCommand();
        $order = $this->reload($order);
        self::assertSame(OrderPaymentStates::STATE_PAID, $order->getPaymentState());
        self::assertCount(1, $order->getPayments());
        self::assertEquals($paidAt, $order->getLastPayment()?->getUpdatedAt());
    }

    public function testTheAmountIsTheOpenPaymentsWhileItWaits(): void
    {
        self::assertNull($this->host()->amountFor('999999'), 'no such order');
        self::assertNull($this->host()->amountFor('order-1'), 'not an order id');

        $order = $this->placeOrder(amount: 4205);
        self::assertSame(['currency' => 'USD', 'value' => '42.05', 'description' => 'Order #' . $order->getNumber()], $this->host()->amountFor((string) $order->getId()));

        $bank = $this->paymentMethod(self::OFFLINE_METHOD, 'offline');
        self::assertNull($this->host()->amountFor((string) $this->placeOrder($bank)->getId()), 'another method pays it');

        $cart = $this->placeOrder();
        $cart->setCheckoutState('cart');
        $this->manager()->flush();
        self::assertNull($this->host()->amountFor((string) $cart->getId()), 'a cart is not an order yet');

        $this->payInWallet($order);
        $this->reconcileCommand();
        self::assertNull($this->host()->amountFor((string) $order->getId()), 'a paid order has nothing to pay');
    }

    public function testTheGatewayNameIsTheFactory(): void
    {
        self::assertTrue(Completion::isOpenReceive($this->paymentMethod()));
        self::assertFalse(Completion::isOpenReceive($this->paymentMethod(self::OFFLINE_METHOD, 'offline')));
        self::assertSame('openreceive', OpenReceiveSyliusPlugin::GATEWAY);
    }
}
