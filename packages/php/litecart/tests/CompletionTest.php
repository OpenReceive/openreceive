<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart\Tests;

use OpenReceiveLiteCart\Amounts;
use OpenReceiveLiteCart\Completion;
use OpenReceiveLiteCart\PaidPrice;
use OpenReceiveLiteCart\Runtime;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/**
 * What a settled payment does to its order. LiteCart lets staff edit an order
 * that waits for its payment, and the invoice made before the edit stays
 * payable: a payment moves the order to the paid status only when the invoice
 * was made for what the order owes now, in the same currency.
 */
final class CompletionTest extends TestCase
{
    private const HASH = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    /** The checkout data the engine commits for an order priced in a currency. */
    private static function quoted(string $value, string $currency): string
    {
        return (string) json_encode(['amount_msats' => 14_000_000, 'fiat_quote' => ['fiat' => ['value' => $value, 'currency' => $currency]]]);
    }

    public function testAnOrderThatDidNotChangeIsPaid(): void
    {
        $decision = Completion::decide(self::HASH, self::quoted('13.20', 'USD'), true, 'USD', Amounts::due('13.2000', '1.000000', 2));

        self::assertSame(Completion::PAID, $decision['outcome']);
        self::assertSame(['OpenReceive: paid 13.20 USD. Payment hash: ' . self::HASH], $decision['notes']);
    }

    public function testTheSameAmountWrittenWithOtherZerosIsStillPaid(): void
    {
        // LiteCart's currency went from two decimals to three, or the quote kept fewer zeros.
        self::assertSame(Completion::PAID, Completion::decide(self::HASH, self::quoted('13.2', 'USD'), true, 'USD', '13.200')['outcome']);
        self::assertSame(Completion::PAID, Completion::decide(self::HASH, self::quoted('1970', 'jpy'), true, 'JPY', '1970')['outcome']);
    }

    /** @return iterable<string, array{0: mixed, 1: string, 2: string, 3: string}> */
    public static function ordersThatChanged(): iterable
    {
        yield 'an item was added' => [self::quoted('13.20', 'USD'), 'USD', '21.70', 'a payment of 13.20 USD arrived'];
        yield 'an item was removed' => [self::quoted('13.20', 'USD'), 'USD', '4.00', 'a payment of 13.20 USD arrived'];
        yield 'one cent more' => [self::quoted('13.20', 'USD'), 'USD', '13.21', 'a payment of 13.20 USD arrived'];
        yield 'another currency, the same number' => [self::quoted('13.20', 'USD'), 'EUR', '13.20', 'a payment of 13.20 USD arrived'];
        yield 'the order is free now' => [self::quoted('13.20', 'USD'), 'USD', '0.00', 'a payment of 13.20 USD arrived'];
        yield 'the row names no price' => ['{"amount_msats":"x"}', 'USD', '13.20', 'a payment of an unknown amount arrived'];
        yield 'the row cannot be read' => ['not json', 'USD', '13.20', 'a payment of an unknown amount arrived'];
        yield 'no row data' => [null, 'USD', '13.20', 'a payment of an unknown amount arrived'];
    }

    #[DataProvider('ordersThatChanged')]
    public function testAPaymentForAnotherTotalOrCurrencyNeverMovesTheOrderToPaid(mixed $checkoutData, string $currency, string $due, string $says): void
    {
        $decision = Completion::decide(self::HASH, $checkoutData, true, $currency, $due);

        self::assertSame(Completion::OTHER_TOTAL, $decision['outcome']);
        self::assertCount(2, $decision['notes']);
        self::assertStringContainsString($says, $decision['notes'][0]);
        self::assertStringContainsString(self::HASH, $decision['notes'][0], 'the shop can find the payment');
        self::assertStringContainsString("it now comes to {$due} {$currency}", $decision['notes'][1]);
        self::assertStringContainsString('left it in "' . Runtime::AWAITING_NAME . '"', $decision['notes'][1]);
        self::assertStringContainsString('The money is in your wallet', $decision['notes'][1]);
    }

    public function testAnOrderSomeoneMovedKeepsItsStatusWhateverItOwes(): void
    {
        foreach (['13.20', '99.00'] as $due) {
            $decision = Completion::decide(self::HASH, self::quoted('13.20', 'USD'), false, 'USD', $due);
            self::assertSame(Completion::MOVED, $decision['outcome']);
            self::assertStringContainsString('paid 13.20 USD', $decision['notes'][0]);
            self::assertStringContainsString('left its status as it is', $decision['notes'][1]);
        }
    }

    public function testAPriceIsNeverComparedWithoutItsCurrency(): void
    {
        self::assertSame('13.20 USD', PaidPrice::ofCheckout(self::quoted('13.20', 'usd')));
        self::assertSame('14000 sats', PaidPrice::ofCheckout(['amount_msats' => 14_000_000]));
        self::assertSame('', PaidPrice::ofCheckout(['amount_msats' => 14_000_500]), 'not whole sats');
        self::assertSame('', PaidPrice::ofCheckout(['fiat_quote' => ['fiat' => ['value' => 13.2, 'currency' => 'USD']]]), 'a float is not an amount');

        self::assertTrue(PaidPrice::is('13.20 USD', ['currency' => 'usd', 'value' => '13.2']));
        self::assertFalse(PaidPrice::is('13.20 USD', ['currency' => 'EUR', 'value' => '13.20']));
        self::assertFalse(PaidPrice::is('13.20 USD', ['currency' => 'USD', 'value' => '13.21']));
        self::assertFalse(PaidPrice::is('13.20 USD', null));
        self::assertFalse(PaidPrice::is('', ['currency' => 'USD', 'value' => '13.20']));
        self::assertFalse(PaidPrice::is('13.20 USD', ['currency' => 'USD', 'value' => 13.2]));
        self::assertFalse(PaidPrice::is('13.20 USD', ['currency' => 'USD', 'value' => '-13.20']));
        self::assertFalse(PaidPrice::is('14000 sats', ['currency' => 'USD', 'value' => '14000']), 'sats are not dollars');
        self::assertTrue(PaidPrice::is('14000 sats', ['currency' => 'SATS', 'value' => '14000']));
        self::assertTrue(PaidPrice::is('14000 sats', ['currency' => 'BTC', 'value' => '0.00014']));
        self::assertFalse(PaidPrice::is('14000 sats', ['currency' => 'BTC', 'value' => '0.00015']));
    }
}
