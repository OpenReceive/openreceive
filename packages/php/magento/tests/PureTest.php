<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Tests;

use OpenReceive\Payment\Model\Amounts;
use OpenReceive\Payment\Model\CronStatus;
use OpenReceive\Payment\Model\Endpoint;
use OpenReceive\Payment\Model\Grants;
use OpenReceive\Payment\Model\Host;
use OpenReceive\Payment\Model\PayToken;
use OpenReceive\Payment\Model\Runtime;
use OpenReceive\Magento\Vendor\OpenReceive\Rates\StaticPriceProvider;
use OpenReceive\Magento\Vendor\OpenReceive\Server\Service;
use OpenReceive\Magento\Vendor\OpenReceive\Testing\FakeWallet;
use PHPUnit\Framework\TestCase;

/**
 * The pay page's token, the session's list of orders a browser may pay, the
 * form key check, order totals as exact decimals, the routes the module
 * hands the engine and the cron warning.
 */
class PureTest extends TestCase
{
    private const KEY = 'a3f1c0de5b7e9a2d4c6f8b0e1a3c5d7f';

    public function testAPayTokenOpensOnlyItsOwnOrder(): void
    {
        $token = PayToken::make(42, 'protect-42', self::KEY);
        $this->assertMatchesRegularExpression('/\A[0-9a-f]{64}\z/', $token);
        $this->assertTrue(PayToken::matches(42, 'protect-42', self::KEY, $token));
        $this->assertFalse(PayToken::matches(43, 'protect-42', self::KEY, $token), 'another order');
        $this->assertFalse(PayToken::matches(42, 'protect-other', self::KEY, $token), 'another protect code');
        $this->assertFalse(PayToken::matches(42, 'protect-42', 'another-key', $token), 'another install');
        $this->assertFalse(PayToken::matches(42, 'protect-42', self::KEY, strtoupper($token)));
        $this->assertFalse(PayToken::matches(42, 'protect-42', self::KEY, null));
        $this->assertFalse(PayToken::matches(42, 'protect-42', self::KEY, ['array']));
        $this->assertFalse(PayToken::matches(42, '', self::KEY, $token), 'an order without a protect code has no link');
    }

    public function testThePayTokenUsesTheNewestCryptKey(): void
    {
        $this->assertSame('new', PayToken::newestKey("old\nnew"));
        $this->assertSame('only', PayToken::newestKey('only'));
        $this->assertSame('', PayToken::newestKey(''));
        $this->expectException(\InvalidArgumentException::class);
        PayToken::make(1, 'protect', '');
    }

    public function testAGrantListKeepsTheNewestOrdersOnce(): void
    {
        $value = null;
        foreach ([3, 5, 3, 7] as $order) {
            $value = Grants::add($value, $order);
        }
        $this->assertSame([5, 3, 7], $value);
        $this->assertTrue(Grants::allows($value, 3));
        $this->assertFalse(Grants::allows($value, 4));
        $this->assertFalse(Grants::allows($value, 0));
        for ($order = 100; $order < 100 + Grants::MAX + 5; $order++) {
            $value = Grants::add($value, $order);
        }
        $this->assertCount(Grants::MAX, $value);
        $this->assertFalse(Grants::allows($value, 7), 'the oldest grants fall off');
        $this->assertSame([12, 9], Grants::parse([12, 'abc', -3, 0, 9, '4', 9]));
        $this->assertSame([], Grants::parse('12,13'));
    }

    public function testTheFormKeyMustMatchExactly(): void
    {
        $key = 'AbCdEfGh12345678';
        $this->assertTrue(Grants::tokenMatches($key, $key));
        $this->assertFalse(Grants::tokenMatches($key, strtolower($key)));
        $this->assertFalse(Grants::tokenMatches($key, null));
        $this->assertFalse(Grants::tokenMatches($key, ''));
        $this->assertFalse(Grants::tokenMatches('', ''), 'no form key matches nothing');
    }

    public function testTotalsRoundAsDecimals(): void
    {
        $this->assertSame('12.50', Amounts::total('12.5000'));
        $this->assertSame('10.01', Amounts::total('10.0050'));
        $this->assertSame('1234.00', Amounts::total('1234'));
        $this->assertTrue(Amounts::isPositive('0.01'));
        $this->assertFalse(Amounts::isPositive('0.00'));
        $this->expectException(\InvalidArgumentException::class);
        Amounts::total('-1.00');
    }

    public function testOnlyTheEnginesRoutesReachIt(): void
    {
        $this->assertSame('/checkouts', Endpoint::enginePath('/openreceive/checkouts'));
        $this->assertSame('/checkouts/prepare', Endpoint::enginePath('/openreceive/checkouts/prepare/'));
        $this->assertSame('/payments/check', Endpoint::enginePath('openreceive/payments/check'));
        $this->assertSame('/swaps/refunds', Endpoint::enginePath('/openreceive/swaps/refunds'));
        $this->assertSame('/rates', Endpoint::enginePath('/openreceive/rates'));
        // An unknown route below a known name is the engine's 404 to give.
        $this->assertSame('/payments/nope', Endpoint::enginePath('/openreceive/payments/nope'));
        // The pay page and everything else stay Magento's.
        $this->assertNull(Endpoint::enginePath('/openreceive/pay'));
        $this->assertNull(Endpoint::enginePath('/openreceive'));
        $this->assertNull(Endpoint::enginePath('/checkout/onepage/success'));
        $this->assertNull(Endpoint::enginePath('/openreceive/checkouts/../admin'));
        $this->assertNull(Endpoint::enginePath('/openreceive/Checkouts'));
        $this->assertTrue(Endpoint::routeShaped('/payments/check'));
        $this->assertFalse(Endpoint::routeShaped(''));
        $this->assertSame('abc', Endpoint::header(['X-CSRF-Token' => ['abc']], 'x-csrf-token'));
        $this->assertSame('json', Endpoint::header(['content-type' => 'json'], 'content-type'));
        $this->assertNull(Endpoint::header([], 'x-csrf-token'));
    }

    public function testARoutesQueryReachesTheEngine(): void
    {
        // GET /openreceive/rates?currencies=EUR,USD: the engine reads the filter from the query.
        $this->assertSame('http://localhost/openreceive/rates?currencies=EUR%2CUSD', Endpoint::engineUri('/rates', 'currencies=EUR%2CUSD'));
        $this->assertSame('http://localhost/openreceive/rates?currencies=eur,usd', Endpoint::engineUri('/rates', 'currencies=eur,usd'));
        $this->assertSame('http://localhost/openreceive/rates', Endpoint::engineUri('/rates', ''));
        $this->assertSame('http://localhost/openreceive/payments/check', Endpoint::engineUri('/payments/check', ''));
        // A query that is more than names and values is not passed on.
        $this->assertSame('http://localhost/openreceive/rates', Endpoint::engineUri('/rates', 'currencies=<script>'));
        $this->assertSame('http://localhost/openreceive/rates', Endpoint::engineUri('/rates', 'currencies=EUR#top'));
        $this->assertSame('http://localhost/openreceive/rates', Endpoint::engineUri('/rates', "currencies=EUR\nUSD"));
    }

    public function testASwapCodeThatIsNotOneIsRefusedBeforeItIsSaved(): void
    {
        $swap = 'lightning+swapconnect://swaps.example/v1?key=key-one&secret=secret-one';
        $this->assertSame($swap, Runtime::swapCode('  ' . $swap . "\n"));
        $refused = [
            'lsc://swaps.example/v1?key=key-one&secret=secret-one',
            'https://swaps.example/v1?key=key-one&secret=secret-one',
            'lightning+swapconnect://swaps.example/v1?key=key-one',
            'key-one:secret-one',
            '',
        ];
        foreach ($refused as $code) {
            try {
                Runtime::swapCode($code);
                $this->fail('Took a swap provider code the engine cannot read.');
            } catch (\InvalidArgumentException $error) {
                $this->assertStringStartsWith('LSC_URI_PRIMARY is not a swap provider code: ', $error->getMessage());
                $this->assertStringNotContainsString('secret-one', $error->getMessage());
            }
        }
    }

    public function testTheSettingsPageChecksTheSwapCodeToo(): void
    {
        $settings = (string) file_get_contents(dirname(__DIR__) . '/etc/adminhtml/system.xml');
        $this->assertMatchesRegularExpression(
            '#<field id="lsc_uri_primary"[^>]*>(?:(?!</field>).)*<backend_model>OpenReceive\\\\Payment\\\\Model\\\\Config\\\\Backend\\\\SwapCode</backend_model>#s',
            $settings,
        );
        $model = (string) file_get_contents(dirname(__DIR__) . '/Model/Config/Backend/SwapCode.php');
        $this->assertStringContainsString('Runtime::swapCode(', $model);
    }

    public function testTheCronWarningAppearsUntilTheJobRuns(): void
    {
        $now = 1_800_000_000;
        $this->assertNull(CronStatus::warning($now - 60, $now));
        $this->assertStringContainsString('has not run the OpenReceive job yet', (string) CronStatus::warning(0, $now));
        $this->assertStringContainsString('last ran', (string) CronStatus::warning($now - CronStatus::STALE_SECONDS, $now));
        $this->assertStringContainsString('bin/magento cron:install', CronStatus::describe(0, $now));
        // A new install has not failed: the line says when the first run is due.
        $this->assertStringContainsString('within three minutes', CronStatus::describe(0, $now));
        $this->assertStringNotContainsString('never', CronStatus::describe(0, $now));
        $this->assertStringContainsString('over 15 minutes ago', CronStatus::describe($now - 3600, $now));
    }

    public function testAnOrderInAustralianDollarsIsQuotedInAustralianDollars(): void
    {
        // What Host::amountFor sends for an order whose grand total is A$20.00
        // in its order currency, to an engine whose currencies list the store's AUD.
        $amount = ['currency' => 'AUD', 'value' => Amounts::total('20.0000')];
        $service = new Service(new FakeWallet(), new StaticPriceProvider(), [], ['USD', 'AUD']);
        $quote = $service->prepareCheckout(['amount' => $amount]);
        // The static price is BTC/AUD 80000.00: A$20.00 is 25,000 sats.
        $this->assertSame(25_000_000, $quote['amount_msats']);
        $this->assertSame(['currency' => 'AUD', 'value' => '20.00'], $quote['fiat_quote']['fiat']);
        // amountFor's price for that order: its own currency, which the feeds quote.
        $this->assertSame(['currency' => 'AUD', 'value' => '20.00'], Host::price('AUD', '20.0000', 'USD', '12.5000'));
    }

    public function testACurrencyThePriceFeedsNeverQuoteIsDroppedAndNotOffered(): void
    {
        // A store selling in KES beside USD and AUD: the feeds quote no KES.
        $this->assertSame(['USD', 'AUD'], Runtime::quotedCurrencies(['USD', 'KES', 'AUD']));
        // Checkout's currency validator (canUseForCurrency) hides the method in KES.
        $this->assertFalse(Runtime::quoted('KES'));
        $this->assertTrue(Runtime::quoted('AUD'));
        $this->assertTrue(Runtime::quoted('usd'));
        // Magento offers the method by the base currency; a customer who sees
        // KES pays the base total, in the base currency.
        $this->assertSame(['currency' => 'USD', 'value' => '7.50'], Host::price('KES', '1000.0000', 'USD', '7.5000'));
        // With neither quoted, the order's own currency stays (and fails to price).
        $this->assertSame(['currency' => 'KES', 'value' => '1000.00'], Host::price('kes', '1000.0000', 'XOF', '4000.0000'));
        $this->assertNull(Host::price('AUD', '0.0000', 'USD', '0.0000'));
    }
}
