<?php

declare(strict_types=1);

namespace OpenReceive\Laravel\Tests;

use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use OpenReceive\Laravel\Storage\IlluminateConnection;
use OpenReceive\Laravel\Tests\Fixtures\TransactingHost;
use OpenReceive\Server\Engine;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\SqlPaymentRepository;

/**
 * The engine's settlement transaction is Laravel's own, so a host fulfills in
 * `onPaid` the way a Laravel application writes: DB::transaction() around its
 * writes (a savepoint of the settlement), DB::afterCommit() for what must
 * wait. On the raw PDO, Laravel's own BEGIN failed there and no order with
 * such a host was ever marked paid.
 */
final class OnPaidTransactionTest extends TestCase
{
    protected string $hostClass = TransactingHost::class;

    /** @var list<string> */
    private array $files = [];

    protected function setUp(): void
    {
        parent::setUp();
        TransactingHost::reset();
        $this->migrateOpenReceiveTables();
        Schema::create('shop_orders', static function (Blueprint $table): void {
            $table->id();
            $table->string('reference')->unique();
            $table->string('state');
        });
    }

    protected function tearDown(): void
    {
        foreach ($this->files as $file) {
            @unlink($file);
        }
        parent::tearDown();
    }

    /** An unpaid invoice for the order, then its payment in the wallet. */
    private function payInvoiceFor(string $reference): string
    {
        $hash = $this->postJson('/openreceive/checkouts', ['reference' => $reference])->assertStatus(201)->json('checkout.payment_hash');
        $this->wallet->settleInvoice(['payment_hash' => $hash]);
        return $hash;
    }

    private function check(string $reference, string $hash): string
    {
        return (string) $this->postJson('/openreceive/payments/check', ['reference' => $reference, 'payment_hash' => $hash])->assertStatus(200)->json('status');
    }

    public function testAHostsOwnTransactionInsideOnPaidCommitsWithThePayment(): void
    {
        $hash = $this->payInvoiceFor('order-1');

        self::assertSame('settled', $this->check('order-1', $hash));

        self::assertSame(['wrote at level 2', 'after commit at level 0, payment settled'], TransactingHost::$log, 'a savepoint of the settlement, then the deferred work once it committed');
        self::assertSame('paid', DB::table('shop_orders')->where('reference', 'order-1')->value('state'));
        self::assertSame(0, DB::transactionLevel());
    }

    public function testAFailedOnPaidRollsTheHostsWritesBackWithThePaymentAndTheNextDeliverySettles(): void
    {
        $hash = $this->payInvoiceFor('order-1');
        TransactingHost::$failAfterWriting = true;

        self::assertNotSame('settled', $this->check('order-1', $hash));

        self::assertSame(['wrote at level 2'], TransactingHost::$log, 'no deferred work after a rollback');
        self::assertSame(0, DB::table('shop_orders')->count(), 'the order write went with the settlement');
        self::assertSame('pending', DB::table('openreceive_payments')->where('payment_hash', $hash)->value('status'));
        self::assertSame(0, DB::transactionLevel());

        TransactingHost::$failAfterWriting = false;
        // The next delivery of the same payment (a later poll, pass or notification).
        self::assertTrue($this->app->make(Engine::class)->settle(['payment_hash' => $hash, 'paid_at' => 1_717_171_717]));
        self::assertSame('settled', DB::table('openreceive_payments')->where('payment_hash', $hash)->value('status'));
        self::assertSame('paid', DB::table('shop_orders')->where('reference', 'order-1')->value('state'));
    }

    /**
     * A payment row must be committed before the payer sees its invoice. Inside
     * a transaction the application opened it would not be, so the engine
     * refuses, as it did when PDO refused the nested BEGIN.
     */
    public function testTheEngineRefusesToRunInsideATransactionTheApplicationOpened(): void
    {
        $repository = $this->app->make(Engine::class)->repository();
        self::assertInstanceOf(SqlPaymentRepository::class, $repository);
        try {
            DB::transaction(static fn (): mixed => $repository->connection()->transaction(static fn (): bool => true));
            self::fail('the engine joined the application\'s transaction');
        } catch (\LogicException $error) {
            self::assertStringContainsString('inside a database transaction the application had already opened', $error->getMessage());
        }
        self::assertSame(0, DB::transactionLevel());
    }

    /** A SQLite database in a file, which a second connection can open. */
    private function sqliteFile(): IlluminateConnection
    {
        $file = tempnam(sys_get_temp_dir(), 'openreceive-laravel-');
        self::assertIsString($file);
        $this->files[] = $file;
        $this->app->make('config')->set('database.connections.shopfile', ['driver' => 'sqlite', 'database' => $file, 'prefix' => '']);
        $connection = new IlluminateConnection(static fn () => DB::connection('shopfile'));
        PaymentsSchema::migrate($connection);
        return $connection;
    }

    private function secondConnection(): \PDO
    {
        $other = new \PDO('sqlite:' . $this->files[0]);
        $other->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $other->setAttribute(\PDO::ATTR_TIMEOUT, 0);
        return $other;
    }

    /**
     * Laravel begins a SQLite transaction without the write lock. The engine
     * reads and then writes, so it holds the lock from the start: a second
     * writer waits its turn instead of failing halfway.
     */
    public function testOnSqliteTheEnginesTransactionHoldsTheWriteLockFromItsFirstStatement(): void
    {
        $connection = $this->sqliteFile();
        $other = $this->secondConnection();

        $connection->transaction(function (IlluminateConnection $tx) use ($other): void {
            self::assertSame(1, DB::connection('shopfile')->transactionLevel(), 'it is Laravel\'s transaction');
            try {
                $other->exec('BEGIN IMMEDIATE');
                self::fail('a second writer got the write lock while the engine\'s transaction was open');
            } catch (\PDOException $error) {
                self::assertStringContainsString('locked', $error->getMessage());
            }
            $tx->execute("INSERT INTO openreceive_meta (key, value, rev) VALUES ('test:written', '1', 0)");
        });

        self::assertSame(0, DB::connection('shopfile')->transactionLevel());
        self::assertSame('1', $other->query("SELECT value FROM openreceive_meta WHERE key = 'test:written'")->fetchColumn(), 'committed, and the lock is released');
        $other->exec('BEGIN IMMEDIATE');
        $other->exec('ROLLBACK');
    }

    public function testASqliteWriteLockThatCannotBeTakenFailsTheTransactionAndLeavesTheConnectionUsable(): void
    {
        $connection = $this->sqliteFile();
        // Do not wait out the busy timeout the engine sets.
        $connection->pdo()->setAttribute(\PDO::ATTR_TIMEOUT, 0);
        $other = $this->secondConnection();
        $other->exec('BEGIN IMMEDIATE');

        try {
            $connection->transaction(static fn (): mixed => self::fail('ran without the write lock'));
        } catch (\PDOException $error) {
            self::assertStringContainsString('locked', $error->getMessage());
        }
        self::assertSame(0, DB::connection('shopfile')->transactionLevel());

        $other->exec('ROLLBACK');
        $connection->transaction(static fn (IlluminateConnection $tx): int => $tx->execute("INSERT INTO openreceive_meta (key, value, rev) VALUES ('test:after', '1', 0)"));
        self::assertSame('1', $other->query("SELECT value FROM openreceive_meta WHERE key = 'test:after'")->fetchColumn());
    }
}
