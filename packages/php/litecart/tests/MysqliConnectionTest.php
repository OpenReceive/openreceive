<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart\Tests;

use OpenReceive\PaymentSettlement;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceiveLiteCart\Completion;
use OpenReceiveLiteCart\MysqliConnection;
use OpenReceiveLiteCart\Runtime;
use PHPUnit\Framework\TestCase;

/**
 * The engine over mysqli, which is all LiteCart's servers have. A failure
 * always throws, though LiteCart turns mysqli's own exceptions off; the
 * settlement commits whole or not at all; and a settled payment whose order,
 * in LiteCart's MyISAM table, missed the news is found again by the repair
 * query.
 *
 * Runs on the MySQL server OPENRECEIVE_TEST_MYSQL_DSN names, as in CI's
 * php-engine job.
 */
final class MysqliConnectionTest extends TestCase
{
    private const PREFIX = 'lc_';
    private const TABLE = self::PREFIX . PaymentsSchema::DEFAULT_TABLE;
    private const META = self::PREFIX . PaymentsSchema::DEFAULT_META_TABLE;

    private MysqliConnection $db;

    protected function setUp(): void
    {
        $dsn = (string) getenv('OPENRECEIVE_TEST_MYSQL_DSN');
        if (!extension_loaded('mysqli') || preg_match('/host=([^;]+);port=(\d+);dbname=([^;]+)/', $dsn, $match) !== 1) {
            $this->markTestSkipped('Needs the mysqli extension and OPENRECEIVE_TEST_MYSQL_DSN.');
        }
        // As LiteCart leaves it, for the whole process.
        mysqli_report(MYSQLI_REPORT_OFF);
        ini_set('mysqli.default_port', $match[2]);
        $this->db = MysqliConnection::open($match[1], (string) getenv('OPENRECEIVE_TEST_MYSQL_USER'), (string) getenv('OPENRECEIVE_TEST_MYSQL_PASSWORD'), $match[3]);
        foreach (PaymentsSchema::dropStatements(self::TABLE, self::META) as $statement) {
            $this->db->execute($statement);
        }
        PaymentsSchema::migrate($this->db, self::TABLE, self::META);
        $this->db->execute('DROP TABLE IF EXISTS ' . self::PREFIX . 'orders');
        $this->db->execute('CREATE TABLE ' . self::PREFIX . "orders (id INT NOT NULL PRIMARY KEY, payment_option_id VARCHAR(32) NOT NULL, payment_transaction_id VARCHAR(128) NOT NULL DEFAULT '') ENGINE=MyISAM DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_swedish_ci");
    }

    private function repository(): SqlPaymentRepository
    {
        return new SqlPaymentRepository($this->db, null, self::TABLE, self::META);
    }

    private function commitPayment(string $reference, string $hash): void
    {
        $this->repository()->commitAttempt($reference, $hash, [
            'reference' => $reference,
            'payment_hash' => $hash,
            'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 1_000_000,
            'created_at' => 1_000,
            'expires_at' => 1_600,
            'fiat_quote' => null,
        ]);
    }

    public function testAFailureThrowsWithItsErrorNumberAndNoSql(): void
    {
        try {
            $this->db->query('SELECT value FROM no_such_table WHERE id = ?', ['a-value-to-keep-out']);
            $this->fail('the failed query did not throw');
        } catch (\mysqli_sql_exception $error) {
            $this->assertSame(1146, $error->getCode());
            $this->assertStringContainsString("doesn't exist", $error->getMessage());
            $this->assertStringNotContainsString('a-value-to-keep-out', $error->getMessage());
        }
        $this->db->execute('INSERT INTO ' . self::META . ' (`key`, value) VALUES (?, ?)', ['once', '1']);
        $this->expectException(\mysqli_sql_exception::class);
        $this->db->execute('INSERT INTO ' . self::META . ' (`key`, value) VALUES (?, ?)', ['once', '2']);
    }

    public function testAValueTooLongForItsColumnFailsInsteadOfBeingCut(): void
    {
        $this->expectException(\mysqli_sql_exception::class);
        $this->db->execute('INSERT INTO ' . self::META . ' (`key`, value) VALUES (?, ?)', [str_repeat('k', 192), '1']);
    }

    public function testANestedTransactionBelongsToTheOuterOne(): void
    {
        $insert = fn (string $key) => $this->db->execute('INSERT INTO ' . self::META . ' (`key`, value) VALUES (?, ?)', [$key, '1']);
        try {
            $this->db->transaction(function () use ($insert): void {
                $insert('outer');
                $this->db->transaction(fn () => $insert('inner'));
                throw new \RuntimeException('after the inner one');
            });
            $this->fail('the failure did not reach the caller');
        } catch (\RuntimeException $error) {
            $this->assertSame('after the inner one', $error->getMessage());
        }
        $this->assertSame([], $this->db->query('SELECT value FROM ' . self::META . ' WHERE `key` IN (?, ?)', ['outer', 'inner']));

        $this->db->transaction(fn () => $insert('outer'));
        $this->assertSame([['value' => '1']], $this->db->query('SELECT value FROM ' . self::META . ' WHERE `key` = ?', ['outer']));
    }

    public function testASettlementIsWriteOnceAndAFailedOneIsTriedAgain(): void
    {
        $hash = hash('sha256', 'write once');
        $this->commitPayment('8', $hash);
        $repository = $this->repository();
        try {
            $repository->markPaidOnce($hash, 1_100, null, static function (PaymentSettlement $settlement): void {
                throw new \RuntimeException("order {$settlement->reference} is missing");
            });
            $this->fail('the failure did not reach the caller');
        } catch (\RuntimeException $error) {
            $this->assertSame('order 8 is missing', $error->getMessage());
        }
        $this->assertSame('pending', $repository->findByPaymentHash($hash)?->status);

        $this->assertTrue($repository->markPaidOnce($hash, 1_200, null, static fn () => null));
        $this->assertFalse($repository->markPaidOnce($hash, 1_300, null, fn () => $this->fail('fulfilled twice')));
        $this->assertSame('settled', $repository->findByPaymentHash($hash)?->status);
    }

    /** Repair leaves alone what is unsettled, already carries its payment, or belongs to another module. */
    public function testRepairFindsSettledPaymentsTheirOrdersDoNotCarryYet(): void
    {
        $order = fn (int $id, string $option = Runtime::OPTION, string $transaction = '') => $this->db->execute('INSERT INTO ' . self::PREFIX . 'orders VALUES (?, ?, ?)', [$id, $option, $transaction]);
        $settle = function (string $reference, string ...$seeds): void {
            $hashes = array_map(static fn (string $seed): string => hash('sha256', $seed), $seeds);
            array_walk($hashes, fn (string $hash) => $this->commitPayment($reference, $hash));
            array_walk($hashes, fn (string $hash) => $this->repository()->markPaidOnce($hash, 1_100, null, static fn () => null));
        };
        $order(10);
        $settle('10', 'missed the news', 'paid twice');
        $order(11, Runtime::OPTION, substr(hash('sha256', 'done'), 0, Completion::TRANSACTION_LENGTH));
        $settle('11', 'done');
        $order(12);
        $this->commitPayment('12', hash('sha256', 'unpaid'));
        $order(13, 'pm_cod:cod');
        $settle('13', 'another module');

        $this->assertSame(['10'], Completion::pending($this->db, self::PREFIX, self::TABLE));
    }
}
