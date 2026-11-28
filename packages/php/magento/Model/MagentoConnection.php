<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model;

use OpenReceive\Magento\Vendor\OpenReceive\Storage\DatabaseConnection;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\PdoConnection;

/**
 * The engine's database seam over Magento's own sales connection. Queries
 * run as prepared statements on the connection's PDO handle; transactions go
 * through a Magento resource model, whose adapter counts nested levels. So
 * the settlement transaction is the outermost one, and what Magento saves
 * inside onPaid (the invoice, the order's state) nests in it and commits with
 * the payment row, or rolls back with it. When the outermost level commits,
 * the resource model runs Magento's after-commit callbacks (the order and
 * invoice grids). Opening the transaction on the PDO handle directly would
 * make the adapter's own BEGIN fail.
 */
class MagentoConnection implements DatabaseConnection
{
    /** @var PdoConnection */
    private PdoConnection $statements;

    /** @var object */
    private object $adapter;

    /** @var int */
    private int $depth = 0;

    /**
     * @param \PDO $pdo the adapter's own handle
     * @param object $adapter a Magento resource model on that connection: beginTransaction(), commit() and rollBack()
     */
    public function __construct(\PDO $pdo, object $adapter)
    {
        $this->statements = new PdoConnection($pdo);
        $this->adapter = $adapter;
    }

    /**
     * @inheritDoc
     */
    public function dialect(): string
    {
        return $this->statements->dialect();
    }

    /**
     * @inheritDoc
     */
    public function query(string $sql, array $params = []): array
    {
        return $this->statements->query($sql, $params);
    }

    /**
     * @inheritDoc
     */
    public function execute(string $sql, array $params = []): int
    {
        return $this->statements->execute($sql, $params);
    }

    /**
     * @inheritDoc
     */
    public function transaction(callable $fn): mixed
    {
        if ($this->depth > 0) {
            return $fn($this);
        }
        $this->adapter->beginTransaction();
        $this->depth = 1;
        try {
            $result = $fn($this);
            $this->adapter->commit();
            return $result;
        } catch (\Throwable $error) {
            $this->adapter->rollBack();
            throw $error;
        } finally {
            $this->depth = 0;
        }
    }

    /**
     * @inheritDoc
     */
    public function lastInsertId(): string
    {
        return $this->statements->lastInsertId();
    }
}
