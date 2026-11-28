<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Tests;

use Doctrine\DBAL\Connection;
use OpenReceive\Shopware\Migration\Migration1764288000OpenReceiveTables;
use OpenReceive\Shopware\Tests\Fixtures\Shop;
use OpenReceive\Storage\PaymentsSchema;
use PHPUnit\Framework\TestCase;

/** The plugin's migration is the engine's own MySQL DDL, and safe to run again. */
final class MigrationTest extends TestCase
{
    public function testTheMigrationRunsTheEnginesMySqlStatements(): void
    {
        $ran = [];
        $connection = $this->createMock(Connection::class);
        $connection->method('executeStatement')->willReturnCallback(static function (string $sql) use (&$ran): int {
            $ran[] = $sql;
            return 0;
        });
        $migration = new Migration1764288000OpenReceiveTables();
        $migration->update($connection);
        $migration->updateDestructive($connection);
        self::assertSame(PaymentsSchema::statements('mysql'), $ran);
        self::assertSame(1764288000, $migration->getCreationTimestamp());
    }

    public function testTheMigrationCreatesTheTablesOnMySqlAndRunsAgainSafely(): void
    {
        if (getenv('OPENRECEIVE_TEST_MYSQL_DSN') === false) {
            self::markTestSkipped('OPENRECEIVE_TEST_MYSQL_DSN is not set (CI\'s php-engine job sets it); the statement list is checked above everywhere.');
        }
        $shop = Shop::open('mysql');
        foreach (PaymentsSchema::dropStatements() as $statement) {
            $shop->connection->executeStatement($statement);
        }
        $migration = new Migration1764288000OpenReceiveTables();
        $migration->update($shop->connection);
        $migration->update($shop->connection);
        self::assertSame('1', (string) $shop->connection->fetchOne("SELECT value FROM openreceive_meta WHERE `key` = 'schema_version'"));
        self::assertSame(0, (int) $shop->connection->fetchOne('SELECT COUNT(*) FROM openreceive_payments'));
    }
}
