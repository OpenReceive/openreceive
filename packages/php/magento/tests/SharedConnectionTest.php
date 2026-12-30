<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Tests;

use OpenReceive\Magento\Vendor\OpenReceive\PaymentSettlement;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\PdoConnection;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Payment\Model\Completion;
use OpenReceive\Payment\Model\MagentoConnection;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/**
 * The module's design claims, without Magento. The settlement transaction
 * runs through a Magento resource model on Magento's own connection, so the
 * invoice Magento saves inside onPaid, in a transaction of its own that
 * nests by level, commits with the payment row or rolls back with it. The
 * plain PdoConnection could not do that: Magento's BEGIN would meet the
 * transaction already open on the handle. And the cron job's queries find
 * the right orders.
 *
 * Runs on SQLite always, and on MySQL when OPENRECEIVE_TEST_MYSQL_DSN is set,
 * as in CI's php-engine job.
 */
class SharedConnectionTest extends TestCase
{
    /**
     * @return iterable<string, array{0: string}>
     */
    public static function drivers(): iterable
    {
        yield 'sqlite' => ['sqlite'];
        if (getenv('OPENRECEIVE_TEST_MYSQL_DSN') !== false) {
            yield 'mysql' => ['mysql'];
        }
    }

    private static function connect(string $driver): \PDO
    {
        if ($driver === 'sqlite') {
            return new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        }
        return new \PDO((string) getenv('OPENRECEIVE_TEST_MYSQL_DSN'), (string) getenv('OPENRECEIVE_TEST_MYSQL_USER'), (string) getenv('OPENRECEIVE_TEST_MYSQL_PASSWORD'), [
            \PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION,
        ]);
    }

    /**
     * Magento's adapter as a resource model sees it: one real transaction at
     * level 0 to 1, deeper levels only counted, an inner rollback poisoning
     * the outer commit (Magento\Framework\DB\Adapter\Pdo\Mysql).
     */
    private static function magentoResource(\PDO $pdo): object
    {
        return new class ($pdo) {
            public int $level = 0;

            public bool $rolledBack = false;

            public function __construct(private readonly \PDO $pdo)
            {
            }

            public function beginTransaction(): void
            {
                if ($this->rolledBack) {
                    throw new \RuntimeException('Rolled back transaction has not been completed correctly.');
                }
                if ($this->level === 0) {
                    $this->pdo->beginTransaction();
                }
                $this->level++;
            }

            public function commit(): void
            {
                if ($this->level === 1 && !$this->rolledBack) {
                    $this->pdo->commit();
                } elseif ($this->level === 0 || $this->rolledBack) {
                    throw new \RuntimeException('Asymmetric transaction commit.');
                }
                $this->level--;
            }

            public function rollBack(): void
            {
                if ($this->level === 1) {
                    $this->pdo->rollBack();
                    $this->rolledBack = false;
                } elseif ($this->level === 0) {
                    throw new \RuntimeException('Asymmetric transaction rollback.');
                } else {
                    $this->rolledBack = true;
                }
                $this->level--;
            }
        };
    }

    /** The engine's tables and stand-ins for Magento's, empty. */
    private static function fresh(\PDO $pdo, object $resource): SqlPaymentRepository
    {
        $engine = new MagentoConnection($pdo, $resource);
        foreach (PaymentsSchema::dropStatements() as $statement) {
            $engine->execute($statement);
        }
        PaymentsSchema::migrate($engine);
        foreach (['sales_invoice', 'sales_order_payment', 'sales_order'] as $name) {
            $pdo->exec('DROP TABLE IF EXISTS ' . $name);
        }
        $pdo->exec('CREATE TABLE sales_order (entity_id INTEGER NOT NULL PRIMARY KEY, increment_id VARCHAR(32) NOT NULL, state VARCHAR(32), status VARCHAR(32), email_sent SMALLINT)');
        $pdo->exec('CREATE TABLE sales_order_payment (entity_id INTEGER NOT NULL PRIMARY KEY, parent_id INTEGER NOT NULL, method VARCHAR(128))');
        $pdo->exec('CREATE TABLE sales_invoice (order_id INTEGER NOT NULL, transaction_id VARCHAR(255) NOT NULL)');
        return new SqlPaymentRepository($engine, null);
    }

    private static function commit(SqlPaymentRepository $repository, string $reference, string $hash, int $expiresAt = 1_600): void
    {
        $repository->commitAttempt($reference, $hash, [
            'reference' => $reference,
            'payment_hash' => $hash,
            'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 1_000_000,
            'created_at' => 1_000,
            'expires_at' => $expiresAt,
            'fiat_quote' => null,
        ]);
    }

    /** What Host::onPaid makes Magento do: Transaction::save, which opens and commits a level of its own. */
    private static function invoice(object $resource, \PDO $pdo, PaymentSettlement $settlement): void
    {
        $resource->beginTransaction();
        $statement = $pdo->prepare('INSERT INTO sales_invoice (order_id, transaction_id) VALUES (?, ?)');
        $statement->execute([(int) $settlement->reference, $settlement->paymentHash]);
        $resource->commit();
    }

    private static function rows(\PDO $pdo, string $table): int
    {
        return (int) $pdo->query('SELECT COUNT(*) FROM ' . $table)->fetchColumn();
    }

    private static function order(\PDO $pdo, int $id, string $state, string $method = 'openreceive', ?int $emailSent = null): void
    {
        $pdo->prepare('INSERT INTO sales_order (entity_id, increment_id, state, status, email_sent) VALUES (?, ?, ?, ?, ?)')
            ->execute([$id, sprintf('%09d', $id), $state, $state, $emailSent]);
        $pdo->prepare('INSERT INTO sales_order_payment (entity_id, parent_id, method) VALUES (?, ?, ?)')->execute([$id, $id, $method]);
    }

    #[DataProvider('drivers')]
    public function testThePaymentAndMagentosInvoiceCommitTogether(string $driver): void
    {
        $pdo = self::connect($driver);
        $resource = self::magentoResource($pdo);
        $repository = self::fresh($pdo, $resource);
        $hash = hash('sha256', 'together');
        self::commit($repository, '7', $hash);

        $settled = $repository->markPaidOnce($hash, 1_100, null, static fn (PaymentSettlement $settlement) => self::invoice($resource, $pdo, $settlement));

        $this->assertTrue($settled);
        $this->assertSame(0, $resource->level);
        $this->assertFalse($pdo->inTransaction());
        $this->assertSame('settled', $repository->findByPaymentHash($hash)?->status);
        $this->assertSame(1, self::rows($pdo, 'sales_invoice'));
        // Settlement is write-once: a second pass never invoices again.
        $this->assertFalse($repository->markPaidOnce($hash, 1_200, null, fn () => $this->fail('invoiced twice')));
        $this->assertSame(1, self::rows($pdo, 'sales_invoice'));
    }

    #[DataProvider('drivers')]
    public function testAFailedInvoiceRollsBothBackAndTheNextPassSettles(string $driver): void
    {
        $pdo = self::connect($driver);
        $resource = self::magentoResource($pdo);
        $repository = self::fresh($pdo, $resource);
        $hash = hash('sha256', 'rollback');
        self::commit($repository, '8', $hash);

        try {
            $repository->markPaidOnce($hash, 1_100, null, static function (PaymentSettlement $settlement) use ($resource, $pdo): void {
                self::invoice($resource, $pdo, $settlement);
                throw new \RuntimeException('Magento failed after saving the invoice');
            });
            $this->fail('the failure did not reach the caller');
        } catch (\RuntimeException $error) {
            $this->assertSame('Magento failed after saving the invoice', $error->getMessage());
        }
        $this->assertSame('pending', $repository->findByPaymentHash($hash)?->status);
        $this->assertSame(0, self::rows($pdo, 'sales_invoice'));
        $this->assertSame(0, $resource->level);
        $this->assertFalse($pdo->inTransaction());

        $this->assertTrue($repository->markPaidOnce($hash, 1_200, null, static fn (PaymentSettlement $settlement) => self::invoice($resource, $pdo, $settlement)));
        $this->assertSame(1, self::rows($pdo, 'sales_invoice'));
    }

    #[DataProvider('drivers')]
    public function testThePlainPdoConnectionCannotHostMagentosOwnTransaction(string $driver): void
    {
        $pdo = self::connect($driver);
        $resource = self::magentoResource($pdo);
        self::fresh($pdo, $resource);
        $repository = new SqlPaymentRepository(new PdoConnection($pdo), null);
        $hash = hash('sha256', 'plain');
        self::commit($repository, '9', $hash);

        $this->expectException(\PDOException::class);
        $repository->markPaidOnce($hash, 1_100, null, static fn (PaymentSettlement $settlement) => self::invoice($resource, $pdo, $settlement));
    }

    #[DataProvider('drivers')]
    public function testTheCronQueriesFindTheirOrders(string $driver): void
    {
        $pdo = self::connect($driver);
        $resource = self::magentoResource($pdo);
        $repository = self::fresh($pdo, $resource);
        $db = new MagentoConnection($pdo, $resource);
        $now = time();
        $settle = static function (string $reference, string $seed) use ($repository, $now): void {
            $hash = hash('sha256', $seed);
            self::commit($repository, $reference, $hash);
            $repository->markPaidOnce($hash, $now - 60, null, static function (): void {
            });
        };

        self::order($pdo, 10, 'processing');
        $settle('10', 'paid, email not sent');
        self::order($pdo, 11, 'processing', 'openreceive', 1);
        $settle('11', 'paid, email sent');
        self::order($pdo, 12, 'canceled');
        $settle('12', 'paid after cancel');
        self::order($pdo, 13, 'pending_payment');
        self::commit($repository, '13', hash('sha256', 'still payable'));
        self::order($pdo, 14, 'pending_payment');
        self::commit($repository, '14', hash('sha256', 'proven unpaid'));
        $repository->connection()->execute('UPDATE openreceive_payments SET status = ? WHERE reference = ?', ['expired', '14']);
        self::order($pdo, 15, 'pending_payment', 'checkmo');
        self::commit($repository, '15', hash('sha256', 'another method'));
        // Nothing to ship (virtual or downloadable): Magento moved it from Processing on to Complete in the paying save.
        self::order($pdo, 16, 'complete');
        $settle('16', 'paid, complete, email not sent');
        self::order($pdo, 17, 'complete', 'openreceive', 1);
        $settle('17', 'paid, complete, email sent');
        self::order($pdo, 18, 'holded');
        $settle('18', 'paid for another price, on hold');

        $this->assertSame([10, 16], Completion::unsentEmails($db, 'sales_order', 'openreceive_payments', $now));
        $this->assertSame([], Completion::unsentEmails($db, 'sales_order', 'openreceive_payments', $now + 8 * 86400), 'emails are retried for a week');
        $closed = Completion::paidWhileClosed($db, 'sales_order', 'openreceive_payments');
        $this->assertSame([18, 12], array_column($closed, 'entity_id'));
        $this->assertSame(['holded', 'canceled'], array_column($closed, 'state'));
        $this->assertSame([13], Completion::stillPayable($db, 'sales_order', 'sales_order_payment', 'openreceive_payments'));
    }
}
