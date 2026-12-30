<?php

declare(strict_types=1);

namespace OpenReceiveGrav\Tests;

use OpenReceive\Rates\StaticPriceProvider;
use OpenReceive\Server\Errors\ValidationError;
use OpenReceive\Server\Service;
use OpenReceive\Testing\FakeWallet;
use OpenReceiveGrav\Endpoint;
use OpenReceiveGrav\Offers;
use OpenReceiveGrav\Runtime;
use OpenReceiveGrav\Settings;
use PHPUnit\Framework\TestCase;

/** The parts of the plugin's wiring that need no Grav site. */
final class RuntimeTest extends TestCase
{
    public function testATagInAnotherCurrencyThanTheSitesIsPriced(): void
    {
        // The site's currency is USD, and one tag names its own. The tag reads as sellable…
        $offer = Offers::parse('[openreceive-paywall price="20.00" currency="aud"]text[/openreceive-paywall]', '/page', 'USD')[0];
        self::assertTrue($offer->sellable());
        // …so the engine must price it, as it does with the plugin's list of currencies.
        $service = new Service(new FakeWallet(), new StaticPriceProvider(), [], Runtime::priceCurrencies('USD'));
        $checkout = $service->prepareCheckout(['amount' => ['currency' => $offer->currency, 'value' => $offer->price]]);
        self::assertSame(['currency' => 'AUD', 'value' => '20.00'], $checkout['fiat_quote']['fiat']);
        // With the site's currency alone, which is what the plugin passed before, it is refused.
        $this->expectException(ValidationError::class);
        (new Service(new FakeWallet(), new StaticPriceProvider(), [], ['USD']))->prepareCheckout(['amount' => ['currency' => 'AUD', 'value' => '20.00']]);
    }

    public function testASiteThatPricesInSatsStillPricesATagInACurrency(): void
    {
        // "SATS" is no currency a feed quotes: as the only one, every tag in dollars failed and so did the rates.
        $currencies = Runtime::priceCurrencies('SATS');
        self::assertNotContains('SATS', $currencies);
        $service = new Service(new FakeWallet(), new StaticPriceProvider(), [], $currencies);
        self::assertSame('USD', $service->prepareCheckout(['amount' => ['currency' => 'USD', 'value' => '5.00']])['fiat_quote']['fiat']['currency']);
        self::assertArrayHasKey('usd', $service->listRates(['currencies' => [$currencies[0]]])['bitcoin']);
        self::assertSame(2_100_000, $service->prepareCheckout(['amount' => ['sats' => 2100]])['amount_msats']);
    }

    public function testTheSitesOwnCurrencyComesFirstAndOnlyQuotedOnesAreListed(): void
    {
        self::assertSame('EUR', Runtime::priceCurrencies(' eur ')[0]);
        self::assertSame('USD', Runtime::priceCurrencies('USD')[0]);
        self::assertSame(Runtime::priceCurrencies('USD'), array_values(array_unique(Runtime::priceCurrencies('USD'))));
        self::assertNotContains('KES', Runtime::priceCurrencies('KES'), 'a currency no feed quotes is not offered');
        self::assertContains('AUD', Runtime::priceCurrencies('KES'));
    }

    public function testASwapCodeThatDoesNotReadAsOneIsRefusedBeforeItIsSaved(): void
    {
        foreach (['https://swap.example/?key=k&secret=s', 'lightning+swapconnect://swap.example?key=k', 'not a code'] as $typed) {
            foreach ([static fn () => Runtime::checkSwapCode($typed), static fn () => Settings::save('lsc_uri_primary', $typed)] as $save) {
                try {
                    $save();
                    self::fail("saved {$typed}");
                } catch (\InvalidArgumentException $error) {
                    self::assertStringStartsWith('LSC URI', $error->getMessage());
                    self::assertStringNotContainsString($typed, $error->getMessage());
                }
            }
        }
        Runtime::checkSwapCode('lightning+swapconnect://swap.example?key=k&secret=s');
    }

    public function testTheRequestsQueryReachesTheEngine(): void
    {
        self::assertSame('http://localhost/openreceive/rates?currencies=USD,AUD', Endpoint::engineUrl('/rates', ['QUERY_STRING' => 'currencies=USD,AUD']));
        self::assertSame('http://localhost/openreceive/checkouts', Endpoint::engineUrl('/checkouts', []));
        self::assertSame('http://localhost/openreceive/rates', Endpoint::engineUrl('/rates', ['QUERY_STRING' => '']));
        self::assertSame('http://localhost/openreceive/rates', Endpoint::engineUrl('/rates', ['QUERY_STRING' => 'x=<script>']), 'anything else is left out');
        self::assertSame('http://localhost/openreceive/rates', Endpoint::engineUrl('/rates', ['QUERY_STRING' => ['a']]));
    }
}
