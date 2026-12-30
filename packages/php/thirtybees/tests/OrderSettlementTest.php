<?php

declare(strict_types=1);

namespace OpenReceiveThirtyBees\Tests;

use OpenReceive\PaymentSettlement;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\PdoConnection;
use OpenReceive\Storage\SqlPaymentRepository;
use PHPUnit\Framework\TestCase;
use OpenReceiveThirtyBees\Completion;
use OpenReceiveThirtyBees\Host;
use OpenReceiveThirtyBees\Runtime;

require_once __DIR__ . '/Fixtures/shop.php';

/**
 * A settled payment and the order behind it, through the module's own Host
 * and Completion, over stand-ins for thirty bees' classes (Fixtures/shop.php).
 *
 * An invoice stays payable in the wallet after the merchant changed its
 * order. The payment completes the order only when the invoice was made for
 * what the order owed then, in the same currency; otherwise the order goes to
 * "Payment error", once, with the payment recorded on it for what was paid.
 * thirty bees' own work (the state change) runs with PDO's errors silent.
 */
final class OrderSettlementTest extends TestCase
{
    private const AWAITING = 31;

    private const BACKORDER_UNPAID = 12;

    private const PAID = 2;

    private const ERROR = 8;

    private const USD = 1;

    private const EUR = 2;

    private \PDO $pdo;

    private SqlPaymentRepository $repository;

    protected function setUp(): void
    {
        $this->pdo = \ShopFixture::reset();
        \ShopFixture::$configuration = [
            Runtime::AWAITING_SETTING => self::AWAITING,
            'PS_OS_OUTOFSTOCK_UNPAID' => self::BACKORDER_UNPAID,
            'PS_OS_PAYMENT' => self::PAID,
            'PS_OS_OUTOFSTOCK_PAID' => 9,
            'PS_OS_ERROR' => self::ERROR,
        ];
        $this->pdo->exec("INSERT INTO tb_currency (id_currency, iso_code, conversion_rate) VALUES (1, 'USD', 1), (2, 'EUR', 0.9)");
        $engine = new PdoConnection($this->pdo);
        Runtime::engineWork(static fn () => PaymentsSchema::migrate($engine, Runtime::table(), Runtime::metaTable()));
        $this->repository = new SqlPaymentRepository($engine, null, Runtime::table(), Runtime::metaTable());
    }

    private function order(int $id, string $total, int $currency = self::USD, string $paidByHand = '0.000000', int $state = self::AWAITING): void
    {
        $this->pdo->prepare('INSERT INTO tb_orders (id_order, reference, id_cart, id_currency, current_state, module, total_paid_tax_incl, total_paid_real) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            ->execute([$id, 'XKBKNABJK', 40 + $id, $currency, $state, Runtime::MODULE, $total, $paidByHand]);
    }

    /** The invoice the checkout makes for what the order owes now: its committed attempt. */
    private function invoice(int $order, string $name): string
    {
        $amount = $this->amountFor($order);
        $this->assertNotNull($amount);
        $hash = hash('sha256', $name);
        Runtime::engineWork(fn () => $this->repository->commitAttempt((string) $order, $hash, [
            'reference' => (string) $order,
            'payment_hash' => $hash,
            'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 62_500_000,
            'created_at' => 1_000,
            'expires_at' => 1_600,
            'fiat_quote' => ['fiat' => ['currency' => $amount['currency'], 'value' => $amount['value']]],
        ]));
        return $hash;
    }

    /** The wallet reports the invoice paid: the engine's settlement, then the host's afterPaid, as the engine runs them. */
    private function settle(string $hash): bool
    {
        return Runtime::engineWork(function () use ($hash): bool {
            $host = new Host();
            $settlement = null;
            $first = $this->repository->markPaidOnce($hash, 1_100, null, static function (PaymentSettlement $paid) use ($host, &$settlement): void {
                $host->onPaid($paid);
                $settlement = $paid;
            });
            if ($settlement !== null) {
                $host->afterPaid($settlement);
            }
            return $first;
        });
    }

    /** @return array<string, mixed>|null */
    private function amountFor(int $order): ?array
    {
        return Runtime::engineWork(static fn (): ?array => (new Host())->amountFor((string) $order));
    }

    private function state(int $order): int
    {
        return (int) $this->pdo->query('SELECT current_state FROM tb_orders WHERE id_order = ' . $order)->fetchColumn();
    }

    /** @return list<array{id_currency: int, amount: string}> */
    private function payments(): array
    {
        return array_map(
            static fn (array $row): array => ['id_currency' => (int) $row['id_currency'], 'amount' => number_format((float) $row['amount'], 2, '.', '')],
            $this->pdo->query('SELECT id_currency, amount FROM tb_order_payment ORDER BY id_order_payment')->fetchAll(\PDO::FETCH_ASSOC),
        );
    }

    /** Every later pass: the checkout's next poll, the cron pass, the repair. */
    private function replay(string $hash, int $order): void
    {
        $this->assertFalse($this->settle($hash), 'settlement is write-once');
        Runtime::engineWork(static function () use ($order): void {
            Completion::complete($order);
            Completion::repair();
        });
    }

    public function testAPaymentForWhatTheOrderOwesIsAccepted(): void
    {
        $this->order(7, '50.000000');
        $hash = $this->invoice(7, 'accepted');

        $this->assertTrue($this->settle($hash));

        $this->assertSame(self::PAID, $this->state(7));
        $this->assertSame([['id_currency' => self::USD, 'amount' => '50.00']], $this->payments());
        $this->assertSame([['order' => 7, 'state' => self::PAID, 'email' => true, 'errors' => \PDO::ERRMODE_SILENT]], \ShopFixture::$history);
        $this->assertSame([], \ShopFixture::$log);
        $this->replay($hash, 7);
        $this->assertCount(1, \ShopFixture::$history);
        $this->assertCount(1, $this->payments());
        $this->assertSame(0, \ShopFixture::$locksHeld);
    }

    /** The merchant took $20.00 in cash and recorded it on the order: the checkout charges the other $30.00. */
    public function testAnOrderPartlyPaidByHandIsChargedTheRestAndAccepted(): void
    {
        $this->order(7, '50.000000', paidByHand: '20.000000');
        $this->assertSame(['currency' => 'USD', 'value' => '30.00', 'description' => 'Order XKBKNABJK'], $this->amountFor(7));
        $hash = $this->invoice(7, 'the rest');

        $this->assertTrue($this->settle($hash));

        $this->assertSame(self::PAID, $this->state(7));
        $this->assertSame([['id_currency' => self::USD, 'amount' => '30.00']], $this->payments());
        $this->assertSame('50.000000', number_format((float) $this->pdo->query('SELECT total_paid_real FROM tb_orders WHERE id_order = 7')->fetchColumn(), 6, '.', ''));
        $this->assertSame([], \ShopFixture::$log);
    }

    public function testAnOrderPaidInFullByHandIsNotCharged(): void
    {
        $this->order(7, '50.000000', paidByHand: '50.000000');
        $this->assertNull($this->amountFor(7));
    }

    /** A cart thirty bees split into two orders is one payment, for what both owe. */
    public function testASplitCartIsPaidAsOne(): void
    {
        $this->order(7, '30.000000');
        $this->pdo->exec('UPDATE tb_orders SET id_cart = 47 WHERE id_order = 7');
        $this->pdo->prepare('INSERT INTO tb_orders (id_order, reference, id_cart, id_currency, current_state, module, total_paid_tax_incl) VALUES (8, ?, 47, 1, ?, ?, ?)')
            ->execute(['XKBKNABJK', self::BACKORDER_UNPAID, Runtime::MODULE, '20.000000']);
        $this->assertSame('50.00', $this->amountFor(7)['value'] ?? null);
        $hash = $this->invoice(7, 'split');

        $this->assertTrue($this->settle($hash));

        $this->assertSame(self::PAID, $this->state(7));
        $this->assertSame(9, $this->state(8), 'accepted, then on backorder (paid)');
        $this->assertSame([], \ShopFixture::$log);
    }

    public function testAPaymentForAnEarlierTotalIsNotAccepted(): void
    {
        $this->order(7, '50.000000');
        $hash = $this->invoice(7, 'earlier total');
        // The merchant adds a product to the order: it now comes to $80.00. The $50.00 invoice is still payable.
        $this->pdo->exec("UPDATE tb_orders SET total_paid_tax_incl = '80.000000' WHERE id_order = 7");

        $this->assertTrue($this->settle($hash), 'the money is recorded');

        $this->assertSame('settled', Runtime::engineWork(fn () => $this->repository->findByPaymentHash($hash))?->status);
        $this->assertSame(self::ERROR, $this->state(7), 'Payment error, not Payment accepted');
        $this->assertSame([['id_currency' => self::USD, 'amount' => '50.00']], $this->payments(), 'the order shows what was paid');
        $this->assertSame([['order' => 7, 'state' => self::ERROR, 'email' => true, 'errors' => \PDO::ERRMODE_SILENT]], \ShopFixture::$history);
        $this->assertCount(1, \ShopFixture::$log);
        $this->assertStringContainsString('its invoice was made for 50.00 USD and the order then owed 80.00 USD', \ShopFixture::$log[0]);
        $this->assertStringContainsString($hash, \ShopFixture::$log[0]);

        $this->replay($hash, 7);
        $this->assertSame(self::ERROR, $this->state(7));
        $this->assertCount(1, \ShopFixture::$history, 'moved once');
        $this->assertCount(1, \ShopFixture::$log, 'said once');
        $this->assertCount(1, $this->payments());
        $this->assertSame([], Runtime::engineWork(fn () => Completion::pending(new PdoConnection($this->pdo), _DB_PREFIX_, [self::AWAITING, self::BACKORDER_UNPAID])), 'nothing left to repair');
        $this->assertSame(0, \ShopFixture::$locksHeld);
    }

    /** A payment the merchant recorded by hand after the invoice was made: the invoice is for more than the order owes. */
    public function testAPaymentForMoreThanTheOrderStillOwesIsNotAccepted(): void
    {
        $this->order(7, '50.000000');
        $hash = $this->invoice(7, 'before the cash');
        $this->pdo->exec("UPDATE tb_orders SET total_paid_real = '20.000000' WHERE id_order = 7");

        $this->assertTrue($this->settle($hash));

        $this->assertSame(self::ERROR, $this->state(7));
        $this->assertStringContainsString('its invoice was made for 50.00 USD and the order then owed 30.00 USD', \ShopFixture::$log[0] ?? '');
        $this->replay($hash, 7);
        $this->assertCount(1, \ShopFixture::$history);
        $this->assertCount(1, \ShopFixture::$log);
    }

    public function testAPaymentInAnEarlierCurrencyIsNotAccepted(): void
    {
        $this->order(7, '50.000000');
        $hash = $this->invoice(7, 'earlier currency');
        // The order is now in euros, same number: 50.00 EUR is not 50.00 USD.
        $this->pdo->exec('UPDATE tb_orders SET id_currency = ' . self::EUR . ' WHERE id_order = 7');

        $this->assertTrue($this->settle($hash));

        $this->assertSame(self::ERROR, $this->state(7));
        $this->assertSame([['id_currency' => self::USD, 'amount' => '50.00']], $this->payments(), 'recorded in the currency it was charged in');
        $this->assertCount(1, \ShopFixture::$log);
        $this->assertStringContainsString('its invoice was made for 50.00 USD and the order is now in EUR', \ShopFixture::$log[0]);

        $this->replay($hash, 7);
        $this->assertCount(1, \ShopFixture::$history);
        $this->assertCount(1, \ShopFixture::$log);
        $this->assertCount(1, $this->payments());
    }

    /** The shop no longer has the currency at all: thirty bees cannot hold the payment, the order still is not accepted. */
    public function testAPaymentInACurrencyTheShopDroppedIsNotAccepted(): void
    {
        $this->order(7, '50.000000');
        $hash = $this->invoice(7, 'dropped currency');
        $this->pdo->exec('UPDATE tb_orders SET id_currency = ' . self::EUR . ' WHERE id_order = 7');
        $this->pdo->exec('DELETE FROM tb_currency WHERE id_currency = ' . self::USD);

        $this->assertTrue($this->settle($hash));

        $this->assertSame(self::ERROR, $this->state(7));
        $this->assertSame([], $this->payments());
        $this->assertCount(1, \ShopFixture::$log);
        $this->replay($hash, 7);
        $this->assertCount(1, \ShopFixture::$history);
        $this->assertCount(1, \ShopFixture::$log);
    }

    /** thirty bees does not find a currency the merchant deleted: no order payment in it, and the order is not accepted. */
    public function testAPaymentInADeletedCurrencyIsNotAccepted(): void
    {
        $this->order(7, '50.000000');
        $hash = $this->invoice(7, 'deleted currency');
        $this->pdo->exec('UPDATE tb_orders SET id_currency = ' . self::EUR . ' WHERE id_order = 7');
        $this->pdo->exec('UPDATE tb_currency SET deleted = 1 WHERE id_currency = ' . self::USD);

        $this->assertTrue($this->settle($hash));

        $this->assertSame(self::ERROR, $this->state(7));
        $this->assertSame([], $this->payments());
        $this->assertCount(1, \ShopFixture::$log);
    }

    public function testAnOrderTheMerchantCancelledKeepsItsStateWhateverThePrice(): void
    {
        $this->order(7, '50.000000');
        $hash = $this->invoice(7, 'cancelled');
        $this->pdo->exec("UPDATE tb_orders SET current_state = 6, total_paid_tax_incl = '80.000000' WHERE id_order = 7");

        $this->assertTrue($this->settle($hash));

        $this->assertSame(6, $this->state(7));
        $this->assertSame([], \ShopFixture::$history);
        $this->assertCount(1, \ShopFixture::$log);
        $this->assertStringContainsString('someone moved it out of', \ShopFixture::$log[0]);
    }
}
