<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Vectors;

use OpenReceive\Nwc\Requests;
use OpenReceive\Settlement\Settlement;
use OpenReceive\Tests\VectorSupport;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

final class NwcRequestResponseTest extends TestCase
{
    use VectorSupport;

    public function testRequestMappingAndResponseNormalizationMatchTheSharedVectors(): void
    {
        $wireCases = json_decode(file_get_contents(self::vectorsDir() . '/nwc-request-response.json'), false, 512, JSON_THROW_ON_ERROR)->cases;
        foreach (self::vector('nwc-request-response')['cases'] as $caseIndex => $case) {
            if ($case['method'] === 'make_invoice') {
                self::assertSameRecord($case['expected_nip47_request'], Requests::makeInvoiceRequest($case['openreceive_request']), $case['name']);
                if (isset($case['expected_openreceive_response'])) {
                    $actual = Requests::normalizeMakeInvoiceResponse($case['raw_response']);
                    foreach ($case['expected_openreceive_response'] as $key => $value) {
                        self::assertSame($value, $actual[$key] ?? null, "{$case['name']} response {$key}");
                    }
                }
                continue;
            }
            self::assertSameRecord($case['expected_nip47_request'], Requests::listTransactionsRequest($case['openreceive_request']), $case['name']);
            $wire = $wireCases[$caseIndex];
            if (isset($case['expected_error'])) {
                try {
                    Requests::normalizeListTransactionsResponse($wire->raw_response);
                    self::fail("{$case['name']} did not reject an unusable page");
                } catch (\InvalidArgumentException) {
                    self::addToAssertionCount(1);
                }
                continue;
            }
            if (isset($case['expected_openreceive_response'])) {
                $actual = Requests::normalizeListTransactionsResponse($wire->raw_response);
                $expected = $case['expected_openreceive_response'];
                if (isset($case['expected_skipped_rows'])) {
                    self::assertSame($case['expected_skipped_rows'], $actual['skipped_rows'] ?? 0, "{$case['name']} skipped rows");
                }
                self::assertCount(count($expected['transactions']), $actual['transactions'], "{$case['name']} row count");
                foreach ($expected['transactions'] as $index => $row) {
                    foreach ($row as $key => $value) {
                        self::assertSame($value, $actual['transactions'][$index][$key] ?? null, "{$case['name']} row {$index} {$key}");
                    }
                }
            }
        }
    }

    public function testAnUnrecognizedNonEmptyReplyFailsTheScanInsteadOfLookingEmpty(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        Requests::normalizeListTransactionsResponse(['result' => ['items' => [['payment_hash' => 'x']]]]);
    }

    public function testAllRowsUnusableFailsTheScan(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        Requests::normalizeListTransactionsResponse(['transactions' => [['payment_hash' => 'not-hex']]]);
    }

    public function testOneQuirkyRowIsSkippedAndCounted(): void
    {
        $result = Requests::normalizeListTransactionsResponse(['transactions' => [
            ['payment_hash' => 'not-hex'],
            ['payment_hash' => str_repeat('a', 64), 'amount' => 1000, 'state' => 'settled'],
        ]]);
        self::assertCount(1, $result['transactions']);
        self::assertSame(1, $result['skipped_rows']);
        // The wallet walk normalizes the client's page again: the count must survive,
        // or a full page with a dropped row reads as the end of the wallet's history.
        self::assertSame(1, Requests::normalizeListTransactionsResponse($result)['skipped_rows']);
    }

    /** The shared vector file carries this case; a consumer that skipped it would still pass the loop above. */
    public function testTheSharedVectorsCarryTheFractionalTimestampCase(): void
    {
        $names = array_column(self::vector('nwc-request-response')['cases'], 'name');
        self::assertContains('a timestamp with a fraction of a second is read as its whole second', $names);
        self::assertContains('make invoice response floors fractional timestamps', $names);
        self::assertContains('a null fee on a row is an absent fee, not an unreadable row', $names);
    }

    /** A new invoice's times are read as a history row's are; its amount is still exact. */
    public function testAMadeInvoicesTimesWithAFractionAreTheirWholeSeconds(): void
    {
        $made = Requests::normalizeMakeInvoiceResponse(['invoice' => 'lnbc1', 'payment_hash' => str_repeat('7a', 32), 'amount' => 200000, 'createdAt' => 1000.9, 'expiresAt' => 1600.5]);
        self::assertSame([1000, 1600], [$made['created_at'], $made['expires_at']]);
        self::assertSame(200000, $made['amount_msats']);
        $this->expectException(\InvalidArgumentException::class);
        Requests::normalizeMakeInvoiceResponse(['invoice' => 'lnbc1', 'payment_hash' => str_repeat('7a', 32), 'amount' => 200000, 'created_at' => 'soon']);
    }

    public function testANullFeeIsAnAbsentFee(): void
    {
        $row = Requests::normalizeTransaction(['type' => 'incoming', 'payment_hash' => str_repeat('7b', 32), 'amount' => 150000, 'state' => 'settled', 'settled_at' => 1717171717, 'fees_paid' => null]);
        self::assertArrayNotHasKey('fees_paid_msats', $row);
        self::assertSame('settled', Settlement::status($row));
    }

    public function testAWalletTimeWithAFractionIsItsWholeSecond(): void
    {
        $hash = str_repeat('7a', 32);
        $row = ['type' => 'incoming', 'payment_hash' => $hash, 'amount' => 150000, 'createdAt' => 1717171700.25, 'expiresAt' => 1717175300.999, 'settledAt' => 1717171717.5];
        $read = Requests::normalizeTransaction($row);
        self::assertSame([1717171700, 1717175300, 1717171717], [$read['created_at'], $read['expires_at'], $read['settled_at']]);
        self::assertSame('settled', Settlement::status($read), 'a paid row from a wallet with sub-second times is a paid row');
        self::assertTrue(Settlement::isSettled(['settled_at' => 1717171717.5]), 'the rule reads a raw row the same way');
        self::assertFalse(Settlement::isSettled(['settled_at' => 0.5]), 'less than one whole second is still zero');
        // A whole-number float and a digit string are read as before.
        self::assertSame(1717171717, Requests::normalizeTransaction(['payment_hash' => $hash, 'settled_at' => 1717171717.0])['settled_at']);
        self::assertSame(1717171717, Requests::normalizeTransaction(['payment_hash' => $hash, 'settled_at' => '1717171717'])['settled_at']);
    }

    /** @return iterable<string, array{array<string, mixed>}> */
    public static function unreadableRows(): iterable
    {
        yield 'a negative time with a fraction' => [['settled_at' => -1717171717.5]];
        yield 'a time that is not a number' => [['settled_at' => NAN]];
        yield 'an endless time' => [['created_at' => INF]];
        yield 'a time in words' => [['expires_at' => 'tomorrow']];
        yield 'a fraction written as text' => [['settled_at' => '1717171717.5']];
        yield 'an amount with a fraction' => [['amount' => 150000.5]];
        yield 'an amount_msats with a fraction' => [['amount_msats' => 150000.5]];
        yield 'a fee with a fraction' => [['fees_paid' => 1.5]];
    }

    /** Only a time is floored. Money stays exact, and what was refused before is refused now. */
    #[DataProvider('unreadableRows')]
    public function testWhatWasRefusedIsStillRefused(array $fields): void
    {
        $this->expectException(\InvalidArgumentException::class);
        Requests::normalizeTransaction(['payment_hash' => str_repeat('7a', 32), ...$fields]);
    }

    public function testAMadeInvoiceWithAFractionalAmountIsStillRefused(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        Requests::normalizeMakeInvoiceResponse(['invoice' => 'lnbc1', 'payment_hash' => str_repeat('7a', 32), 'amount' => 150000.5]);
    }

    public function testBigIntAmountsDecodedAsStringsCoerceToInts(): void
    {
        $raw = json_decode('{"invoice":"lnbc1","payment_hash":"' . str_repeat('b', 64) . '","amount":9007199254740991}', true, 512, JSON_BIGINT_AS_STRING);
        self::assertSame(9007199254740991, Requests::normalizeMakeInvoiceResponse($raw)['amount_msats']);
    }
}
