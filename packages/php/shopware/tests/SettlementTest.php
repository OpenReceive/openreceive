<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Tests;

use OpenReceive\ConfigurationError;
use OpenReceive\PaymentSettlement;
use OpenReceive\Storage\PdoConnection;
use OpenReceive\Shopware\Tests\Fixtures\Plugin;
use OpenReceive\Shopware\Tests\Fixtures\Shop;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/**
 * The plugin's design claims, through the real engine over the shop's own
 * DBAL connection, with the fake wallet: a settled invoice moves the order's
 * transaction to paid inside the settlement transaction, a failure there
 * rolls both back for the next pass, an order nobody may pay any more is
 * never moved, and the repair pass finishes what a settlement left behind.
 */
final class SettlementTest extends TestCase
{
    /** @return iterable<string, array{0: string}> */
    public static function drivers(): iterable
    {
        return Shop::drivers();
    }

    #[DataProvider('drivers')]
    public function testASettledInvoiceMarksTheTransactionPaidOnce(string $driver): void
    {
        $plugin = new Plugin(Shop::open($driver));
        [$order, $transaction] = $plugin->shop->order();

        $hash = $plugin->invoice($order);
        $plugin->reconcile();
        self::assertSame('open', $plugin->shop->transactionState($transaction), 'an unpaid invoice changes nothing');

        $plugin->payAndReconcile($hash);
        self::assertSame('paid', $plugin->shop->transactionState($transaction));
        self::assertSame([['payment_hash' => $hash, 'status' => 'settled']], $plugin->shop->payments($order));
        self::assertSame([['transaction' => $transaction, 'hash' => $hash]], $plugin->states->calls);

        // Replays (another pass, the repair, the pay page coming back) move nothing again.
        $plugin->reconcile();
        self::assertTrue($plugin->settlement->completeIfSettled($order));
        self::assertCount(1, $plugin->states->calls);
    }

    #[DataProvider('drivers')]
    public function testAPaidOrderGetsNoSecondInvoice(string $driver): void
    {
        $plugin = new Plugin(Shop::open($driver));
        [$order] = $plugin->shop->order();
        $plugin->payAndReconcile($plugin->invoice($order));

        $again = $plugin->createCheckout($order);
        self::assertContains($again['status'], [404, 409], json_encode($again['body']) ?: '');
        self::assertNull($plugin->host->amountFor($order));
    }

    #[DataProvider('drivers')]
    public function testAFailedTransitionRollsTheSettlementBackForTheNextPass(string $driver): void
    {
        $plugin = new Plugin(Shop::open($driver));
        [$order, $transaction] = $plugin->shop->order();
        $hash = $plugin->invoice($order);

        $plugin->states->fail = true;
        $plugin->payAndReconcile($hash);
        self::assertSame('open', $plugin->shop->transactionState($transaction), 'the transition\'s write rolled back');
        self::assertSame('pending', $plugin->shop->payments($order)[0]['status'], 'the payment row rolled back with it');

        $plugin->states->fail = false;
        $plugin->reconcile();
        self::assertSame('paid', $plugin->shop->transactionState($transaction));
        self::assertSame('settled', $plugin->shop->payments($order)[0]['status']);
    }

    #[DataProvider('drivers')]
    public function testACancelledOrderIsNeverMoved(string $driver): void
    {
        $plugin = new Plugin(Shop::open($driver));
        [$order, $transaction] = $plugin->shop->order();
        $hash = $plugin->invoice($order);
        $plugin->shop->setOrderState($order, 'cancelled');
        $plugin->shop->setTransactionState($transaction, 'cancelled');

        $plugin->payAndReconcile($hash);
        self::assertSame('settled', $plugin->shop->payments($order)[0]['status'], 'the money is recorded');
        self::assertSame('cancelled', $plugin->shop->transactionState($transaction), 'the order is left as it is');
        self::assertSame([], $plugin->states->calls);
        self::assertStringContainsString('left it as it is', implode("\n", $plugin->logs));
        self::assertSame([], $plugin->orders->awaitingRepair());
        self::assertSame('cancelled', $plugin->orders->paidWhileClosed()[0]['state']);
    }

    #[DataProvider('drivers')]
    public function testAPaymentAfterTheMethodChangedLeavesTheOtherTransactionAlone(string $driver): void
    {
        $plugin = new Plugin(Shop::open($driver));
        [$order, $transaction] = $plugin->shop->order();
        $hash = $plugin->invoice($order);
        $plugin->shop->setTransactionState($transaction, 'cancelled');
        $other = $plugin->shop->transaction($order, 'open', $plugin->shop->otherMethod);

        $plugin->payAndReconcile($hash);
        self::assertSame('settled', $plugin->shop->payments($order)[0]['status']);
        self::assertSame('open', $plugin->shop->transactionState($other));
        self::assertSame([], $plugin->states->calls);
        self::assertStringContainsString('(another method)', $plugin->orders->paidWhileClosed()[0]['transaction']);
    }

    #[DataProvider('drivers')]
    public function testTheRepairFinishesATransactionThatCouldNotMoveThen(string $driver): void
    {
        $plugin = new Plugin(Shop::open($driver));
        [$order, $transaction] = $plugin->shop->order(transactionState: 'in_progress');
        $hash = $plugin->invoice($order);
        // The shop's state machine had no way from in_progress to paid when the money came.
        $plugin->shop->dropPaidTransitionFrom('in_progress');
        $plugin->payAndReconcile($hash);
        self::assertSame('settled', $plugin->shop->payments($order)[0]['status']);
        self::assertSame('in_progress', $plugin->shop->transactionState($transaction));
        self::assertSame([$order], $plugin->orders->awaitingRepair());

        $plugin->shop->addPaidTransitionFrom('in_progress');
        self::assertSame(1, $plugin->settlement->repair());
        self::assertSame('paid', $plugin->shop->transactionState($transaction));
        self::assertSame([], $plugin->orders->awaitingRepair());
        self::assertSame(0, $plugin->settlement->repair());
    }

    /**
     * An invoice stays payable after the order behind it changed. The
     * payment is recorded, the transaction is flagged instead of marked
     * paid, and nothing more happens on later passes.
     */
    #[DataProvider('drivers')]
    public function testAPaymentForAnEarlierTotalIsNotMarkedPaid(string $driver): void
    {
        $plugin = new Plugin(Shop::open($driver));
        [$order, $transaction] = $plugin->shop->order();
        $hash = $plugin->invoice($order);
        // The order is edited and now comes to more than the invoice was made for.
        $plugin->shop->setTransactionAmount($transaction, '80');
        self::assertSame($hash, $plugin->invoice($order), 'the live invoice is served again, at its own amount');

        $plugin->payAndReconcile($hash);
        self::assertSame('settled', $plugin->shop->payments($order)[0]['status'], 'the money is recorded');
        self::assertSame('paid_partially', $plugin->shop->transactionState($transaction), 'not paid in full');
        self::assertSame([], $plugin->states->calls);
        self::assertSame([['transaction' => $transaction, 'hash' => $hash, 'paid' => '23.99 USD', 'partially' => true]], $plugin->states->otherTotals);
        self::assertSame(['openreceive_payment_hash' => $hash, 'openreceive_paid_price' => '23.99 USD'], $plugin->shop->customFields($transaction));
        $warnings = array_values(array_filter($plugin->logs, static fn (string $line): bool => str_contains($line, 'was made for 23.99 USD')));
        self::assertCount(1, $warnings, implode("\n", $plugin->logs));
        self::assertStringContainsString('now comes to 80.00 USD', $warnings[0]);
        self::assertSame('paid_partially', $plugin->orders->paidWhileClosed()[0]['transaction'], 'the doctor lists it');
        self::assertNull($plugin->host->amountFor($order), 'no further invoice');

        // Replays: another pass, the repair, the pay page coming back.
        $logged = count($plugin->logs);
        $plugin->reconcile();
        self::assertSame(0, $plugin->settlement->repair());
        self::assertFalse($plugin->settlement->completeIfSettled($order));
        self::assertSame('paid_partially', $plugin->shop->transactionState($transaction));
        self::assertCount(1, $plugin->states->otherTotals);
        self::assertSame([], $plugin->states->calls);
        self::assertCount($logged, $plugin->logs, 'and it is not logged again');
    }

    #[DataProvider('drivers')]
    public function testAPaymentInAnEarlierCurrencyIsNotMarkedPaid(string $driver): void
    {
        $plugin = new Plugin(Shop::open($driver));
        [$order, $transaction] = $plugin->shop->order();
        $hash = $plugin->invoice($order);
        // The same number in another currency is another price.
        $plugin->shop->setOrderCurrency($order, 'AUD');

        $plugin->payAndReconcile($hash);
        self::assertSame('settled', $plugin->shop->payments($order)[0]['status']);
        self::assertSame('paid_partially', $plugin->shop->transactionState($transaction));
        self::assertSame([], $plugin->states->calls);
        self::assertSame('23.99 USD', $plugin->states->otherTotals[0]['paid']);
        self::assertStringContainsString('now comes to 23.99 AUD', implode("\n", $plugin->logs));

        $plugin->reconcile();
        self::assertFalse($plugin->settlement->completeIfSettled($order));
        self::assertCount(1, $plugin->states->otherTotals);
    }

    /** A state machine with no way to "paid (partially)" from there: the note alone, once, and the doctor's list. */
    #[DataProvider('drivers')]
    public function testAPaymentForAnEarlierTotalIsNotedWhereTheStateCannotMove(string $driver): void
    {
        $plugin = new Plugin(Shop::open($driver));
        [$order, $transaction] = $plugin->shop->order(transactionState: 'reminded');
        $hash = $plugin->invoice($order);
        $plugin->shop->dropPaidPartiallyTransitionFrom('reminded');
        $plugin->shop->setTransactionAmount($transaction, '19.5');

        $plugin->payAndReconcile($hash);
        self::assertSame('settled', $plugin->shop->payments($order)[0]['status']);
        self::assertSame('reminded', $plugin->shop->transactionState($transaction));
        self::assertSame([['transaction' => $transaction, 'hash' => $hash, 'paid' => '23.99 USD', 'partially' => false]], $plugin->states->otherTotals);
        self::assertSame('reminded', $plugin->orders->paidWhileClosed()[0]['transaction']);
        self::assertNull($plugin->host->amountFor($order), 'no further invoice: the customer has paid once');

        $logged = count($plugin->logs);
        $plugin->reconcile();
        self::assertSame(0, $plugin->settlement->repair());
        self::assertSame('reminded', $plugin->shop->transactionState($transaction));
        self::assertCount(1, $plugin->states->otherTotals);
        self::assertSame([], $plugin->states->calls);
        self::assertCount($logged, $plugin->logs);
    }

    #[DataProvider('drivers')]
    public function testSettlementRefusesAnotherConnection(string $driver): void
    {
        $plugin = new Plugin(Shop::open($driver));
        [$order] = $plugin->shop->order();
        $this->expectException(ConfigurationError::class);
        $plugin->settlement->onPaid(new PaymentSettlement($order, str_repeat('a', 64), time(), null, new PdoConnection(new \PDO('sqlite::memory:'))));
    }
}
