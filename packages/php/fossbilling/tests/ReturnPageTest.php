<?php

declare(strict_types=1);

// FOSSBilling's own classes do not exist in a source checkout; the fixtures
// stand in for them, only when the real ones are not loaded.

namespace {
    require_once __DIR__ . '/Fixtures/Pimple.php';
    require_once __DIR__ . '/Fixtures/Models.php';
}

namespace Box\Mod\Openreceive\Tests {
    use Box\Mod\Openreceive\Support\DbalConnection;
    use Box\Mod\Openreceive\Support\Runtime;
    use Doctrine\DBAL\DriverManager;
    use OpenReceive\Storage\PaymentsSchema;
    use OpenReceive\Storage\SqlPaymentRepository;
    use PHPUnit\Framework\TestCase;

    /**
     * What the invoice's payment page prints when its payer comes back: the
     * checkout takes up the attempt they left, and an earlier swap keeps a
     * refund screen above it. For the client and for a visitor FOSSBilling let
     * pay from the invoice's link; an admin who opens a client's invoice sees
     * the checkout as it was, without the client's attempts.
     */
    final class ReturnPageTest extends TestCase
    {
        private const CLIENT = 7;

        private SqlPaymentRepository $repository;

        private \Model_Invoice $invoice;

        /** The browser's FOSSBilling session. */
        private \ArrayObject $session;

        protected function setUp(): void
        {
            $dbal = DriverManager::getConnection(['driver' => 'pdo_sqlite', 'memory' => true]);
            $engine = new DbalConnection($dbal);
            PaymentsSchema::migrate($engine);
            $this->repository = new SqlPaymentRepository($engine);
            $this->invoice = self::invoice(42);
            $this->session = $session = new \ArrayObject();

            $di = new \Pimple\Container();
            $di['dbal'] = $dbal;
            $di['session'] = new class ($session) {
                public function __construct(private readonly \ArrayObject $values)
                {
                }

                public function get(string $key): mixed
                {
                    return $this->values[$key] ?? null;
                }

                public function set(string $key, mixed $value): void
                {
                    $this->values[$key] = $value;
                }
            };
            $di['auth'] = new class ($session) {
                public function __construct(private readonly \ArrayObject $session)
                {
                }

                public function isAdminLoggedIn(): bool
                {
                    return isset($this->session['admin']);
                }

                public function isClientLoggedIn(): bool
                {
                    return isset($this->session['client_id']);
                }
            };
            Runtime::setDi($di);
        }

        private static function invoice(int $id): \Model_Invoice
        {
            $invoice = new \Model_Invoice();
            $invoice->id = $id;
            $invoice->hash = 'link' . $id;
            $invoice->client_id = self::CLIENT;
            $invoice->status = \Model_Invoice::STATUS_UNPAID;
            $invoice->currency = 'USD';
            return $invoice;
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

        /** @return list<string> every checkout element the page prints, top to bottom */
        private function elements(?\Model_Invoice $invoice = null): array
        {
            preg_match_all('/<openreceive-checkout\b[^>]*><\/openreceive-checkout>/', Runtime::checkoutHtml($invoice ?? $this->invoice), $found);
            return $found[0];
        }

        private static function checkout(string $resume = '', int $id = 42): string
        {
            return '<openreceive-checkout reference="' . $id . '" prefix="/openreceive/api" resumable="true"' . $resume . ' data-return-url="/invoice/link' . $id . '"></openreceive-checkout>';
        }

        private static function refundScreen(string $hash): string
        {
            return '<openreceive-checkout refund-only reference="42" prefix="/openreceive/api" resume-payment-hash="' . $hash . '"></openreceive-checkout>';
        }

        public function testAnInvoiceNobodyStartedPayingGetsThePlainCheckout(): void
        {
            self::assertSame([self::checkout()], $this->elements());
        }

        public function testTheCheckoutTakesUpTheInvoiceThePayerLeftOpen(): void
        {
            $hash = $this->attempt('ln', 30);
            // A visitor FOSSBilling let pay from the invoice's link: the page grants their session the invoice.
            self::assertSame([self::checkout(' resume-payment-hash="' . $hash . '" resume-payment-rail="lightning"')], $this->elements());
            self::assertSame([42 => true], $this->session[Runtime::SESSION_GRANTS]);
        }

        public function testAnEarlierSwapKeepsARefundScreenAboveTheCheckout(): void
        {
            $this->session['client_id'] = self::CLIENT;
            $first = $this->attempt('usdt', 120, 'USDT_TRON');
            $second = $this->attempt('sol', 60, 'SOL_SOL');
            // The newest swap is the one the checkout resumes, with its own refund screen inside.
            self::assertSame([self::refundScreen($first), self::checkout(' resume-payment-hash="' . $second . '" resume-payment-rail="swap"')], $this->elements());

            $invoice = $this->attempt('ln', 30);
            self::assertSame(
                [self::refundScreen($second), self::refundScreen($first), self::checkout(' resume-payment-hash="' . $invoice . '" resume-payment-rail="lightning"')],
                $this->elements(),
                'both swaps keep their refund screens, newest first',
            );
        }

        public function testAnAdminOpeningAClientsInvoiceSeesNoneOfTheClientsAttempts(): void
        {
            $this->attempt('usdt', 120, 'USDT_TRON');
            $this->attempt('sol', 60, 'SOL_SOL');
            $this->session['admin'] = ['id' => 1];
            self::assertSame([self::checkout()], $this->elements(), 'no refund screen of a client\'s swap, and no swap resumed, for an admin');

            // Signed in as another client as well: still not the invoice's own.
            $this->session['client_id'] = self::CLIENT + 1;
            self::assertSame([self::checkout()], $this->elements());

            // The shop's owner paying an invoice of their own client account.
            $this->session['client_id'] = self::CLIENT;
            self::assertCount(2, $this->elements());
        }

        public function testAnotherInvoicesAttemptsStayWithThatInvoice(): void
        {
            $this->attempt('usdt', 120, 'USDT_TRON');
            $this->attempt('ln', 30);
            self::assertSame([self::checkout('', 43)], $this->elements(self::invoice(43)));
        }

        public function testAStoreWithoutTheEnginesTablesStillShowsTheCheckout(): void
        {
            foreach (PaymentsSchema::dropStatements() as $statement) {
                Runtime::di()['dbal']->executeStatement($statement);
            }
            self::assertSame([self::checkout()], $this->elements());
        }

        public function testTheSettledListenerLeavesARefundScreenAlone(): void
        {
            self::assertStringContainsString("if (event.target?.hasAttribute?.('refund-only')) return;", Runtime::checkoutHtml($this->invoice));
        }
    }
}
