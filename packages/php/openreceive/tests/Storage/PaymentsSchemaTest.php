<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Storage;

use OpenReceive\ConfigurationError;
use OpenReceive\Storage\MetaStore;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\PdoConnection;
use OpenReceive\Storage\SqlPaymentRepository;
use PHPUnit\Framework\Attributes\DataProvider;

final class PaymentsSchemaTest extends DatabaseCase
{
    #[DataProvider('dialects')]
    public function testTheSchemaMigratesIdempotentlyAndStampsItsVersion(string $dialect): void
    {
        $db = self::freshDatabase($dialect);
        // A second run is a no-op: every statement is IF NOT EXISTS / insert-if-absent.
        PaymentsSchema::migrate($db);
        $meta = new MetaStore($db);
        self::assertSame(PaymentsSchema::SCHEMA_VERSION, $meta->storedSchemaVersion());
        $meta->assertSupportedSchema();
        self::assertSame(0, self::countRows($db, 'SELECT COUNT(*) AS n FROM openreceive_payments'));
    }

    #[DataProvider('dialects')]
    public function testTheCheckConstraintsBackstopTheEngineInvariants(string $dialect): void
    {
        $db = self::freshDatabase($dialect);
        $insert = "INSERT INTO openreceive_payments (reference, payment_hash, status, expires_at, checkout_data, inserted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
        $stamp = '2026-01-01 00:00:00';
        $this->expectException(\PDOException::class);
        try {
            $db->execute($insert, ['r', str_repeat('a', 64), 'bogus', $stamp, '{}', $stamp, $stamp, $stamp]);
        } finally {
            try {
                $db->execute($insert, ['r', 'NOT-HEX', 'pending', $stamp, '{}', $stamp, $stamp, $stamp]);
                self::fail('the payment_hash check accepted a non-hex hash');
            } catch (\PDOException) {
                // expected
            }
        }
    }

    public function testAnUnmigratedDatabaseIsDiagnosedNotDumpedAsADriverError(): void
    {
        $db = new PdoConnection(new \PDO('sqlite::memory:'));
        $this->expectException(ConfigurationError::class);
        $this->expectExceptionMessage('have not been migrated');
        (new SqlPaymentRepository($db))->reconcilableAttempts();
    }

    public function testAResolvedConnectionFollowsTheHostsReconnectButNotInsideATransaction(): void
    {
        $handles = [new \PDO('sqlite::memory:'), new \PDO('sqlite::memory:')];
        $current = 0;
        $db = new PdoConnection(static function () use (&$handles, &$current): \PDO { return $handles[$current]; });
        PaymentsSchema::migrate($db);
        self::assertSame($handles[0], $db->pdo());
        self::assertSame(\PDO::ERRMODE_EXCEPTION, $handles[0]->getAttribute(\PDO::ATTR_ERRMODE));
        $db->transaction(static function (PdoConnection $inside) use (&$current, $handles): void {
            $current = 1; // the host reconnects mid-transaction
            self::assertSame($handles[0], $inside->pdo(), 'a transaction stays on the handle it began on');
            $inside->execute("UPDATE openreceive_meta SET value = value WHERE key = 'schema_version'");
        });
        // The next statement runs on the host's new handle, configured like the first.
        self::assertSame($handles[1], $db->pdo());
        self::assertSame(\PDO::ERRMODE_EXCEPTION, $handles[1]->getAttribute(\PDO::ATTR_ERRMODE));
        PaymentsSchema::migrate($db);
        self::assertSame(1, self::countRows($db, "SELECT COUNT(*) AS n FROM openreceive_meta WHERE key = 'schema_version'"));
    }

    public function testANewerStoredSchemaVersionIsRefused(): void
    {
        $db = self::freshDatabase('sqlite');
        $db->execute("UPDATE openreceive_meta SET value = ? WHERE key = 'schema_version'", [(string) (PaymentsSchema::SCHEMA_VERSION + 1)]);
        $this->expectException(ConfigurationError::class);
        $this->expectExceptionMessage('newer than this library');
        (new MetaStore($db))->assertSupportedSchema();
    }

    public function testAnUnknownDialectHasNoSchema(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        PaymentsSchema::statements('oracle');
    }

    public function testUnsafeIdentifiersAreRefused(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        PaymentsSchema::statements('sqlite', 'payments; DROP TABLE x');
    }

    /**
     * MySQL TEXT stops at 64 KB. The JSON columns are MEDIUMTEXT in the JS
     * engine's DDL, and the PHP engine must create the same columns.
     */
    public function testTheMysqlJsonColumnsAreMediumtextLikeTheJsEngine(): void
    {
        $js = (string) file_get_contents(dirname(__DIR__, 5) . '/packages/js/core/src/payments-ddl.ts');
        $mysql = implode("\n", PaymentsSchema::statements('mysql'));
        foreach (['checkout_data' => 'MEDIUMTEXT NOT NULL', 'swap_data' => 'MEDIUMTEXT'] as $column => $definition) {
            self::assertStringContainsString("name: \"{$column}\", definition: \"{$definition}\"", $js);
            self::assertMatchesRegularExpression("/^  {$column} {$definition},$/m", $mysql);
        }
        self::assertStringContainsString('value MEDIUMTEXT NOT NULL,', $js);
        self::assertMatchesRegularExpression('/^  value MEDIUMTEXT NOT NULL,$/m', $mysql);
    }
}
