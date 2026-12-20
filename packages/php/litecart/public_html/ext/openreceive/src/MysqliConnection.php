<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

use OpenReceive\Storage\DatabaseConnection;

/**
 * The engine's database over mysqli, the only driver LiteCart needs. It is a
 * connection of its own to LiteCart's database: LiteCart's own link strips
 * the session's strict SQL mode, and its order tables are MyISAM, which no
 * transaction covers. The engine's two tables are InnoDB, so recording a
 * payment is all or nothing here, and the order is finished after it
 * (Completion).
 *
 * LiteCart turns mysqli's exceptions off for the whole process. Every result
 * is checked here, so a failure throws whichever way that switch stands.
 */
final class MysqliConnection implements DatabaseConnection
{
    private int $depth = 0;

    public function __construct(private readonly \mysqli $link)
    {
    }

    public static function open(string $server, string $username, string $password, string $database): self
    {
        $link = mysqli_init();
        if (!$link instanceof \mysqli || !@$link->real_connect($server, $username, $password, $database)) {
            throw new \RuntimeException('OpenReceive could not connect to the shop\'s database: ' . mysqli_connect_error());
        }
        $connection = new self($link);
        $connection->check($link->set_charset('utf8mb4'));
        // A value too long for its column must fail, never be cut.
        $connection->check($link->query("SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'STRICT_TRANS_TABLES')"));
        return $connection;
    }

    public function dialect(): string
    {
        return 'mysql';
    }

    public function query(string $sql, array $params = []): array
    {
        $statement = $this->run($sql, $params);
        try {
            $result = $statement->get_result();
            if (!$result instanceof \mysqli_result) {
                $this->fail();
            }
            return array_values($result->fetch_all(MYSQLI_ASSOC));
        } finally {
            $statement->close();
        }
    }

    public function execute(string $sql, array $params = []): int
    {
        $statement = $this->run($sql, $params);
        try {
            return (int) $statement->affected_rows;
        } finally {
            $statement->close();
        }
    }

    public function transaction(callable $fn): mixed
    {
        if ($this->depth > 0) {
            $this->depth++;
            try {
                return $fn($this);
            } finally {
                $this->depth--;
            }
        }
        $this->check($this->link->begin_transaction());
        $this->depth = 1;
        try {
            $result = $fn($this);
            $this->check($this->link->commit());
            return $result;
        } catch (\Throwable $error) {
            try {
                $this->link->rollback();
            } catch (\mysqli_sql_exception) {
                // The server may already have ended the transaction (deadlock, lost connection).
            }
            throw $error;
        } finally {
            $this->depth = 0;
        }
    }

    public function lastInsertId(): string
    {
        return (string) $this->link->insert_id;
    }

    /** @param list<mixed> $params */
    private function run(string $sql, array $params): \mysqli_stmt
    {
        $statement = $this->link->prepare($sql);
        if (!$statement instanceof \mysqli_stmt) {
            $this->fail();
        }
        if ($params !== []) {
            $values = array_map(static fn (mixed $value): mixed => is_bool($value) ? (int) $value : $value, array_values($params));
            $types = implode('', array_map(static fn (mixed $value): string => is_int($value) ? 'i' : 's', $values));
            $this->check($statement->bind_param($types, ...$values));
        }
        if (!$statement->execute()) {
            $this->fail($statement);
        }
        return $statement;
    }

    private function check(mixed $result): void
    {
        if ($result === false) {
            $this->fail();
        }
    }

    /** The server's error number and text; SQL and values are left out. */
    private function fail(?\mysqli_stmt $statement = null): never
    {
        $source = $statement ?? $this->link;
        throw new \mysqli_sql_exception('OpenReceive database error: ' . $source->error, $source->errno);
    }
}
