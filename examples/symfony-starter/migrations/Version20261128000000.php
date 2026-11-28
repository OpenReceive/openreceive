<?php

declare(strict_types=1);

namespace DoctrineMigrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\Migrations\AbstractMigration;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Symfony\Storage\DbalConnection;

/**
 * The shop's `orders` table, and OpenReceive's two tables
 * (`openreceive_payments`, `openreceive_meta`) with their DDL from the
 * library, as `bin/console openreceive:install` writes it.
 */
final class Version20261128000000 extends AbstractMigration
{
    public function getDescription(): string
    {
        return 'Shop orders; OpenReceive: openreceive_payments and openreceive_meta';
    }

    public function up(Schema $schema): void
    {
        $this->addSql(<<<'SQL'
            CREATE TABLE IF NOT EXISTS orders (
                id VARCHAR(36) PRIMARY KEY,
                visitor VARCHAR(64) NOT NULL,
                product_name VARCHAR(200) NOT NULL,
                amount VARCHAR(32) NOT NULL,
                currency VARCHAR(3) NOT NULL,
                state VARCHAR(32) NOT NULL DEFAULT 'awaiting_payment',
                paid_at BIGINT NULL,
                created_at VARCHAR(32) NOT NULL
            )
            SQL);
        foreach (PaymentsSchema::statements((new DbalConnection($this->connection))->dialect()) as $statement) {
            $this->addSql($statement);
        }
    }

    public function down(Schema $schema): void
    {
        foreach (PaymentsSchema::dropStatements() as $statement) {
            $this->addSql($statement);
        }
        $this->addSql('DROP TABLE orders');
    }

    public function isTransactional(): bool
    {
        return false;
    }
}
