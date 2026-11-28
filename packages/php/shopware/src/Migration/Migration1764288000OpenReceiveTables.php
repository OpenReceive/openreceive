<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Migration;

use Doctrine\DBAL\Connection;
use OpenReceive\Storage\PaymentsSchema;
use Shopware\Core\Framework\Migration\MigrationStep;

/**
 * The engine's two tables, openreceive_payments and openreceive_meta, in
 * Shopware's own database, from the engine's own DDL for MySQL and MariaDB
 * (Shopware runs on nothing else). Every statement is idempotent. Shopware's
 * DAL has no entity definition for them and never reads or alters them.
 */
final class Migration1764288000OpenReceiveTables extends MigrationStep
{
    public function getCreationTimestamp(): int
    {
        return 1764288000;
    }

    public function update(Connection $connection): void
    {
        foreach (PaymentsSchema::statements('mysql') as $statement) {
            $connection->executeStatement($statement);
        }
    }

    public function updateDestructive(Connection $connection): void
    {
    }
}
