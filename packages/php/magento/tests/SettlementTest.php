<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Tests;

use Magento\Checkout\Model\Session as CheckoutSession;
use Magento\Customer\Model\Session as CustomerSession;
use Magento\Framework\App\ResourceConnection;
use Magento\Framework\DB\TransactionFactory;
use Magento\Sales\Model\Order;
use Magento\Sales\Model\Order\Email\Sender\InvoiceSender;
use Magento\Sales\Model\Order\Email\Sender\OrderSender;
use Magento\Sales\Model\Order\Payment;
use Magento\Sales\Model\OrderFactory;
use Magento\Sales\Model\ResourceModel\Order as OrderResource;
use Magento\Sales\Model\Service\InvoiceService;
use OpenReceive\Magento\Vendor\OpenReceive\PaymentSettlement;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\PdoConnection;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Payment\Model\Host;
use OpenReceive\Payment\Model\Logger;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/magento.php';

/**
 * A settled payment and the order behind it, through the module's own Host,
 * over stand-ins for Magento's classes (Fixtures/magento.php) and the
 * engine's real payment table on SQLite.
 *
 * A paid order gets its held-back emails once, also when it has nothing to
 * ship and Magento moves it straight on to Complete. And an invoice stays
 * payable in the wallet whatever happens to its order: the payment invoices
 * the order only when the Lightning invoice was made for what the order
 * comes to then, in the same currency; otherwise the order is put on hold.
 */
class SettlementTest extends TestCase
{
    private SqlPaymentRepository $repository;

    private OrderSender $orderSender;

    private InvoiceSender $invoiceSender;

    private Host $host;

    /** @var list<string> */
    private array $warnings = [];

    protected function setUp(): void
    {
        OrderResource::$rows = [];
        $engine = new PdoConnection(new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]));
        PaymentsSchema::migrate($engine);
        $this->repository = new SqlPaymentRepository($engine, null);
        $this->orderSender = new OrderSender();
        $this->invoiceSender = new InvoiceSender();
        $this->warnings = [];
        $warnings = &$this->warnings;
        $log = new class ($warnings) extends \Psr\Log\AbstractLogger {
            /** @param list<string> $warnings */
            public function __construct(private array &$warnings)
            {
            }

            public function log($level, string|\Stringable $message, array $context = []): void
            {
                if ($level === 'warning') {
                    $this->warnings[] = (string) $message;
                }
            }
        };
        $this->host = new Host(
            new ResourceConnection(),
            new OrderFactory(),
            new OrderResource(),
            new CustomerSession(),
            new CheckoutSession(),
            new InvoiceService(),
            new TransactionFactory(),
            $this->orderSender,
            $this->invoiceSender,
            new Logger($log),
        );
    }

    /** A placed order waiting for its payment: $50.00, its emails held back. */
    private function order(int $id, bool $virtual = false): void
    {
        $order = new Order();
        $order->entityId = $id;
        $order->incrementId = sprintf('%09d', $id);
        $order->state = $order->status = Order::STATE_PENDING_PAYMENT;
        $order->grandTotal = $order->baseGrandTotal = '50.0000';
        $order->isVirtual = $virtual;
        $order->payment = new Payment();
        OrderResource::store($order);
    }

    private function change(int $id, callable $change): void
    {
        $order = OrderResource::stored($id);
        $change($order);
        OrderResource::store($order);
    }

    /** The invoice the checkout makes for what the order comes to now: its committed attempt. */
    private function invoice(int $order, string $name): string
    {
        $amount = $this->host->amountFor((string) $order);
        $this->assertNotNull($amount);
        $hash = hash('sha256', $name);
        $this->repository->commitAttempt((string) $order, $hash, [
            'reference' => (string) $order,
            'payment_hash' => $hash,
            'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 62_500_000,
            'created_at' => 1_000,
            'expires_at' => 1_600,
            'fiat_quote' => ['fiat' => ['currency' => $amount['currency'], 'value' => $amount['value']]],
        ]);
        return $hash;
    }

    /** The wallet reports the invoice paid: the engine's settlement, then the host's afterPaid, as the engine runs them. */
    private function settle(string $hash): bool
    {
        $host = $this->host;
        $settlement = null;
        $first = $this->repository->markPaidOnce($hash, 1_100, null, static function (PaymentSettlement $paid) use ($host, &$settlement): void {
            $host->onPaid($paid);
            $settlement = $paid;
        });
        if ($settlement !== null) {
            $host->afterPaid($settlement);
        }
        return $first;
    }

    /** The cron job's pass over a paid order whose emails may not have gone out. */
    private function cronSendsMissedEmails(int $order): void
    {
        $loaded = $this->host->order((string) $order);
        $this->assertNotNull($loaded);
        $this->host->sendEmails($loaded);
    }

    public function testAPaidOrderIsInvoicedAndGetsItsEmailsOnce(): void
    {
        $this->order(7);
        $hash = $this->invoice(7, 'shippable');

        $this->assertTrue($this->settle($hash));

        $order = OrderResource::stored(7);
        $this->assertSame(Order::STATE_PROCESSING, $order->state, 'it still has to ship');
        $this->assertCount(1, $order->invoices);
        $this->assertSame($hash, $order->invoices[0]->transactionId);
        $this->assertSame($hash, $order->payment->lastTransId);
        $this->assertSame([7], $this->orderSender->sent);
        $this->assertSame([$hash], $this->invoiceSender->sent);
        $this->assertSame([], $this->warnings);

        $this->assertFalse($this->settle($hash), 'settlement is write-once');
        $this->cronSendsMissedEmails(7);
        $this->assertSame([7], $this->orderSender->sent, 'the order email goes out once');
        $this->assertSame([$hash], $this->invoiceSender->sent, 'the invoice email goes out once');
    }

    /** A virtual or downloadable order has nothing to ship: Magento moves it from Processing on to Complete in the same save. */
    public function testAPaidOrderWithNothingToShipIsCompleteAndStillGetsItsEmailsOnce(): void
    {
        $this->order(7, virtual: true);
        $hash = $this->invoice(7, 'virtual');

        $this->assertTrue($this->settle($hash));

        $order = OrderResource::stored(7);
        $this->assertSame(Order::STATE_COMPLETE, $order->state);
        $this->assertSame([7], $this->orderSender->sent, 'the order email');
        $this->assertSame([$hash], $this->invoiceSender->sent, 'the invoice email');

        $this->cronSendsMissedEmails(7);
        $this->cronSendsMissedEmails(7);
        $this->assertSame([7], $this->orderSender->sent, 'once');
        $this->assertSame([$hash], $this->invoiceSender->sent, 'once');
    }

    public function testEmailsThatDidNotGoOutForACompleteOrderAreSentByTheCronPass(): void
    {
        $this->order(7, virtual: true);
        $hash = $this->invoice(7, 'virtual, mail down');
        $this->orderSender->works = $this->invoiceSender->works = false;
        $this->assertTrue($this->settle($hash));
        $this->assertSame(Order::STATE_COMPLETE, OrderResource::stored(7)->state);
        $this->assertSame([], $this->orderSender->sent);

        $this->orderSender->works = $this->invoiceSender->works = true;
        $this->cronSendsMissedEmails(7);
        $this->cronSendsMissedEmails(7);

        $this->assertSame([7], $this->orderSender->sent);
        $this->assertSame([$hash], $this->invoiceSender->sent);
    }

    /** A Complete order without this module's invoice has been through the merchant's hands: its emails are theirs. */
    public function testACompleteOrderTheMerchantInvoicedGetsNoEmailFromUs(): void
    {
        $this->order(7, virtual: true);
        $this->change(7, static function (Order $order): void {
            $order->state = $order->status = Order::STATE_COMPLETE;
            $order->toInvoice = false;
            $order->invoices[] = new Order\Invoice(7);
        });

        $this->cronSendsMissedEmails(7);

        $this->assertSame([], $this->orderSender->sent);
        $this->assertSame([], $this->invoiceSender->sent);
        $this->assertTrue(Host::emailsDue('processing', false));
        $this->assertTrue(Host::emailsDue('complete', true));
        $this->assertFalse(Host::emailsDue('complete', false));
        foreach (['pending_payment', 'holded', 'canceled', 'closed', 'payment_review'] as $state) {
            $this->assertFalse(Host::emailsDue($state, true), $state);
        }
    }

    /** @return iterable<string, array{0: callable(Order): void, 1: string}> */
    public static function changedOrders(): iterable
    {
        yield 'another total' => [
            static function (Order $order): void {
                $order->grandTotal = $order->baseGrandTotal = '80.0000';
            },
            '80.00 USD',
        ];
        yield 'another currency' => [
            static function (Order $order): void {
                $order->orderCurrencyCode = 'EUR';
            },
            '50.00 EUR',
        ];
    }

    /** @param callable(Order): void $change */
    #[DataProvider('changedOrders')]
    public function testAPaymentForAnEarlierPricePutsTheOrderOnHold(callable $change, string $now): void
    {
        $this->order(7);
        $hash = $this->invoice(7, 'earlier price');
        // The order changes after its Lightning invoice was made for $50.00; the invoice is still payable.
        $this->change(7, $change);

        $this->assertTrue($this->settle($hash), 'the money is recorded');

        $this->assertSame('settled', $this->repository->findByPaymentHash($hash)?->status);
        $order = OrderResource::stored(7);
        $this->assertSame(Order::STATE_HOLDED, $order->state, 'on hold, not Processing');
        $this->assertSame(Order::STATE_PENDING_PAYMENT, $order->holdBeforeState);
        $this->assertSame([], $order->invoices, 'not invoiced');
        $this->assertSame($hash, $order->payment->additionalInformation[Host::PAYMENT_HASH_KEY] ?? null);
        $this->assertCount(1, $order->comments);
        $this->assertStringContainsString("payment hash {$hash}, but its Lightning invoice was made for 50.00 USD and the order now comes to {$now}.", $order->comments[0]);
        $this->assertStringContainsString('62,500 sats', $order->comments[0]);
        $this->assertCount(1, $this->warnings);
        $this->assertStringContainsString("its invoice was made for 50.00 USD and the order now comes to {$now}; it was put on hold", $this->warnings[0]);
        $this->assertSame([], $this->orderSender->sent, 'no "paid" emails');
        $this->assertSame([], $this->invoiceSender->sent);
        $this->assertNull($this->host->amountFor('7'), 'no second invoice for an order on hold');

        // Later passes: the checkout's next poll, the cron job.
        $this->assertFalse($this->settle($hash));
        $this->cronSendsMissedEmails(7);
        $order = OrderResource::stored(7);
        $this->assertSame(Order::STATE_HOLDED, $order->state);
        $this->assertCount(1, $order->comments, 'said once');
        $this->assertCount(1, $this->warnings);
        $this->assertSame([], $this->orderSender->sent);
    }

    public function testAnOrderTheMerchantCanceledKeepsItsStateWhateverThePrice(): void
    {
        $this->order(7);
        $hash = $this->invoice(7, 'canceled');
        $this->change(7, static function (Order $order): void {
            $order->state = $order->status = Order::STATE_CANCELED;
            $order->grandTotal = '80.0000';
        });

        $this->assertTrue($this->settle($hash));

        $order = OrderResource::stored(7);
        $this->assertSame(Order::STATE_CANCELED, $order->state);
        $this->assertCount(1, $order->comments);
        $this->assertStringContainsString('while the order was canceled', $order->comments[0]);
    }
}
