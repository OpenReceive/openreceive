<?php

declare(strict_types=1);

namespace OpenReceive\Laravel\Storage;

use Illuminate\Database\Connection;
use OpenReceive\Storage\DatabaseConnection;
use OpenReceive\Storage\PdoConnection;

/**
 * The engine's database seam over the app's own Illuminate connection.
 *
 * Statements run on that connection's PDO exactly as PdoConnection runs them.
 * The transaction is Laravel's: the engine opens it through the connection's
 * transaction manager, so a host's `DB::transaction()` or an Eloquent save
 * inside `onPaid` nests in it as a savepoint, and work the host defers with
 * `DB::afterCommit()` runs once the settlement has committed. On the raw PDO
 * Laravel did not know a transaction was open, and its own `BEGIN` failed.
 *
 * The connection is asked for again before each statement and transaction:
 * after Illuminate reconnects or purges it (Octane, a queue worker) the engine
 * follows it instead of keeping the dead handle. A transaction stays on the
 * connection it began on.
 */
final class IlluminateConnection implements DatabaseConnection
{
    private readonly PdoConnection $statements;
    /** The connection the engine's open transaction began on. */
    private ?Connection $open = null;

    /** @param \Closure(): Connection $resolve */
    public function __construct(private readonly \Closure $resolve)
    {
        $this->statements = new PdoConnection(fn (): \PDO => $this->connection()->getPdo());
    }

    /** The Illuminate connection in use now. */
    public function connection(): Connection
    {
        return $this->open ?? ($this->resolve)();
    }

    /** The PDO handle in use now. */
    public function pdo(): \PDO
    {
        return $this->statements->pdo();
    }

    public function dialect(): string
    {
        return $this->statements->dialect();
    }

    public function query(string $sql, array $params = []): array
    {
        return $this->statements->query($sql, $params);
    }

    public function execute(string $sql, array $params = []): int
    {
        return $this->statements->execute($sql, $params);
    }

    public function transaction(callable $fn): mixed
    {
        if ($this->open !== null) {
            // The engine's own nested call joins its open transaction, as on PdoConnection.
            return $fn($this);
        }
        $connection = ($this->resolve)();
        if ($connection->transactionLevel() > 0) {
            // As before this adapter, when PDO refused the nested BEGIN. A payment
            // row has to be committed before the payer is shown the invoice, and the
            // scan gate before another worker reads it: inside the application's
            // transaction neither is, until that transaction ends.
            throw new \LogicException(
                'OpenReceive was called inside a database transaction the application had already opened '
                . '(DB::transaction(), a transaction-per-request middleware, or RefreshDatabase in a test). '
                . 'Call it outside that transaction: its payment rows commit on their own. '
                . 'A DB::transaction() inside onPaid is fine.'
            );
        }
        $this->open = $connection;
        try {
            return $connection->transaction(function () use ($connection, $fn): mixed {
                if ($this->dialect() === 'sqlite') {
                    self::takeSqliteWriteLock($connection->getPdo());
                }
                return $fn($this);
            });
        } finally {
            $this->open = null;
        }
    }

    public function lastInsertId(): string
    {
        return $this->statements->lastInsertId();
    }

    /**
     * Laravel begins a SQLite transaction DEFERRED: the write lock is taken
     * at the first write. The engine reads an order's attempts and then
     * writes, so of two requests that both read first, SQLite fails one with
     * "database is locked" at once, without waiting. PdoConnection begins
     * IMMEDIATE so that writers queue on the busy timeout instead. Nothing
     * has run in Laravel's transaction yet, so it is ended and begun again
     * IMMEDIATE; Laravel's own COMMIT or ROLLBACK then ends that one.
     */
    private static function takeSqliteWriteLock(\PDO $pdo): void
    {
        $pdo->exec('COMMIT');
        try {
            $pdo->exec('BEGIN IMMEDIATE');
        } catch (\Throwable $e) {
            // Still locked after the busy timeout. Leave Laravel a transaction to roll back.
            $pdo->exec('BEGIN');
            throw $e;
        }
    }
}
