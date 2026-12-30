<?php

declare(strict_types=1);

namespace OpenReceive\Laravel\Tests;

use Illuminate\Support\Facades\DB;
use OpenReceive\Laravel\Storage\IlluminateConnection;
use OpenReceive\Server\Engine;
use OpenReceive\Storage\SqlPaymentRepository;

/**
 * A long-lived worker (Octane, queue:work) keeps the Engine singleton while
 * Illuminate reconnects its database. The engine must use the new handle,
 * not the one it saw first.
 */
final class ReconnectTest extends TestCase
{
    public function testTheEngineFollowsIlluminateAcrossAReconnect(): void
    {
        $this->migrateOpenReceiveTables();
        $engine = $this->app->make(Engine::class);
        $repository = $engine->repository();
        self::assertInstanceOf(SqlPaymentRepository::class, $repository);
        $connection = $repository->connection();
        self::assertInstanceOf(IlluminateConnection::class, $connection);
        $before = DB::connection()->getPdo();
        self::assertSame($before, $connection->pdo());

        DB::purge();
        $after = DB::connection()->getPdo();
        self::assertNotSame($before, $after);
        self::assertSame($after, $connection->pdo(), 'the engine resolves the PDO again after a reconnect');
        self::assertSame(DB::connection(), $connection->connection(), 'and opens its transactions on the new connection');

        // The fresh in-memory database has no tables yet: the engine reads through the new handle.
        $this->migrateOpenReceiveTables();
        self::assertSame([], $repository->reconcilableAttempts());
    }
}
