<?php

declare(strict_types=1);

namespace OpenReceiveGrav\Tests;

use OpenReceive\Storage\PdoConnection;
use OpenReceiveGrav\Offer;
use OpenReceiveGrav\Offers;
use OpenReceiveGrav\Orders;
use PHPUnit\Framework\TestCase;

final class OrdersTest extends TestCase
{
    private const ANN = 'browser-ann';
    private const BOB = 'browser-bob';

    private Orders $orders;

    protected function setUp(): void
    {
        $this->orders = new Orders(PdoConnection::fromDsn('sqlite::memory:'));
        $this->orders->migrate();
        $this->orders->migrate();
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
