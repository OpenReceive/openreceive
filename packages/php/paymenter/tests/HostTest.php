<?php

declare(strict_types=1);

namespace Paymenter\Extensions\Gateways\OpenReceive\Tests;

use App\Helpers\ExtensionHelper;
use App\Models\Invoice;
use Illuminate\Database\Capsule\Manager as Capsule;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Log;
use OpenReceive\PaymentSettlement;
use OpenReceive\Storage\DatabaseConnection;
use Paymenter\Extensions\Gateways\OpenReceive\Support\Host;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/PaymenterModels.php';
require_once __DIR__ . '/Fixtures/PaymenterHelpers.php';

/**
 * What a settled payment records on its invoice. Paymenter keeps no currency
 * on a payment, and staff can change an invoice after the buyer opened its
 * Lightning invoice: the amount recorded is the amount charged, and never a
 * number from another currency.
 */
final class HostTest extends TestCase
{
    private const HASH = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    /** @var list<array{0: string, 1: string}> level and message of each line in Paymenter's log */
    private array $logged = [];

    protected function setUp(): void
    {
        $capsule = new Capsule();
        $capsule->addConnection(['driver' => 'sqlite', 'database' => ':memory:']);
        $capsule->setAsGlobal();
        $capsule->bootEloquent();
        $capsule->getConnection()->getSchemaBuilder()->create('invoices', static function (Blueprint $table): void {
            $table->id();
            $table->string('number')->nullable();
            $table->unsignedBigInteger('user_id');
            $table->string('status');
            $table->string('currency_code');
            $table->string('remaining');
        });
        ExtensionHelper::$payments = [];
        $logged = &$this->logged;
        Log::swap(new class($logged) {
            /** @param list<array{0: string, 1: string}> $logged */
            public function __construct(private array &$logged)
            {
            }

            /** @param array<string, mixed> $context */
            public function log(string $level, string $message, array $context = []): void
            {
                $this->logged[] = [$level, $message];
            }
        });
    }

    protected function tearDown(): void
    {
        Log::clearResolvedInstances();
    }

    /** A settlement as the engine hands it to onPaid: with the connection its payment row can be read on. */
    private static function settlement(Invoice $invoice, mixed $checkoutData): PaymentSettlement
    {
        $connection = new class($checkoutData) implements DatabaseConnection {
            public function __construct(private readonly mixed $checkoutData)
            {
            }

            public function dialect(): string
            {
                return 'sqlite';
            }

            public function query(string $sql, array $params = []): array
            {
                return [['checkout_data' => $this->checkoutData]];
            }

            public function execute(string $sql, array $params = []): int
            {
                return 0;
            }

            public function transaction(callable $fn): mixed
            {
                return $fn($this);
            }

            public function lastInsertId(): string
            {
                return '0';
            }
        };
        return new PaymentSettlement((string) $invoice->id, self::HASH, 1_800_000_000, null, $connection);
    }

    private static function invoice(string $currency, string $remaining): Invoice
    {
        return Invoice::query()->create(['number' => '1001', 'user_id' => 1, 'status' => Invoice::STATUS_PENDING, 'currency_code' => $currency, 'remaining' => $remaining]);
    }

    private static function quoted(string $value, string $currency): string
    {
        return (string) json_encode(['amount_msats' => 25_000_000, 'fiat_quote' => ['fiat' => ['currency' => $currency, 'value' => $value]]]);
    }

    public function testAnInvoiceThatDidNotChangeGetsItsPayment(): void
    {
        $invoice = self::invoice('AUD', '20');

        (new Host())->onPaid(self::settlement($invoice, self::quoted('20.00', 'AUD')));

        self::assertSame([['invoice' => $invoice->id, 'gateway' => 'OpenReceive', 'amount' => '20.00', 'transactionId' => self::HASH]], ExtensionHelper::$payments);
        self::assertSame([], $this->logged);
    }

    public function testATotalThatChangedGetsWhatWasCharged(): void
    {
        // Paymenter takes the payment off the invoice and leaves the rest due.
        $invoice = self::invoice('aud', '35');

        (new Host())->onPaid(self::settlement($invoice, self::quoted('20.00', 'AUD')));

        self::assertSame('20.00', ExtensionHelper::$payments[0]['amount']);
        self::assertSame([], $this->logged);
    }

    public function testAPaymentMadeInAnotherCurrencyIsNeverRecordedAsTheInvoicesAmount(): void
    {
        // Staff changed the invoice from Australian to US dollars after the buyer opened the Lightning invoice.
        $invoice = self::invoice('USD', '20');

        (new Host())->onPaid(self::settlement($invoice, self::quoted('20.00', 'AUD')));

        self::assertSame([], ExtensionHelper::$payments, 'A$20.00 is not US$20.00: nothing is recorded on the invoice');
        self::assertCount(1, $this->logged);
        [$level, $message] = $this->logged[0];
        self::assertSame('error', $level);
        self::assertStringContainsString("Invoice {$invoice->id}: a payment of 20.00 AUD arrived", $message);
        self::assertStringContainsString(self::HASH, $message);
        self::assertStringContainsString('the invoice is in USD now', $message);
        self::assertStringContainsString('The money is in your wallet', $message);
    }

    public function testAPaymentWhoseRowDoesNotSayWhatWasChargedIsNotRecordedAsPaidInFull(): void
    {
        $invoice = self::invoice('USD', '20');
        foreach ([null, 'not json', '{"amount_msats":25000000}', self::quoted('twenty', 'USD'), self::quoted('20.00', 'dollars')] as $data) {
            (new Host())->onPaid(self::settlement($invoice, $data));
        }

        self::assertSame([], ExtensionHelper::$payments);
        self::assertCount(5, $this->logged);
        self::assertStringContainsString('a payment of an unknown amount arrived', $this->logged[0][1]);
    }

    public function testAPaymentForAnInvoiceThatIsGoneIsRefused(): void
    {
        $this->expectExceptionMessage('Invoice 999 is missing');
        (new Host())->onPaid(new PaymentSettlement('999', self::HASH, 1_800_000_000, null));
    }

    public function testWhatWasChargedIsReadWithItsCurrency(): void
    {
        self::assertSame(['value' => '20.00', 'currency' => 'AUD'], Host::charged(self::quoted('20.00', 'aud')));
        self::assertSame(['value' => '7', 'currency' => 'USD'], Host::charged(['fiat_quote' => ['fiat' => ['value' => '7', 'currency' => 'USD']]]));
        self::assertNull(Host::charged(['fiat_quote' => ['fiat' => ['value' => 7.0, 'currency' => 'USD']]]), 'a float is not an amount');
        self::assertNull(Host::charged(['fiat_quote' => ['fiat' => ['value' => '-7', 'currency' => 'USD']]]));
        self::assertNull(Host::charged(['fiat_quote' => ['fiat' => ['value' => '7']]]), 'never an amount without its currency');
        self::assertNull(Host::charged(''));
    }
}
