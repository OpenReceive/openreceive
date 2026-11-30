<?php

declare(strict_types=1);

namespace Paymenter\Extensions\Gateways\OpenReceive\Tests;

use App\Models\Currency;
use App\Models\Invoice;
use Illuminate\Database\Capsule\Manager as Capsule;
use Illuminate\Database\Schema\Blueprint;
use OpenReceive\Rates\StaticPriceProvider;
use OpenReceive\Server\Service;
use OpenReceive\Testing\FakeWallet;
use Paymenter\Extensions\Gateways\OpenReceive\Support\Host;
use Paymenter\Extensions\Gateways\OpenReceive\Support\Runtime;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/PaymenterModels.php';

/** An invoice in a currency that is not US dollars is priced in its own currency. */
final class CurrencyTest extends TestCase
{
    protected function setUp(): void
    {
        $capsule = new Capsule();
        $capsule->addConnection(['driver' => 'sqlite', 'database' => ':memory:']);
        $capsule->setAsGlobal();
        $capsule->bootEloquent();
        $schema = $capsule->getConnection()->getSchemaBuilder();
        $schema->create('currencies', static function (Blueprint $table): void {
            $table->id();
            $table->string('code');
        });
        $schema->create('invoices', static function (Blueprint $table): void {
            $table->id();
            $table->string('number')->nullable();
            $table->unsignedBigInteger('user_id');
            $table->string('status');
            $table->string('currency_code');
            $table->string('remaining');
        });
    }

    public function testAnInvoiceInAustralianDollarsIsQuotedInAustralianDollars(): void
    {
        Currency::query()->create(['code' => 'USD']);
        Currency::query()->create(['code' => 'aud']);
        $invoice = Invoice::query()->create(['number' => '1001', 'user_id' => 1, 'status' => Invoice::STATUS_PENDING, 'currency_code' => 'AUD', 'remaining' => '20']);

        $currencies = Runtime::currencies();
        self::assertSame(['USD', 'AUD'], $currencies);
        $amount = (new Host())->amountFor((string) $invoice->id);
        self::assertSame(['currency' => 'AUD', 'value' => '20.00', 'description' => 'Invoice #1001'], $amount);

        $quote = (new Service(new FakeWallet(), new StaticPriceProvider(), [], $currencies))->prepareCheckout(['amount' => $amount]);
        // The static price is BTC/AUD 80000.00: A$20.00 is 25,000 sats.
        self::assertSame(25_000_000, $quote['amount_msats']);
        self::assertSame(['currency' => 'AUD', 'value' => '20.00'], $quote['fiat_quote']['fiat']);
    }

    public function testACurrencyThePriceFeedsNeverQuoteIsDroppedAndNotOffered(): void
    {
        Currency::query()->create(['code' => 'KES']);
        Currency::query()->create(['code' => 'USD']);
        Currency::query()->create(['code' => 'AUD']);

        self::assertSame(['USD', 'AUD'], Runtime::currencies());
        self::assertSame(['KES'], Runtime::unquotedCurrencies());
        // canUseGateway hides the method in KES and keeps it in AUD and USD.
        self::assertFalse(Runtime::quoted(Runtime::currencyCode('KES')));
        self::assertTrue(Runtime::quoted(Runtime::currencyCode('AUD')));
        self::assertTrue(Runtime::quoted(Runtime::currencyCode((object) ['code' => 'USD'])));
    }

    public function testOnlyUnquotedCurrenciesKeepTheUsdFallback(): void
    {
        Currency::query()->create(['code' => 'KES']);
        self::assertSame(['USD'], Runtime::currencies());
    }
}
