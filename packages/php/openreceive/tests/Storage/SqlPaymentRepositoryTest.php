<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Storage;

use OpenReceive\PaymentSettlement;
use OpenReceive\Server\Errors\ConflictError;
use OpenReceive\Storage\DatabaseConnection;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\SqlPaymentRepository;
use PHPUnit\Framework\Attributes\DataProvider;

final class SqlPaymentRepositoryTest extends DatabaseCase
{
    private int $now = 1_100;

    private function repository(string $dialect): SqlPaymentRepository
    {
        return new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
    }

    #[DataProvider('dialects')]
    public function testCommitIsIdempotentForARepeatedHashAndRefusesAPaidReference(string $dialect): void
    {
        $repo = $this->repository($dialect);
        $hash = self::hash('a');
        $first = $repo->commitAttempt('order-1', $hash, self::checkout('order-1', $hash), null, '203.0.113.9');
        $again = $repo->commitAttempt('order-1', $hash, self::checkout('order-1', $hash));
        self::assertSame($first->paymentHash, $again->paymentHash);
        self::assertSame('pending', $again->status);
        self::assertSame(1_600, $again->expiresAt);
        self::assertSame(1_000, $again->createdAt);
        self::assertSame($this->now, $again->insertedAt);
        self::assertSame('203.0.113.9', $again->clientIp);
        self::assertCount(1, $repo->listForReference('order-1'));

        self::assertTrue($repo->markPaidOnce($hash, 1_200, null, static fn (PaymentSettlement $s) => null));
        try {
            $repo->commitAttempt('order-1', self::hash('b'), self::checkout('order-1', self::hash('b')));
            self::fail('a paid reference accepted a new attempt');
        } catch (ConflictError $e) {
            self::assertSame('This reference is already paid.', $e->getMessage());
        }
        try {
            $repo->commitAttempt('order-2', $hash, self::checkout('order-2', $hash));
            self::fail('a hash moved between references');
        } catch (ConflictError $e) {
            self::assertSame('payment hash belongs to another reference', $e->getMessage());
        }
    }

    #[DataProvider('dialects')]
    public function testOneLiveAttemptPerRailWithSupersedeNearExpiry(string $dialect): void
    {
        $repo = $this->repository($dialect);
        $lightning = self::hash('ln1');
        $repo->commitAttempt('order-2', $lightning, self::checkout('order-2', $lightning));
        // Same rail, still reusable: conflict with the one agreed payer-facing string.
        try {
            $repo->commitAttempt('order-2', self::hash('ln2'), self::checkout('order-2', self::hash('ln2')));
            self::fail('a second live Lightning attempt was accepted');
        } catch (ConflictError $e) {
            self::assertSame('An unpaid checkout for this payment method is already in progress for this reference.', $e->getMessage());
        }
        // A different rail (a Tron swap) is independent, and so is a second swap asset.
        $tron = self::hash('tron');
        $repo->commitAttempt('order-2', $tron, self::checkout('order-2', $tron), self::swapData('USDT_TRON'));
        $sol = self::hash('sol');
        $repo->commitAttempt('order-2', $sol, self::checkout('order-2', $sol), self::swapData('SOL_SOL'));
        self::assertSame(1_900, $repo->listForReference('order-2')[0]->expiresAt, 'a swap attempt expires with the provider order');
        // Inside the 60s reuse buffer the live row is superseded, not conflicted, and stays pending.
        $this->now = 1_550;
        $late = self::hash('ln3');
        $repo->commitAttempt('order-2', $late, self::checkout('order-2', $late, 1_550, 1_605));
        $byHash = [];
        foreach ($repo->listForReference('order-2') as $row) {
            $byHash[$row->paymentHash] = $row;
        }
        self::assertSame('superseded', $byHash[$lightning]->statusReason);
        self::assertSame('pending', $byHash[$lightning]->status);
        self::assertNull($byHash[$late]->statusReason);
        // A still-reusable live attempt on the rail conflicts; the superseded one
        // (still unexpired) neither blocks nor is superseded again.
        $this->now = 1_560;
        $fourth = self::hash('ln4');
        $repo->commitAttempt('order-2', $fourth, self::checkout('order-2', $fourth, 1_560, 2_160));
        $byHash = [];
        foreach ($repo->listForReference('order-2') as $row) {
            $byHash[$row->paymentHash] = $row;
        }
        self::assertCount(5, $byHash);
        self::assertSame('superseded', $byHash[$late]->statusReason, 'inside the reuse buffer the live row is superseded');
        self::assertSame('superseded', $byHash[$lightning]->statusReason);
        self::assertNull($byHash[$fourth]->statusReason);
        $this->expectException(ConflictError::class);
        $repo->commitAttempt('order-2', self::hash('ln5'), self::checkout('order-2', self::hash('ln5'), 1_560, 2_160));
    }

    #[DataProvider('dialects')]
    public function testSelectedForResolvesTheAttemptEachRouteIsAbout(string $dialect): void
    {
        $repo = $this->repository($dialect);
        self::assertNull($repo->selectedFor('order-3', 'checkout.create'));
        $ln = self::hash('s-ln');
        $repo->commitAttempt('order-3', $ln, self::checkout('order-3', $ln));
        self::assertSame($ln, $repo->selectedFor('order-3', 'checkout.create')?->paymentHash, 'a reusable live attempt is re-served');
        self::assertNull($repo->selectedFor('order-3', 'swap.create', null, 'USDT_TRON'), 'the swap rail is empty');
        self::assertNull($repo->selectedFor('order-3', 'swap.read'), 'no swap attempt exists');
        self::assertSame($ln, $repo->selectedFor('order-3', 'payment.check', $ln)?->paymentHash);
        foreach (['payment.check', 'swap.read', 'swap.refund', 'checkout.create'] as $action) {
            self::assertNull($repo->selectedFor('another-order', $action, $ln), 'a requested hash must belong to the authorized reference');
        }
        self::assertNull($repo->selectedFor('order-3', 'payment.check', self::hash('missing')));
        $swap = self::hash('s-swap');
        $repo->commitAttempt('order-3', $swap, self::checkout('order-3', $swap, 1_001), self::swapData('USDT_TRON'));
        self::assertSame($swap, $repo->selectedFor('order-3', 'swap.read')?->paymentHash);
        self::assertSame($swap, $repo->selectedFor('order-3', 'swap.create', null, 'USDT_TRON')?->paymentHash);
        self::assertNull($repo->selectedFor('order-3', 'swap.create', null, 'SOL_SOL'));
        // Within the reuse buffer the live row is not re-served: the create mints a new one.
        $this->now = 1_560;
        self::assertNull($repo->selectedFor('order-3', 'checkout.create'));
        $repo->markPaidOnce($ln, 1_570, null, static fn () => null);
        $this->expectException(ConflictError::class);
        $repo->selectedFor('order-3', 'checkout.create');
    }

    #[DataProvider('dialects')]
    public function testSettlementIsWriteOnceAndFulfillsOnlyTheFirstSettledAttempt(string $dialect): void
    {
        $repo = $this->repository($dialect);
        $first = self::hash('p1');
        $second = self::hash('p2');
        $repo->commitAttempt('order-4', $first, self::checkout('order-4', $first));
        $repo->commitAttempt('order-4', $second, self::checkout('order-4', $second), self::swapData('USDT_TRON'));
        $fulfilled = [];
        $fulfill = static function (PaymentSettlement $settlement) use (&$fulfilled): void {
            $fulfilled[] = $settlement->paymentHash;
            self::assertSame('order-4', $settlement->reference);
            self::assertNotNull($settlement->connection);
            self::assertSame('x', $settlement->details['note'] ?? null);
        };
        self::assertTrue($repo->markPaidOnce($first, 1_200, ['note' => 'x'], $fulfill));
        // Replayed delivery of the same settlement: recorded already, never fulfilled again.
        self::assertFalse($repo->markPaidOnce($first, 1_200, ['note' => 'x'], $fulfill));
        // An accidental second payment on a sibling attempt is recorded, not fulfilled.
        self::assertFalse($repo->markPaidOnce($second, 1_300, ['note' => 'x'], $fulfill));
        self::assertSame([$first], $fulfilled);
        $rows = [];
        foreach ($repo->listForReference('order-4') as $row) {
            $rows[$row->paymentHash] = $row;
        }
        self::assertSame('settled', $rows[$first]->status);
        self::assertNull($rows[$first]->statusReason);
        self::assertSame(1_200, $rows[$first]->paidAt);
        self::assertSame('settled', $rows[$second]->status);
        self::assertSame('duplicate_settlement', $rows[$second]->statusReason);
        self::assertFalse($repo->markPaidOnce(self::hash('unknown'), 1_400, null, $fulfill));
        // A settled row is never overwritten by a late reconciliation transition.
        $repo->recordReconciliation($first, 'expired', 5_000, 'not_found_after_expiry');
        self::assertSame('settled', $repo->listForReference('order-4')[1]->status);
    }

    #[DataProvider('dialects')]
    public function testAThrowingOnPaidRollsTheSettlementBack(string $dialect): void
    {
        $repo = $this->repository($dialect);
        $hash = self::hash('rb');
        $repo->commitAttempt('order-5', $hash, self::checkout('order-5', $hash));
        try {
            $repo->markPaidOnce($hash, 1_200, null, static function (): void {
                throw new \RuntimeException('fulfillment exploded');
            });
            self::fail('the fulfillment failure was swallowed');
        } catch (\RuntimeException $e) {
            self::assertSame('fulfillment exploded', $e->getMessage());
        }
        self::assertSame('pending', $repo->listForReference('order-5')[0]->status, 'the row stays pending for the next pass');
        // The host's own statements run in the settlement transaction and commit with it.
        $db = $repo->connection();
        $db->execute('CREATE TABLE IF NOT EXISTS host_orders (id VARCHAR(64) PRIMARY KEY, state VARCHAR(32) NOT NULL)');
        $db->execute('DELETE FROM host_orders');
        $db->execute("INSERT INTO host_orders (id, state) VALUES ('order-5', 'awaiting_payment')");
        self::assertTrue($repo->markPaidOnce($hash, 1_200, null, static function (PaymentSettlement $s): void {
            self::assertSame(1, $s->connection?->execute("UPDATE host_orders SET state = 'paid' WHERE id = ? AND state = 'awaiting_payment'", [$s->reference]));
        }));
        self::assertSame('paid', $db->query('SELECT state FROM host_orders WHERE id = ?', ['order-5'])[0]['state']);
    }

    #[DataProvider('dialects')]
    public function testReconciliationTransitionsAndBatches(string $dialect): void
    {
        $repo = $this->repository($dialect);
        $old = self::hash('old');
        $new = self::hash('new');
        $repo->commitAttempt('order-6', $new, self::checkout('order-6', $new, 2_000, 2_600));
        $repo->commitAttempt('order-7', $old, self::checkout('order-7', $old, 900, 1_500));
        self::assertSame([$old, $new], array_column($repo->reconcilableAttempts(), 'payment_hash'), 'oldest first');
        self::assertSame(['payment_hash' => $old, 'created_at' => 900, 'created_at_source' => 'host', 'expires_at' => 1_500], $repo->findPendingAttempt($old));
        $repo->recordReconciliation($old, 'expired', 2_500, 'not_found_after_expiry');
        self::assertSame([$new], array_column($repo->reconcilableAttempts(), 'payment_hash'), 'terminal rows leave the scan set');
        self::assertNull($repo->findPendingAttempt($old));
        self::assertSame('not_found_after_expiry', $repo->listForReference('order-7')[0]->statusReason);
        $repo->recordReconciliation($new, 'attention', 4_000, 'unsettled_after_expiry');
        self::assertSame('attention', $repo->listForReference('order-6')[0]->status);
        $this->expectException(\InvalidArgumentException::class);
        $repo->recordReconciliation($new, 'settled', 4_000, 'nope');
    }

    /**
     * One pending row whose saved invoice cannot be read is passed over and named
     * in the log. It used to fail the whole listing, so no payment of any order
     * was found while that row stayed pending (the Go and .NET engines pass it over).
     */
    #[DataProvider('dialects')]
    public function testOneUnreadablePendingRowDoesNotHideTheOthers(string $dialect): void
    {
        $repo = $this->repository($dialect);
        $lines = [];
        $repo->setLogger(new class ($lines) extends \Psr\Log\AbstractLogger {
            /** @param list<string> $lines */
            public function __construct(private array &$lines)
            {
            }

            public function log($level, string|\Stringable $message, array $context = []): void
            {
                $this->lines[] = "{$level}: {$message}";
            }
        });
        $hashes = [];
        foreach (['one' => 900, 'two' => 901, 'three' => 902, 'four' => 903] as $seed => $createdAt) {
            $hashes[] = $hash = self::hash($seed);
            $repo->commitAttempt("order-{$seed}", $hash, self::checkout("order-{$seed}", $hash, $createdAt, 1_500));
        }
        [$one, $two, $three, $four] = $hashes;
        $corrupt = static fn (string $hash, string $value): int => $repo->connection()->execute('UPDATE openreceive_payments SET checkout_data = ? WHERE payment_hash = ?', [$value, $hash]);
        $corrupt($two, 'not json: a-server-only-value');
        // Readable JSON whose wallet expiry is gone is unreadable for a scan too.
        $corrupt($three, '{"reference":"order-three"}');

        self::assertSame([$one, $four], array_column($repo->reconcilableAttempts(), 'payment_hash'));
        self::assertCount(2, $lines);
        self::assertStringStartsWith('error: [openreceive] payment.reconcile.unreadable_row: a pending payment attempt cannot be checked: ', $lines[0]);
        self::assertStringContainsString($two, $lines[0]);
        self::assertStringContainsString($three, $lines[1]);
        self::assertStringNotContainsString('a-server-only-value', implode("\n", $lines), 'the saved value is never logged');

        // A batch is filled past the rows passed over. Short only because of them,
        // it would tell the scheduler the list had ended, and the attempts after it
        // would never be reached.
        self::assertSame([$one, $four], array_column($repo->reconcilableAttempts(null, 2), 'payment_hash'));
        // A whole batch of unreadable rows is not the end of the list either.
        self::assertSame([$four], array_column($repo->reconcilableAttempts(['created_at' => 900, 'payment_hash' => $one], 1), 'payment_hash'));
        self::assertSame([], $repo->reconcilableAttempts(['created_at' => 903, 'payment_hash' => $four]));
        // The rows stay pending, for a person to look at.
        self::assertSame(4, (int) $repo->connection()->query("SELECT COUNT(*) AS n FROM openreceive_payments WHERE status = 'pending'")[0]['n']);
    }

    /**
     * Only the exact reference is this order. A MySQL or MariaDB table made
     * before the binary collation compares without case, and with a padding
     * collation without trailing spaces: "Order-1" was answered with the rows of
     * "order-1", and a payment of one marked the other paid. SQLite's NOCASE
     * column stands in for such a table here; on a real server the new table's
     * own collation is checked as well.
     */
    #[DataProvider('dialects')]
    public function testOnlyTheExactReferenceIsThisOrder(string $dialect): void
    {
        $db = self::connect($dialect);
        foreach (PaymentsSchema::dropStatements() as $statement) {
            $db->execute($statement);
        }
        foreach (PaymentsSchema::statements($dialect) as $statement) {
            // The table as an older release, or an ORM, made it.
            $db->execute(match ($dialect) {
                'sqlite' => str_replace('reference VARCHAR(255) NOT NULL', 'reference VARCHAR(255) NOT NULL COLLATE NOCASE', $statement),
                'mysql' => str_replace(PaymentsSchema::MYSQL_EXACT, 'CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci', $statement),
                default => $statement,
            });
        }
        $repo = new SqlPaymentRepository($db, fn (): int => $this->now);
        $lower = self::hash('lower');
        $upper = self::hash('upper');
        $repo->commitAttempt('order-1', $lower, self::checkout('order-1', $lower));
        self::assertSame([], $repo->listForReference('Order-1'), 'another order, however the table compares');
        self::assertNull($repo->selectedFor('Order-1', 'payment.check'));
        self::assertTrue($repo->markPaidOnce($lower, 1_200, null, static fn (PaymentSettlement $s) => null));
        // "order-1" is paid; "Order-1" is not, and takes its own attempt.
        $own = $repo->commitAttempt('Order-1', $upper, self::checkout('Order-1', $upper));
        self::assertSame('pending', $own->status);
        self::assertSame([$upper], array_map(static fn ($row): string => $row->paymentHash, $repo->listForReference('Order-1')));
        self::assertSame([$lower], array_map(static fn ($row): string => $row->paymentHash, $repo->listForReference('order-1')));
        $fulfilled = [];
        self::assertTrue($repo->markPaidOnce($upper, 1_300, null, static function (PaymentSettlement $s) use (&$fulfilled): void {
            $fulfilled[] = $s->reference;
        }), 'its payment is the first for its own reference');
        self::assertSame(['Order-1'], $fulfilled);
    }

    /** New MySQL and MariaDB tables compare the reference, the payment hash and the meta key byte for byte. */
    public function testNewMysqlTablesCompareTheReferenceExactly(): void
    {
        if (getenv('OPENRECEIVE_TEST_MYSQL_DSN') === false) {
            self::markTestSkipped('OPENRECEIVE_TEST_MYSQL_DSN is not set');
        }
        $db = self::freshDatabase('mysql');
        $collations = [];
        foreach ($db->query("SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLLATION_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('openreceive_payments', 'openreceive_meta')") as $row) {
            $collations["{$row['t']}.{$row['c']}"] = $row['n'];
        }
        foreach (['openreceive_payments.reference', 'openreceive_payments.payment_hash', 'openreceive_meta.key'] as $column) {
            self::assertSame('utf8mb4_bin', $collations[$column] ?? null, $column);
        }
        $stamp = '2026-01-01 00:00:00';
        $insert = 'INSERT INTO openreceive_payments (reference, payment_hash, status, expires_at, checkout_data, inserted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
        $db->execute($insert, ['order-1', str_repeat('a', 64), 'pending', $stamp, '{}', $stamp, $stamp, $stamp]);
        self::assertSame(0, (int) $db->query('SELECT COUNT(*) AS n FROM openreceive_payments WHERE reference = ?', ['Order-1'])[0]['n']);
        self::assertSame(0, (int) $db->query('SELECT COUNT(*) AS n FROM openreceive_payments WHERE payment_hash = ?', [str_repeat('A', 64)])[0]['n']);
        self::assertSame(0, (int) $db->query('SELECT COUNT(*) AS n FROM openreceive_meta WHERE `key` = ?', ['SCHEMA_VERSION'])[0]['n']);
        // The hash check is exact as well: an uppercase hash is no payment hash.
        $this->expectException(\PDOException::class);
        $db->execute($insert, ['order-2', str_repeat('B', 64), 'pending', $stamp, '{}', $stamp, $stamp, $stamp]);
    }

    #[DataProvider('dialects')]
    public function testTheReconcileGateIsADurableCasSharedByEveryWorker(string $dialect): void
    {
        $repo = $this->repository($dialect);
        $other = new SqlPaymentRepository($repo->connection(), fn (): int => $this->now);
        $claim = $repo->claimReconcileGate(1_000, 2);
        self::assertNotNull($claim);
        self::assertTrue($repo->checkpointReconcileGate($claim, $claim['scheduler'], 1_000, true));
        self::assertNull($other->claimReconcileGate(1_001, 2), 'another worker within the interval is gate_busy');
        self::assertNotNull($other->claimReconcileGate(1_002, 2), 'the interval elapsed');
        self::assertNull($repo->claimReconcileGate(1_003, 2));
        // A stamp far in the future is a clock that stepped backwards, not a fresh claim.
        $repo->connection()->execute('UPDATE openreceive_meta SET value = ? WHERE ' . ($dialect === 'mysql' ? '`key`' : 'key') . ' = ?', [json_encode(['claimed_at' => 9_000, 'token' => 'x']), 'transaction_scan_gate']);
        self::assertNotNull($repo->claimReconcileGate(1_004, 2));
    }

    #[DataProvider('dialects')]
    public function testTheGateIntervalRunsFromTheEndOfASlowPass(string $dialect): void
    {
        $repo = $this->repository($dialect);
        $claim = $repo->claimReconcileGate(1_000, 3);
        self::assertNotNull($claim);
        // A slow relay: the pass releases five seconds after its claim, past the interval.
        self::assertTrue($repo->checkpointReconcileGate($claim, $claim['scheduler'], 1_005, true));
        self::assertNull($repo->claimReconcileGate(1_006, 3), 'the next sequential request finds the gate shut');
        self::assertNotNull($repo->claimReconcileGate(1_008, 3));
    }

    #[DataProvider('dialects')]
    public function testTheGateUsesTheIntervalOfThisClaimNotTheLastOne(string $dialect): void
    {
        $repo = $this->repository($dialect);
        // Only stale invoices were pending, so the last pass paced at 12 s.
        $claim = $repo->claimReconcileGate(1_000, 12);
        self::assertNotNull($claim);
        self::assertTrue($repo->checkpointReconcileGate($claim, $claim['scheduler'], 1_000, true));
        self::assertNull($repo->claimReconcileGate(1_002, 3), 'still inside the 3 s a new invoice asks for');
        self::assertNotNull($repo->claimReconcileGate(1_004, 3), 'a new invoice is not held to the older pace');
    }

    #[DataProvider('dialects')]
    public function testTheRateLimitBudgetCountsOnInsertedAt(string $dialect): void
    {
        $repo = $this->repository($dialect);
        $this->now = 5_000;
        $repo->commitAttempt('order-8', self::hash('ip1'), self::checkout('order-8', self::hash('ip1'), 900, 6_000), null, '198.51.100.7');
        $this->now = 9_000;
        $repo->commitAttempt('order-9', self::hash('ip2'), self::checkout('order-9', self::hash('ip2'), 900, 10_000), null, '198.51.100.7');
        $repo->commitAttempt('order-10', self::hash('ip3'), self::checkout('order-10', self::hash('ip3'), 900, 10_000), null, '198.51.100.8');
        self::assertSame(2, $repo->countAttemptsFromIp('198.51.100.7', 5_000));
        self::assertSame(1, $repo->countAttemptsFromIp('198.51.100.7', 5_001));
        // A later status transition moves updated_at only; the budget window does not re-enter the old row.
        $repo->recordReconciliation(self::hash('ip1'), 'expired', 9_500, 'not_found_after_expiry');
        self::assertSame(1, $repo->countAttemptsFromIp('198.51.100.7', 5_001));
        self::assertSame(0, $repo->countAttemptsFromIp('203.0.113.1', 0));
    }

    public function testAFailedMysqlLockReleaseDoesNotReplaceWhatTheTransactionDid(): void
    {
        // The session that held the lock is gone (a dropped connection), so the release fails.
        // MySQL frees a session's locks when it ends; the caller must still get the transaction's
        // own outcome: its result when it committed, its own error when it did not.
        $db = new class implements DatabaseConnection {
            /** @var list<string> */
            public array $statements = [];
            public function dialect(): string { return 'mysql'; }
            public function query(string $sql, array $params = []): array
            {
                $this->statements[] = $sql;
                if (str_contains($sql, 'RELEASE_LOCK')) { throw new \RuntimeException('MySQL server has gone away'); }
                return [['acquired' => 1]];
            }
            public function execute(string $sql, array $params = []): int { return 0; }
            public function transaction(callable $fn): mixed { return $fn($this); }
            public function lastInsertId(): string { return '0'; }
        };
        $repo = new SqlPaymentRepository($db);
        self::assertSame('committed', $repo->withReferenceLock('order-1', static fn (): string => 'committed'));
        try {
            $repo->withReferenceLock('order-1', static function (): never { throw new ConflictError('This order is already paid.'); });
            self::fail('the refusal was lost');
        } catch (ConflictError $error) {
            self::assertSame('This order is already paid.', $error->getMessage());
        }
        self::assertSame(2, count(array_filter($db->statements, static fn (string $sql): bool => str_contains($sql, 'RELEASE_LOCK'))), 'the release is still attempted each time');
    }
}
