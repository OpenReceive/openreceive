<?php
declare(strict_types=1);

namespace OpenReceive\WP;

use PHPUnit\Framework\TestCase;

/** Whether a paid invoice was made for what an order costs now. */
final class PaidPriceTest extends TestCase
{
    public function testAnInvoiceMadeForTheOrdersPricePaysIt(): void
    {
        $price = PaidPrice::ofCheckout(['amount_msats' => 14_000_000, 'fiat_quote' => ['fiat' => ['currency' => 'USD', 'value' => '7.00']]]);
        self::assertSame('7.00 USD', $price);
        self::assertTrue(PaidPrice::is($price, ['currency' => 'USD', 'value' => '7.00', 'description' => 'Order #1']));
        self::assertTrue(PaidPrice::is($price, ['currency' => 'usd', 'value' => '7']), 'the same price written another way');
        self::assertTrue(PaidPrice::is('007.50 USD', ['currency' => 'USD', 'value' => '7.5']));
    }

    public function testAnInvoiceMadeForAnotherPriceDoesNot(): void
    {
        self::assertFalse(PaidPrice::is('7.00 USD', ['currency' => 'USD', 'value' => '507.00']), 'the order costs more now');
        self::assertFalse(PaidPrice::is('7.00 USD', ['currency' => 'USD', 'value' => '6.99']), 'the order costs less now');
        self::assertFalse(PaidPrice::is('7.00 USD', ['currency' => 'AUD', 'value' => '7.00']), 'another currency');
        self::assertFalse(PaidPrice::is('7.00 USD', ['currency' => 'USD', 'value' => '70.0']));
    }

    public function testAPriceThatCannotBeReadIsNeverAMatch(): void
    {
        self::assertFalse(PaidPrice::is('7.00 USD', null), 'the order has no price: it is not payable');
        self::assertFalse(PaidPrice::is('', ['currency' => 'USD', 'value' => '7.00']), 'nothing was recorded');
        self::assertFalse(PaidPrice::is('7.00', ['currency' => 'USD', 'value' => '7.00']));
        self::assertFalse(PaidPrice::is('7.00 USD', ['currency' => 'USD', 'value' => 7.0]), 'a float is not an exact price');
        self::assertFalse(PaidPrice::is('7.00 USD', ['currency' => 'USD']));
        self::assertSame('', PaidPrice::ofCheckout(null));
        self::assertSame('', PaidPrice::ofCheckout(['amount_msats' => 0]));
        self::assertSame('', PaidPrice::ofCheckout(['amount_msats' => '14000000']));
    }

    public function testAStoreThatPricesInBitcoinIsComparedByTheInvoicesOwnAmount(): void
    {
        $price = PaidPrice::ofCheckout(['amount_msats' => 14_000_000, 'fiat_quote' => null]);
        self::assertSame('14000 sats', $price);
        self::assertTrue(PaidPrice::is($price, ['currency' => 'BTC', 'value' => '0.00014000']));
        self::assertTrue(PaidPrice::is($price, ['currency' => 'SATS', 'value' => '14000']));
        self::assertFalse(PaidPrice::is($price, ['currency' => 'BTC', 'value' => '0.00014001']));
        self::assertFalse(PaidPrice::is($price, ['currency' => 'USD', 'value' => '14000']), 'sats are not dollars');
    }
}
