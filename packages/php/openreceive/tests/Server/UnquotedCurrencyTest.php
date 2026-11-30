<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Server;

use OpenReceive\Rates\StaticPriceProvider;
use OpenReceive\Server\Errors\HttpError;
use OpenReceive\Server\Service;
use OpenReceive\Testing\FakeWallet;
use PHPUnit\Framework\TestCase;

/** A currency the live feeds never quote is a 400 that names it; a quoted one stays an outage. */
final class UnquotedCurrencyTest extends TestCase
{
    private function service(): Service
    {
        $clock = static fn (): int => 1000;
        return new Service(new FakeWallet($clock), new StaticPriceProvider(), [], ['USD', 'EUR', 'KES'], $clock);
    }

    private function refusal(callable $call): HttpError
    {
        try {
            $call();
        } catch (HttpError $error) {
            return $error;
        }
        self::fail('expected a refusal');
    }

    public function testAnAmountInACurrencyTheFeedsNeverQuoteIsA400ThatNamesIt(): void
    {
        $service = $this->service();
        $error = $this->refusal(static fn () => $service->createCheckout(['reference' => 'order-kes', 'amount' => ['currency' => 'KES', 'value' => '500']]));
        self::assertSame(400, $error->status);
        self::assertSame('INVALID_REQUEST', $error->errorCode);
        self::assertSame('The price feeds do not quote KES, so OpenReceive cannot price an amount in it. Supported currencies: https://openreceive.org/guides/currencies', $error->getMessage());
        self::assertSame(400, $this->refusal(static fn () => $service->listRates(['currencies' => ['KES']]))->status);
    }

    public function testACurrencyTheFeedsQuoteStillReadsAsAnOutage(): void
    {
        $service = $this->service();
        $error = $this->refusal(static fn () => $service->createCheckout(['reference' => 'order-eur', 'amount' => ['currency' => 'EUR', 'value' => '50']]));
        self::assertSame(503, $error->status);
    }
}
