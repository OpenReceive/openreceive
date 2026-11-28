<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Migrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\Migrations\AbstractMigration;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Symfony\Storage\DbalConnection;

/**
 * The OpenReceive engine's two tables in Sylius's own database:
 * `openreceive_payments` (one row per Lightning invoice or swap) and
 * `openreceive_meta` (the reconcile gate and the schema version). The DDL is
 * the engine's, rendered for this platform; the Symfony bundle hides both
 * tables from Doctrine's schema tools, so `doctrine:migrations:diff` never
 * proposes dropping them.
 */
final class Version20261128000000 extends AbstractMigration
{
    public function getDescription(): string
    {
        return 'OpenReceive: openreceive_payments and openreceive_meta';
    }

    public function up(Schema $schema): void
    {
        foreach (PaymentsSchema::statements((new DbalConnection($this->connection))->dialect()) as $statement) {
            $this->addSql($statement);
        }
    }

    public function down(Schema $schema): void
    {
        foreach (PaymentsSchema::dropStatements() as $statement) {
            $this->addSql($statement);
        }
    }

    /** MySQL commits each CREATE TABLE on its own; a wrapping transaction would only mislead. */
    public function isTransactional(): bool
    {
        return false;
    }
}
