<?php

declare(strict_types=1);

// FOSSBilling's own classes do not exist in a source checkout; the fixtures
// stand in for them, only when the real ones are not loaded.

namespace {
    require_once __DIR__ . '/Fixtures/Pimple.php';
    require_once __DIR__ . '/Fixtures/PayGateway.php';
    require_once __DIR__ . '/Fixtures/Models.php';
}

namespace Box\Mod\Openreceive\Tests {
    use Box\Mod\Openreceive\Support\Host;
    use Box\Mod\Openreceive\Support\Runtime;
    use OpenReceive\PaymentSettlement;
    use OpenReceive\Storage\DatabaseConnection;
    use PHPUnit\Framework\TestCase;

    /**
     * What a settled payment records in FOSSBilling: a transaction and the
     * amount on the client's balance, which then pays the invoice. The amount
     * is what the buyer was charged, and never a number from another currency.
     */
    final class HostTest extends TestCase
    {
        private const HASH = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

        /** What FOSSBilling was asked to do, in order. */
        private \ArrayObject $did;

        private \Model_Invoice $invoice;

        protected function setUp(): void
        {
            $this->did = $did = new \ArrayObject();
            $this->invoice = $invoice = new \Model_Invoice();
            $invoice->id = 42;
            $invoice->client_id = 7;
            $invoice->status = \Model_Invoice::STATUS_UNPAID;
            $invoice->currency = 'AUD';
            $di = new \Pimple\Container();
            $di['db'] = new class ($invoice, $did) {
                public function __construct(private readonly \Model_Invoice $invoice, private readonly \ArrayObject $did)
                {
                }

                /** @param array<string, mixed> $params */
                public function findOne(string $type, string $where, array $params): ?object
                {
                    if ($type === 'Invoice') {
                        return $params[':id'] === $this->invoice->id ? $this->invoice : null;
                    }
                    if ($type === 'Transaction') {
                        foreach ($this->did as [$what, $bean]) {
                            if ($what === 'store' && ($bean->txn_id ?? null) === $params[':txn'] && $bean->invoice_id === $params[':invoice']) {
                                return $bean;
                            }
                        }
                    }
                    return null;
                }

                public function dispense(string $type): object
                {
                    return new \stdClass();
                }

                public function store(object $bean): int
                {
                    $this->did[] = ['store', $bean];
                    return 501;
                }

                public function getExistingModelById(string $type, int $id): object
                {
                    return (object) ['type' => $type, 'id' => $id];
                }
            };
            $di['mod_service'] = static fn (string $name): object => new class ($name, $did) {
                public function __construct(private readonly string $name, private readonly \ArrayObject $did)
                {
                }

                public function getTotalWithTax(\Model_Invoice $invoice): float
                {
                    return 35.0;
                }

                /** @param array<string, mixed> $data */
                public function addFunds(object $client, mixed $amount, string $description, array $data): void
                {
                    $this->did[] = ['addFunds', (object) ['client' => $client->id, 'amount' => $amount]];
                }

                public function payInvoiceWithCredits(\Model_Invoice $invoice): void
                {
                    $this->did[] = ['payInvoiceWithCredits', $invoice];
                }
            };
            $di['logger'] = new class ($did) {
                public function __construct(private readonly \ArrayObject $did)
                {
                }

                public function setChannel(string $channel): void
                {
                }

                public function error(string $line): void
                {
                    $this->did[] = ['log', (object) ['line' => $line]];
                }
            };
            Runtime::setDi($di);
        }

        /** A settlement as the engine hands it to onPaid: with the connection its payment row can be read on. */
        private static function settlement(mixed $checkoutData): PaymentSettlement
        {
            $connection = new class ($checkoutData) implements DatabaseConnection {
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
            return new PaymentSettlement('42', self::HASH, 1_800_000_000, null, $connection);
        }

        private static function quoted(string $value, string $currency): string
        {
            return (string) json_encode(['amount_msats' => 25_000_000, 'fiat_quote' => ['fiat' => ['currency' => $currency, 'value' => $value]]]);
        }

        /** @return list<string> */
        private function did(): array
        {
            return array_map(static fn (array $step): string => $step[0], $this->did->getArrayCopy());
        }

        public function testAnInvoiceGetsWhatTheBuyerWasCharged(): void
        {
            // The invoice comes to 35.00 by now; the buyer was charged 20.00, and that is what is booked.
            $host = new Host();
            $host->onPaid(self::settlement(self::quoted('20.00', 'aud')));

            self::assertSame(['store', 'addFunds'], $this->did());
            $transaction = $this->did[0][1];
            self::assertSame([42, self::HASH, '20.00', 'AUD'], [$transaction->invoice_id, $transaction->txn_id, $transaction->amount, $transaction->currency]);
            self::assertSame(['client' => 7, 'amount' => '20.00'], (array) $this->did[1][1]);

            // Then FOSSBilling pays the invoice from the balance, when the balance covers it.
            $host->afterPaid(new PaymentSettlement('42', self::HASH, 1_800_000_000, null));
            self::assertSame(['store', 'addFunds', 'payInvoiceWithCredits'], $this->did());
        }

        public function testAPaymentMadeInAnotherCurrencyIsNeverBookedAsTheInvoicesTotal(): void
        {
            $this->invoice->currency = 'USD';
            $host = new Host();

            $host->onPaid(self::settlement(self::quoted('20.00', 'AUD')));

            self::assertSame(['log'], $this->did(), 'no transaction and nothing on the client\'s balance');
            $line = $this->did[0][1]->line;
            self::assertStringContainsString('Invoice #42: a payment of 20.00 AUD arrived', $line);
            self::assertStringContainsString(self::HASH, $line);
            self::assertStringContainsString('the invoice is in USD', $line);
            self::assertStringContainsString('The money is in your wallet', $line);

            // And the invoice is not paid from whatever the client's balance already held.
            $host->afterPaid(new PaymentSettlement('42', self::HASH, 1_800_000_000, null));
            self::assertSame(['log'], $this->did());
        }

        public function testAPaymentWhoseRowDoesNotSayWhatWasChargedIsNotBookedAsTheTotal(): void
        {
            foreach ([null, 'not json', '{"amount_msats":25000000}', self::quoted('twenty', 'AUD')] as $data) {
                (new Host())->onPaid(self::settlement($data));
            }

            self::assertSame(['log', 'log', 'log', 'log'], $this->did());
            self::assertStringContainsString('a payment of an unknown amount arrived', $this->did[0][1]->line);
        }

        public function testASwapCodeThatDoesNotReadAsOneIsRefusedBeforeAnythingIsSaved(): void
        {
            // Saved as typed, it would take every checkout down with it. Nothing of FOSSBilling's is touched first.
            foreach (['https://swap.example/?key=k&secret=s', 'lightning+swapconnect://swap.example?key=k', 'not a code'] as $typed) {
                try {
                    Runtime::saveCodes(['lsc_uri_primary' => $typed]);
                    self::fail("saved {$typed}");
                } catch (\InvalidArgumentException $error) {
                    self::assertStringStartsWith('LSC URI', $error->getMessage());
                    self::assertStringNotContainsString($typed, $error->getMessage());
                }
            }
            self::assertSame([], $this->did());
        }
    }
}
