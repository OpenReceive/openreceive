<?php

declare(strict_types=1);

namespace Paymenter\Extensions\Gateways\OpenReceive\Tests;

use App\Models\Invoice;
use Illuminate\Database\Capsule\Manager as Capsule;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\DB;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\SqlPaymentRepository;
use Paymenter\Extensions\Gateways\OpenReceive\Support\LaravelConnection;
use Paymenter\Extensions\Gateways\OpenReceive\Support\Runtime;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/PaymenterModels.php';

/**
 * What the invoice's payment dialog prints when its payer comes back: the
 * checkout takes up the attempt they left, and an earlier swap keeps a refund
 * screen above it. Only for the signed-in client the invoice belongs to.
 */
final class ReturnPageTest extends TestCase
{
    private const OWNER = 7;

    private SqlPaymentRepository $repository;

    private Invoice $invoice;

    /** Who is signed in; null for nobody. */
    private ?int $user = self::OWNER;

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
        $engine = new LaravelConnection($capsule->getConnection());
        PaymentsSchema::migrate($engine);
        $this->repository = new SqlPaymentRepository($engine);
        DB::swap($capsule->getDatabaseManager());
        $user = &$this->user;
        Auth::swap(new class($user) {
            public function __construct(private ?int &$user)
            {
            }

            public function id(): ?int
            {
                return $this->user;
            }
        });
        $this->invoice = Invoice::query()->create(['number' => '1001', 'user_id' => self::OWNER, 'status' => Invoice::STATUS_PENDING, 'currency_code' => 'USD', 'remaining' => '20']);
    }

    protected function tearDown(): void
    {
        DB::clearResolvedInstances();
        Auth::clearResolvedInstances();
    }

    /** An attempt of the invoice as the engine stores one, made $age seconds ago: a swap when $asset names what the payer sends. */
    private function attempt(string $seed, int $age, ?string $asset = null): string
    {
        $reference = (string) $this->invoice->id;
        $hash = hash('sha256', $seed);
        $made = time() - $age;
        $this->repository->commitAttempt($reference, $hash, [
            'reference' => $reference, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 40_000_000, 'created_at' => $made, 'expires_at' => $made + 3600, 'fiat_quote' => null,
        ], $asset === null ? null : ['version' => 1, 'provider_order' => [
            'provider' => 'fixedfloat', 'provider_order_id' => 'o-' . $asset, 'provider_token' => 't', 'pay_in_asset' => $asset,
            'deposit_address' => 'addr', 'deposit_amount' => '1.05', 'expires_at' => $made + 3600, 'state' => 'awaiting_deposit',
        ]]);
        return $hash;
    }

    private function page(): string
    {
        return Runtime::checkoutElements($this->invoice, '/extensions/openreceive', '/invoices/1?checkPayment=true');
    }

    private static function checkout(string $resume = ''): string
    {
        return '<openreceive-checkout reference="1" prefix="/extensions/openreceive" resumable="true"' . $resume . ' data-return-url="/invoices/1?checkPayment=true"></openreceive-checkout>';
    }

    private static function refundScreen(string $hash): string
    {
        return '<openreceive-checkout refund-only reference="1" prefix="/extensions/openreceive" resume-payment-hash="' . $hash . '"></openreceive-checkout>';
    }

    public function testAnInvoiceNobodyStartedPayingGetsThePlainCheckout(): void
    {
        self::assertSame(self::checkout(), $this->page());
    }

    public function testTheCheckoutTakesUpTheInvoiceThePayerLeftOpen(): void
    {
        $hash = $this->attempt('ln', 30);
        self::assertSame(self::checkout(' resume-payment-hash="' . $hash . '" resume-payment-rail="lightning"'), $this->page());
    }

    public function testAnEarlierSwapKeepsARefundScreenAboveTheCheckout(): void
    {
        $first = $this->attempt('usdt', 120, 'USDT_TRON');
        $second = $this->attempt('sol', 60, 'SOL_SOL');
        // The newest swap is the one the checkout resumes, with its own refund screen inside.
        self::assertSame(
            self::refundScreen($first) . "\n" . self::checkout(' resume-payment-hash="' . $second . '" resume-payment-rail="swap"'),
            $this->page(),
        );

        $invoice = $this->attempt('ln', 30);
        self::assertSame(
            self::refundScreen($second) . "\n" . self::refundScreen($first) . "\n" . self::checkout(' resume-payment-hash="' . $invoice . '" resume-payment-rail="lightning"'),
            $this->page(),
            'both swaps keep their refund screens, newest first',
        );
    }

    public function testNobodyButTheInvoicesClientGetsAnAttemptBack(): void
    {
        $this->attempt('usdt', 120, 'USDT_TRON');
        $this->attempt('sol', 60, 'SOL_SOL');
        foreach ([null, 8] as $visitor) {
            $this->user = $visitor;
            self::assertSame(self::checkout(), $this->page(), 'the routes would refuse this visitor, and the page names no attempt to them');
        }
    }

    public function testAnotherInvoicesAttemptsStayWithThatInvoice(): void
    {
        $this->attempt('usdt', 120, 'USDT_TRON');
        $this->invoice = Invoice::query()->create(['number' => '1002', 'user_id' => self::OWNER, 'status' => Invoice::STATUS_PENDING, 'currency_code' => 'USD', 'remaining' => '20']);
        self::assertSame(str_replace(['reference="1"', '/invoices/1?'], ['reference="2"', '/invoices/2?'], self::checkout()), Runtime::checkoutElements($this->invoice, '/extensions/openreceive', '/invoices/2?checkPayment=true'));
    }

    public function testAStoreWithoutTheEnginesTablesStillShowsTheCheckout(): void
    {
        foreach (PaymentsSchema::dropStatements() as $statement) {
            DB::connection()->statement($statement);
        }
        self::assertSame(self::checkout(), $this->page());
    }
}
