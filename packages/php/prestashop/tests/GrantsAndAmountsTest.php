<?php

declare(strict_types=1);

namespace PrestaShop\Module\OpenReceive\Tests;

use OpenReceive\Rates\StaticPriceProvider;
use OpenReceive\Server\Service;
use OpenReceive\Testing\FakeWallet;
use PHPUnit\Framework\TestCase;
use PrestaShop\Module\OpenReceive\Amounts;
use PrestaShop\Module\OpenReceive\Grants;
use PrestaShop\Module\OpenReceive\Runtime;

/**
 * The cookie's list of orders a browser may pay, the checkout's token check,
 * and order totals as exact decimals.
 */
final class GrantsAndAmountsTest extends TestCase
{
    public function testAGrantListKeepsTheNewestOrdersOnce(): void
    {
        $value = '';
        foreach ([3, 5, 3, 7] as $order) {
            $value = Grants::add($value, $order);
        }
        $this->assertSame('5,3,7', $value);
        $this->assertTrue(Grants::allows($value, 3));
        $this->assertFalse(Grants::allows($value, 4));
        $this->assertFalse(Grants::allows($value, 0));

        for ($order = 100; $order < 100 + Grants::MAX + 5; $order++) {
            $value = Grants::add($value, $order);
        }
        $this->assertCount(Grants::MAX, Grants::parse($value));
        $this->assertFalse(Grants::allows($value, 7), 'the oldest grants fall off');
        $this->assertTrue(Grants::allows($value, 100 + Grants::MAX + 4));
    }

    public function testAGrantListIgnoresAnythingButOrderIds(): void
    {
        $this->assertSame([12, 9], Grants::parse('12,abc,,-3,0,9,1e3, 4'));
        $this->assertFalse(Grants::allows('1,2', -1));
    }

    public function testTheTokenMustMatchExactly(): void
    {
        $token = str_repeat('ab', 32);
        $this->assertTrue(Grants::tokenMatches($token, $token));
        $this->assertFalse(Grants::tokenMatches($token, strtoupper($token)));
        $this->assertFalse(Grants::tokenMatches($token, null));
        $this->assertFalse(Grants::tokenMatches($token, ''));
        // No token in the cookie yet matches nothing, not even an empty header.
        $this->assertFalse(Grants::tokenMatches('', ''));
    }

    public function testTotalsSumAndRoundAsDecimals(): void
    {
        $this->assertSame('12.50', Amounts::total(['12.500000'], 2));
        $this->assertSame('0.30', Amounts::total(['0.100000', '0.200000'], 2));
        $this->assertSame('10.01', Amounts::total(['10.005000'], 2));
        $this->assertSame('1235', Amounts::total(['1234.500000'], 0));
        $this->assertSame('7.000', Amounts::total(['7'], 3));
        $this->assertTrue(Amounts::isPositive('0.01'));
        $this->assertFalse(Amounts::isPositive('0.000000'));
    }

    public function testATotalMustBeANonNegativeDecimal(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        Amounts::total(['-1.00'], 2);
    }

    public function testAnOrderInAustralianDollarsIsQuotedInAustralianDollars(): void
    {
        // A shop whose default currency is AUD (id 3), selling in USD too.
        $codes = Runtime::currencyCodes([['id_currency' => '1', 'iso_code' => 'usd'], ['id_currency' => '3', 'iso_code' => 'AUD']], 3);
        $this->assertSame(['AUD', 'USD'], $codes);
        // What Host::amountFor sends for an order of A$20.00 in that currency.
        $amount = ['currency' => 'AUD', 'value' => Amounts::total(['20.000000'], 2)];
        $quote = (new Service(new FakeWallet(), new StaticPriceProvider(), [], $codes))->prepareCheckout(['amount' => $amount]);
        // The static price is BTC/AUD 80000.00: A$20.00 is 25,000 sats.
        $this->assertSame(25_000_000, $quote['amount_msats']);
        $this->assertSame(['currency' => 'AUD', 'value' => '20.00'], $quote['fiat_quote']['fiat']);
    }

    public function testACurrencyThePriceFeedsNeverQuoteIsDroppedAndNotOffered(): void
    {
        // Kenyan shillings, the default, beside AUD and USD: the feeds quote no KES.
        $rows = [['id_currency' => '1', 'iso_code' => 'USD'], ['id_currency' => '2', 'iso_code' => 'KES'], ['id_currency' => '3', 'iso_code' => 'AUD']];
        $this->assertSame(['USD', 'AUD'], Runtime::currencyCodes($rows, 2));
        $this->assertSame(['USD'], Runtime::currencyCodes([['id_currency' => '2', 'iso_code' => 'KES']], 2), 'nothing quoted keeps the USD fallback');
        $this->assertFalse(Runtime::quoted('KES'), 'checkout hides the method in KES');
        $this->assertTrue(Runtime::quoted('AUD'));
        $this->assertTrue(Runtime::quoted('usd'));
    }
}
