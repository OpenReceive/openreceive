<?php

declare(strict_types=1);

namespace OpenReceiveGrav\Tests;

use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\PdoConnection;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceiveGrav\Offer;
use OpenReceiveGrav\Offers;
use OpenReceiveGrav\Orders;
use PHPUnit\Framework\TestCase;

final class OrdersTest extends TestCase
{
    private const ANN = 'browser-ann';
    private const BOB = 'browser-bob';

    private Orders $orders;

    /** The engine's payment attempts, in the same database as the orders. */
    private SqlPaymentRepository $attempts;

    protected function setUp(): void
    {
        $connection = PdoConnection::fromDsn('sqlite::memory:');
        $this->orders = new Orders($connection);
        $this->orders->migrate();
        $this->orders->migrate();
        PaymentsSchema::migrate($connection);
        $this->attempts = new SqlPaymentRepository($connection);
    }

    /** An attempt of an order as the engine stores one, made $age seconds ago: a swap when $asset names what the payer sends. */
    private function attempt(string $reference, string $seed, int $age, ?string $asset = null): string
    {
        $hash = hash('sha256', $reference . ':' . $seed);
        $made = time() - $age;
        $this->attempts->commitAttempt($reference, $hash, [
            'reference' => $reference, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 4_000_000, 'created_at' => $made, 'expires_at' => $made + 3600, 'fiat_quote' => null,
        ], $asset === null ? null : ['version' => 1, 'provider_order' => [
            'provider' => 'fixedfloat', 'provider_order_id' => 'o-' . $asset, 'provider_token' => 't', 'pay_in_asset' => $asset,
            'deposit_address' => 'addr', 'deposit_amount' => '1.05', 'expires_at' => $made + 3600, 'state' => 'awaiting_deposit',
        ]]);
        return $hash;
    }

    private static function offer(string $tag): Offer
    {
        return Offers::parse($tag, '/page', 'USD')[0];
    }

    public function testAnOrderLeftUnpaidIsTakenUpAgainAtTheSamePrice(): void
    {
        $two = self::offer('[openreceive-paywall price="2.00"]a');
        $first = $this->orders->open($two, '/page', 'Title', self::ANN, null, 100);
        self::assertSame($first['reference'], $this->orders->open($two, '/page', 'Title', self::ANN, null, 200)['reference']);
        self::assertNotSame($first['reference'], $this->orders->open($two, '/page', 'Title', self::BOB, null, 200)['reference']);
        $three = $this->orders->open(self::offer('[openreceive-paywall price="3.00"]a'), '/page', 'Title', self::ANN, null, 300);
        self::assertSame(['3.00', Orders::AWAITING], [$three['price'], $three['status']]);
        self::assertNotSame($first['reference'], $three['reference']);
    }

    public function testAnOrderTakenUpAgainBringsBackItsAttempts(): void
    {
        $offer = self::offer('[openreceive-paywall price="2.00"]a');
        $order = $this->orders->open($offer, '/page', 'Title', self::ANN, null, 100)['reference'];
        self::assertSame(['resume' => null, 'refundable' => []], $this->orders->returning($order), 'a new order has nothing to come back to');

        $invoice = $this->attempt($order, 'ln', 30);
        self::assertSame(['resume' => ['payment_hash' => $invoice, 'rail' => 'lightning'], 'refundable' => []], $this->orders->returning($order));
    }

    public function testAnEarlierSwapOfTheOrderKeepsItsRefundScreen(): void
    {
        $offer = self::offer('[openreceive-paywall price="2.00"]a');
        $order = $this->orders->open($offer, '/page', 'Title', self::ANN, null, 100)['reference'];
        $first = $this->attempt($order, 'usdt', 120, 'USDT_TRON');
        $second = $this->attempt($order, 'sol', 60, 'SOL_SOL');
        // The newest swap is the one the checkout resumes, with its own refund screen inside.
        self::assertSame(['resume' => ['payment_hash' => $second, 'rail' => 'swap'], 'refundable' => [$first]], $this->orders->returning($order));

        $invoice = $this->attempt($order, 'ln', 30);
        self::assertSame(['resume' => ['payment_hash' => $invoice, 'rail' => 'lightning'], 'refundable' => [$second, $first]], $this->orders->returning($order));
        // Ann's browser is handed the same order again, and with it its attempts.
        self::assertSame($order, $this->orders->open($offer, '/page', 'Title', self::ANN, null, 200)['reference']);
    }

    public function testAnotherVisitorIsHandedAnOrderOfTheirOwnWithNoneOfTheAttempts(): void
    {
        $offer = self::offer('[openreceive-paywall price="2.00"]a');
        $anns = $this->orders->open($offer, '/page', 'Title', self::ANN, null, 100)['reference'];
        $this->attempt($anns, 'usdt', 120, 'USDT_TRON');
        $this->attempt($anns, 'ln', 30);

        // The same button, clicked in another browser, and by somebody signed in.
        foreach ([[self::BOB, null], ['', 'bob']] as [$browser, $username]) {
            $theirs = $this->orders->open($offer, '/page', 'Title', $browser, $username, 200)['reference'];
            self::assertNotSame($anns, $theirs);
            self::assertSame(['resume' => null, 'refundable' => []], $this->orders->returning($theirs));
        }
    }

    public function testAPaidPaywallStaysPaidAndAPaidButtonIsSoldAgain(): void
    {
        foreach ([['[openreceive-paywall price="2.00"]a', '[openreceive-paywall price="9.00"]b', true], ['[openreceive price="2.00"]Coffee[/openreceive]', '[openreceive price="2.00"]Coffee[/openreceive]', false]] as [$tag, $later, $kept]) {
            $order = $this->orders->open(self::offer($tag), '/page', 'Title', self::ANN, null, 100);
            $this->orders->markPaid($order['reference'], 'hash', 150);
            $again = $this->orders->open(self::offer($later), '/page', 'Title', self::ANN, null, 200);
            self::assertSame($kept, $again['reference'] === $order['reference']);
            self::assertSame($kept ? Orders::PAID : Orders::AWAITING, $again['status']);
        }
    }

    public function testAnOrderBelongsToItsBrowserAndItsAccountOnly(): void
    {
        $order = $this->orders->open(self::offer('[openreceive price=1 file=a.pdf /]'), '/page', 'Title', self::ANN, 'ann', 100)['reference'];
        self::assertTrue($this->orders->belongsTo($order, self::ANN, null));
        self::assertTrue($this->orders->belongsTo($order, self::BOB, 'ann'));
        self::assertFalse($this->orders->belongsTo($order, self::BOB, 'bob'));
        self::assertFalse($this->orders->belongsTo($order, self::BOB, null));
        self::assertFalse($this->orders->belongsTo($order, '', null));
        $noAccount = $this->orders->open(self::offer('[openreceive price=1 file=b.pdf /]'), '/page', 'Title', '', null, 100)['reference'];
        self::assertFalse($this->orders->belongsTo($noAccount, '', null));
    }

    public function testALinkOpensAPaidOrderInAFewBrowsers(): void
    {
        $order = $this->orders->open(self::offer('[openreceive-paywall price=1]a'), '/page', 'Title', self::ANN, null, 100);
        self::assertNull($this->orders->restore($order['token'], self::BOB), 'an unpaid order has no link');
        $this->orders->markPaid($order['reference'], 'hash', 150);
        self::assertNull($this->orders->restore(str_repeat('0', 32), self::BOB));
        for ($i = 1; $i < Orders::MAX_BROWSERS; $i++) {
            self::assertNotNull($this->orders->restore($order['token'], "browser-{$i}"));
        }
        self::assertNull($this->orders->restore($order['token'], self::BOB));
        self::assertNotNull($this->orders->restore($order['token'], 'browser-1'), 'a browser that has it keeps it');
        self::assertTrue($this->orders->belongsTo($order['reference'], self::ANN, null));
    }

    public function testAPaymentIsRecordedOnceAndNeverForAMissingOrder(): void
    {
        $order = $this->orders->open(self::offer('[openreceive price=1]x[/openreceive]'), '/page', 'Title', self::ANN, null, 100)['reference'];
        $this->orders->markPaid($order, 'first', 150);
        $this->orders->markPaid($order, 'second', 160);
        self::assertSame(['first', 150], [$this->orders->find($order)['payment_hash'], (int) $this->orders->find($order)['paid_at']]);
        self::assertSame([$order], array_column($this->orders->latest(10, Orders::PAID), 'reference'));
        $this->expectException(\RuntimeException::class);
        $this->orders->markPaid('OR-UNKNOWN', 'hash', 100);
    }
}
