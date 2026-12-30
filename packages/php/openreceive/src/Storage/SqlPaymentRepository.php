<?php

declare(strict_types=1);

namespace OpenReceive\Storage;

use OpenReceive\Kernel;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\Errors\ConflictError;
use OpenReceive\Support\Integers;
use OpenReceive\Support\Records;
use Psr\Log\LoggerAwareInterface;
use Psr\Log\LoggerInterface;

/**
 * Engine-owned payment attempts in the host's database, over the five-method
 * DatabaseConnection. The Rails OpenReceivePayment model's twin: an order may
 * have many historical attempts; each row is direct Lightning or exactly one
 * provider swap attempt; commitAttempt serializes on an OpenReceive-owned
 * per-reference lock; settlement is write-once; "already paid" means any
 * settled row; live means status pending and unexpired. Hosts never see the
 * live/supersede/conflict vocabulary — they see an order as unpaid or paid.
 */
final class SqlPaymentRepository implements PaymentRepository, AbsenceClosureRepair, LoggerAwareInterface
{
    public const REUSE_BUFFER_SECONDS = 60;
    /**
     * Oldest-first page size for one reconciliation pass: a backlog of pending
     * attempts drains over several passes instead of loading every row.
     */
    public const RECONCILE_BATCH_SIZE = 200;
    /**
     * Namespacing seed for the postgres per-reference advisory lock. Identical
     * to the JS repository and the Rails model, so a database served by more
     * than one engine still serializes one reference's commits.
     */
    public const ADVISORY_LOCK_SEED = 8_210_223;
    public const MYSQL_LOCK_TIMEOUT_SECONDS = 10;
    /** Meta row that records the one-time AbsenceClosureRepair ran on this database. */
    public const ABSENCE_REQUEUE_KEY = 'absence_closures_requeued';
    /** How far back, on created_at, the one-time repair looks for attempts to requeue. */
    public const ABSENCE_REQUEUE_LOOKBACK_SECONDS = 90 * 86_400;
    /** The repair takes the newest attempts, at most this many: half a scan batch, so live attempts share its window. */
    public const ABSENCE_REQUEUE_LIMIT = 100;

    private const ALREADY_PAID = 'This reference is already paid.';
    private const LIVE_CONFLICT = 'An unpaid checkout for this payment method is already in progress for this reference.';
    private const MULTI_LIVE_CONFLICT = 'This reference has multiple unpaid checkouts in progress for this payment method; wait for them to expire before creating another.';

    private readonly MetaStore $meta;
    /** @var callable(): int */
    private $clock;
    /** Where a pending row that cannot be read is named; the reconciler passes its own logger on. */
    private ?LoggerInterface $logger = null;

    /** @param (callable(): int)|null $clock */
    public function __construct(
        private readonly DatabaseConnection $db,
        ?callable $clock = null,
        private readonly string $table = PaymentsSchema::DEFAULT_TABLE,
        private readonly string $metaTable = PaymentsSchema::DEFAULT_META_TABLE,
    ) {
        PaymentsSchema::assertIdentifier($table);
        $this->meta = new MetaStore($db, $metaTable);
        $this->clock = $clock ?? static fn (): int => time();
    }

    public function setLogger(LoggerInterface $logger): void
    {
        $this->logger = $logger;
    }

    public function meta(): MetaStore
    {
        return $this->meta;
    }

    public function connection(): DatabaseConnection
    {
        return $this->db;
    }

    public function listForReference(string $reference): array
    {
        $this->meta->assertSupportedSchema();
        return $this->rowsForReference($this->db, $reference);
    }

    public function findByPaymentHash(string $paymentHash): ?PaymentRecord
    {
        $this->meta->assertSupportedSchema();
        return $this->findByHash($this->db, strtolower(trim($paymentHash)));
    }

    public function selectedFor(string $reference, string $action, ?string $paymentHash = null, ?string $payInAsset = null, ?int $now = null): ?PaymentRecord
    {
        $this->meta->assertSupportedSchema();
        $now ??= ($this->clock)();
        if ($paymentHash !== null && trim($paymentHash) !== '') {
            $selected = $this->findByHash($this->db, strtolower(trim($paymentHash)));
            return $selected?->reference === $reference ? $selected : null;
        }
        $attempts = $this->rowsForReference($this->db, $reference);
        if (in_array($action, ['checkout.create', 'swap.create'], true)) {
            if (self::anySettled($attempts)) {
                throw new ConflictError(self::ALREADY_PAID);
            }
            $matching = array_values(array_filter(
                self::liveAt($attempts, $now),
                static fn (PaymentRecord $row): bool => self::matchesCreateAction($row, $action, $payInAsset)
            ));
            if (count($matching) > 1) {
                throw new ConflictError(self::MULTI_LIVE_CONFLICT);
            }
            $selected = $matching[0] ?? null;
            if ($selected === null || !self::isReusable($selected, $now)) {
                return null;
            }
            return $selected;
        }
        if (in_array($action, ['swap.read', 'swap.refund'], true)) {
            $attempts = array_values(array_filter($attempts, static fn (PaymentRecord $row): bool => $row->isSwap()));
        }
        return $attempts[0] ?? null;
    }

    public function commitAttempt(string $reference, string $paymentHash, array $checkout, ?array $swapData = null, ?string $clientIp = null): PaymentRecord
    {
        $this->meta->assertSupportedSchema();
        $hash = strtolower($paymentHash);
        if (preg_match(Kernel::LOWER_HEX_64_PATTERN, $hash) !== 1) {
            throw new \InvalidArgumentException('invalid payment_hash');
        }
        if ($reference === '') {
            throw new \InvalidArgumentException('reference is required');
        }
        $checkout = Records::asArray($checkout);
        $swapData = $swapData === null || $swapData === [] ? null : Records::asArray($swapData);
        return $this->withReferenceLock($reference, function (DatabaseConnection $tx) use ($reference, $hash, $checkout, $swapData, $clientIp): PaymentRecord {
            $same = $this->findByHash($tx, $hash);
            if ($same !== null) {
                if ($same->reference !== $reference) {
                    throw new ConflictError('payment hash belongs to another reference');
                }
                return $same;
            }
            $existing = $this->rowsForReference($tx, $reference);
            if (self::anySettled($existing)) {
                throw new ConflictError(self::ALREADY_PAID);
            }
            $now = ($this->clock)();
            foreach (self::liveAt($existing, $now) as $live) {
                $decision = self::liveAttemptCommitDecision($live, $swapData, $now);
                if ($decision === 'conflict') {
                    throw new ConflictError(self::LIVE_CONFLICT);
                }
                if ($decision === 'supersede') {
                    // Marked, not closed: the invoice stays payable until it expires
                    // wallet-side, and closing it here on the local clock would drop it
                    // out of the scan set, so funds paid to it could never be matched.
                    $tx->execute(
                        "UPDATE {$this->table} SET status_reason = 'superseded', updated_at = ? WHERE payment_hash = ? AND status = 'pending'",
                        [Timestamps::toDb($now), $live->paymentHash]
                    );
                }
            }
            $createdAt = self::attemptCreatedAt($checkout);
            $expiresAt = self::attemptExpiresAt($checkout, $swapData);
            $tx->execute(
                "INSERT INTO {$this->table} (reference, payment_hash, status, status_reason, paid_at, expires_at, checkout_data, swap_data, client_ip, inserted_at, created_at, updated_at)\n"
                . "VALUES (?, ?, 'pending', NULL, NULL, ?, ?, ?, ?, ?, ?, ?)",
                [
                    $reference,
                    $hash,
                    Timestamps::toDb($expiresAt),
                    json_encode($checkout, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES),
                    $swapData === null ? null : json_encode($swapData, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES),
                    $clientIp === null || trim($clientIp) === '' ? null : $clientIp,
                    Timestamps::toDb($now),
                    Timestamps::toDb($createdAt),
                    Timestamps::toDb($now),
                ]
            );
            $inserted = $this->findByHash($tx, $hash);
            if ($inserted === null) {
                throw new \RuntimeException('committed attempt row could not be read back');
            }
            return $inserted;
        });
    }

    public function countAttemptsFromIp(string $clientIp, int $since): int
    {
        // inserted_at is stamped once from the local clock and never changes:
        // created_at is the wallet-reported invoice time and updated_at moves on
        // every status transition (spec/test-vectors/rate-limit-window.json).
        $rows = $this->db->query(
            "SELECT COUNT(*) AS n FROM {$this->table} WHERE client_ip = ? AND inserted_at >= ?",
            [$clientIp, Timestamps::toDb($since)]
        );
        return Integers::parse($rows[0]['n'] ?? 0, 'n');
    }

    public function markPaidOnce(string $paymentHash, int $paidAt, ?array $details, callable $fulfill): bool
    {
        $this->meta->assertSupportedSchema();
        $hash = strtolower($paymentHash);
        $payment = $this->findByHash($this->db, $hash);
        if ($payment === null) {
            return false;
        }
        return $this->withReferenceLock($payment->reference, function (DatabaseConnection $tx) use ($hash, $paidAt, $details, $fulfill): bool {
            $rows = $this->rowsForReference($tx, $this->requireReference($tx, $hash));
            $row = null;
            foreach ($rows as $candidate) {
                if ($candidate->paymentHash === $hash) {
                    $row = $candidate;
                }
            }
            if ($row === null || $row->status !== 'pending') {
                return false;
            }
            $firstForReference = !self::anySettled($rows);
            $now = ($this->clock)();
            $tx->execute(
                "UPDATE {$this->table} SET status = 'settled', status_reason = ?, paid_at = ?, updated_at = ? WHERE payment_hash = ?",
                [$firstForReference ? null : 'duplicate_settlement', Timestamps::toDb($paidAt), Timestamps::toDb($now), $hash]
            );
            if ($firstForReference) {
                $fulfill(new PaymentSettlement($row->reference, $hash, $paidAt, $details, $tx));
            }
            return $firstForReference;
        });
    }

    public function recordReconciliation(string $paymentHash, string $status, int $observedAt, string $reason): void
    {
        $this->meta->assertSupportedSchema();
        if (!in_array($status, ['expired', 'failed', 'attention'], true)) {
            throw new \InvalidArgumentException("invalid reconciliation status: {$status}");
        }
        $hash = strtolower($paymentHash);
        $payment = $this->findByHash($this->db, $hash);
        if ($payment === null) return;
        // Settlement, repair and automated closure serialize on the same lock.
        $this->withReferenceLock($payment->reference, function (DatabaseConnection $tx) use ($hash, $status, $observedAt, $reason): void {
            $tx->execute("UPDATE {$this->table} SET status = ?, status_reason = ?, updated_at = ? WHERE payment_hash = ? AND status = 'pending'",
                [$status, $reason, Timestamps::toDb($observedAt), $hash]);
        });
    }

    /** Bounded, read-only operator report. No route calls this maintenance API. */
    public function maintenanceCandidates(?array $after = null, int $limit = 100): array
    {
        $this->meta->assertSupportedSchema();
        $limit = max(1, min(1000, $limit));
        $where = '';
        $params = [];
        if ($after !== null) {
            $where = ' AND (updated_at > ? OR (updated_at = ? AND payment_hash > ?))';
            $stamp = Timestamps::toDb((int) $after['updated_at']);
            $params = [$stamp, $stamp, $after['payment_hash']];
        }
        $params[] = $limit;
        $rows = $this->db->query("SELECT * FROM {$this->table} WHERE status IN ('attention', 'expired'){$where} ORDER BY updated_at, payment_hash LIMIT ?", $params);
        $candidates = [];
        foreach ($rows as $row) {
            $candidate = self::repairCandidate($row);
            if ($candidate !== null) $candidates[] = $candidate;
        }
        $last = $rows === [] ? null : $rows[count($rows) - 1];
        return ['candidates' => $candidates, 'scanned' => count($rows), 'next_cursor' => $last === null || count($rows) < $limit ? null : [
            'updated_at' => Timestamps::fromDb($last['updated_at'], 'updated_at'), 'payment_hash' => $last['payment_hash'],
        ]];
    }

    /** Requeue a reviewed exact snapshot once, under the same reference lock as settlement. */
    public function requeueReviewedAttempt(array $candidate, string $decisionId): bool
    {
        if (preg_match('/\\A[A-Za-z0-9._:-]{1,120}\\z/', $decisionId) !== 1) {
            throw new \InvalidArgumentException('decision_id must be a nonsecret operator ticket identifier (letters, digits, . _ : -).');
        }
        $hash = (string) ($candidate['payment_hash'] ?? '');
        $payment = $this->findByPaymentHash($hash);
        if ($payment === null) return false;
        return $this->withReferenceLock($payment->reference, function (DatabaseConnection $tx) use ($candidate, $hash, $decisionId): bool {
            $rows = $tx->query("SELECT * FROM {$this->table} WHERE payment_hash = ?", [$hash]);
            if ($rows === [] || self::repairCandidate($rows[0]) != $candidate) return false;
            $key = $tx->dialect() === 'mysql' ? '`key`' : 'key';
            $auditKey = 'repair:' . $hash . ':' . $decisionId;
            if ($tx->query("SELECT value FROM {$this->metaTable} WHERE {$key} = ?", [$auditKey]) !== []) return false;
            $now = ($this->clock)();
            $changed = $tx->execute("UPDATE {$this->table} SET status = 'pending', status_reason = 'operator_requeue', updated_at = ? WHERE payment_hash = ? AND status = ? AND updated_at = ?", [
                Timestamps::toDb($now), $hash, $candidate['status'], Timestamps::toDb((int) $candidate['updated_at']),
            ]);
            if ($changed !== 1) return false;
            $tx->execute("INSERT INTO {$this->metaTable} ({$key}, value, rev) VALUES (?, ?, 0)", [
                $auditKey, json_encode(['candidate' => $candidate, 'decision_id' => $decisionId, 'requeued_at' => $now], JSON_THROW_ON_ERROR),
            ]);
            return true;
        });
    }

    public function absenceClosuresRequeued(): bool
    {
        $this->meta->assertSupportedSchema();
        return $this->meta->has(self::ABSENCE_REQUEUE_KEY);
    }

    public function requeueAbsenceClosures(int $now): int
    {
        if ($this->absenceClosuresRequeued()) return 0;
        $rows = $this->db->query(
            "SELECT payment_hash, reference, checkout_data FROM {$this->table} WHERE status = 'expired' AND status_reason = 'not_found_after_expiry' AND created_at >= ? ORDER BY created_at DESC, payment_hash DESC LIMIT ?",
            [Timestamps::toDb($now - self::ABSENCE_REQUEUE_LOOKBACK_SECONDS), self::ABSENCE_REQUEUE_LIMIT]
        );
        $requeued = 0;
        foreach ($rows as $row) {
            try {
                $checkout = self::parseRowJson((string) $row['checkout_data'], 'checkout_data', (string) $row['payment_hash']);
            } catch (\Throwable) {
                // An unreadable row stays closed and must not keep the repair from finishing.
                continue;
            }
            // A host-timed attempt was always scanned without an upper bound: its closure stands.
            if (($checkout['created_at_source'] ?? 'host') !== 'wallet') continue;
            // Settlement, repair and automated closure serialize on the same lock. A
            // database error here ends the repair before it is marked done, so a later
            // pass runs it again.
            $requeued += $this->withReferenceLock((string) $row['reference'], fn (DatabaseConnection $tx): int => $tx->execute(
                "UPDATE {$this->table} SET status = 'pending', status_reason = 'requeued_for_rescan', updated_at = ? WHERE payment_hash = ? AND status = 'expired' AND status_reason = 'not_found_after_expiry'",
                [Timestamps::toDb($now), (string) $row['payment_hash']]
            ));
        }
        $this->meta->putIfAbsent(self::ABSENCE_REQUEUE_KEY, json_encode(['requeued_at' => $now, 'requeued' => $requeued], JSON_THROW_ON_ERROR));
        return $requeued;
    }

    /** @return array<string, mixed>|null */
    private static function repairCandidate(array $row): ?array
    {
        if (!in_array($row['status'], ['attention', 'expired'], true)) return null;
        $record = self::recordFromRow($row);
        $walletExpiry = self::settlementExpiresAt($record->checkout, $record->paymentHash);
        $updatedAt = Timestamps::fromDb($row['updated_at'], 'updated_at');
        $reason = $record->status === 'attention' ? 'operator_attention' : null;
        if ($record->isSwap() && in_array($record->statusReason, ['not_found_after_expiry', 'no_finality_after_expiry', 'unsettled_after_expiry'], true)
            && $walletExpiry > $record->expiresAt && $updatedAt >= $record->expiresAt + \OpenReceive\Payments\Reconciliation::EXPIRY_GRACE_SECONDS
            && $updatedAt < $walletExpiry + \OpenReceive\Payments\Reconciliation::EXPIRY_GRACE_SECONDS) {
            $reason = 'early_deposit_deadline_closure';
        }
        if ($reason === null) return null;
        return ['reference' => $record->reference, 'payment_hash' => $record->paymentHash,
            'status' => $record->status, 'status_reason' => $record->statusReason, 'updated_at' => $updatedAt,
            'instruction_expires_at' => $record->expiresAt, 'wallet_expires_at' => $walletExpiry, 'reason' => $reason];
    }

    public function reconcilableAttempts(?array $after = null, int $limit = 200): array
    {
        $this->meta->assertSupportedSchema();
        $bounded = max(1, min(self::RECONCILE_BATCH_SIZE, $limit));
        $cursor = $after === null ? null : [Timestamps::toDb((int) $after['created_at']), $after['payment_hash']];
        $attempts = [];
        while (true) {
            $wanted = $bounded - count($attempts);
            $rows = $this->db->query(
                "SELECT payment_hash, created_at, checkout_data FROM {$this->table} WHERE status = 'pending'"
                . ($cursor === null ? '' : ' AND (created_at > ? OR (created_at = ? AND payment_hash > ?))')
                . ' ORDER BY created_at ASC, payment_hash ASC LIMIT ?',
                $cursor === null ? [$wanted] : [$cursor[0], $cursor[0], $cursor[1], $wanted]
            );
            foreach ($rows as $row) {
                try {
                    $attempts[] = self::attemptFromRow($row);
                } catch (\RuntimeException | \InvalidArgumentException $e) {
                    // One row that cannot be read must not keep every other payment from
                    // being found. It is passed over and stays pending, for a person to
                    // look at. The message names the column and the payment hash, never
                    // the saved value.
                    $this->logger?->error('[openreceive] payment.reconcile.unreadable_row: a pending payment attempt cannot be checked: ' . $e->getMessage());
                }
            }
            // A short answer is the end of the list. Otherwise the batch is filled past the
            // rows passed over: a batch that is short only because of them would tell the
            // scheduler the list had ended, and the rows after it would never be reached.
            if (count($rows) < $wanted || count($attempts) >= $bounded) {
                return $attempts;
            }
            $last = $rows[count($rows) - 1];
            try {
                $stamp = Timestamps::toDb(Timestamps::fromDb($last['created_at'], 'created_at'));
            } catch (\InvalidArgumentException) {
                $stamp = $last['created_at'];
            }
            $cursor = [$stamp, (string) $last['payment_hash']];
        }
    }

    public function findPendingAttempt(string $paymentHash): ?array
    {
        $this->meta->assertSupportedSchema();
        $rows = $this->db->query(
            "SELECT payment_hash, created_at, checkout_data FROM {$this->table} WHERE payment_hash = ? AND status = 'pending'",
            [strtolower($paymentHash)]
        );
        return $rows === [] ? null : self::attemptFromRow($rows[0]);
    }

    public function claimReconcileGate(int $now, int $intervalSeconds, int $leaseSeconds = 10): ?array
    {
        return $this->meta->claimReconcileGate($now, $intervalSeconds, $leaseSeconds);
    }

    public function checkpointReconcileGate(array $claim, array $scheduler, int $now, bool $release = false): bool
    {
        return $this->meta->checkpointReconcileGate($claim, $scheduler, $now, $release);
    }

    /**
     * The per-reference serialization boundary for commit and settlement.
     * Postgres: a transaction-scoped advisory lock with the shared seed.
     * MySQL: GET_LOCK is session-scoped, so it is taken before BEGIN and
     * released after COMMIT — releasing inside would leave a window where a
     * second worker commits against state this one already read. SQLite:
     * BEGIN IMMEDIATE serializes writers; the payment_hash UNIQUE index is the
     * backstop on every dialect.
     *
     * @template T
     * @param callable(DatabaseConnection): T $fn
     * @return T
     */
    public function withReferenceLock(string $reference, callable $fn): mixed
    {
        if ($reference === '') {
            throw new \InvalidArgumentException('reference is required');
        }
        if ($this->db->dialect() === 'mysql') {
            $name = 'openreceive:' . substr(hash('sha256', $reference), 0, 40);
            $acquired = $this->db->query('SELECT GET_LOCK(?, ?) AS acquired', [$name, self::MYSQL_LOCK_TIMEOUT_SECONDS]);
            if ((int) ($acquired[0]['acquired'] ?? 0) !== 1) {
                throw new \RuntimeException('Timed out taking the OpenReceive lock for this reference.');
            }
            try {
                return $this->db->transaction($fn);
            } finally {
                try {
                    $this->db->query('SELECT RELEASE_LOCK(?) AS released', [$name]);
                } catch (\Throwable) {
                    // The release fails only on a session that is gone, and MySQL frees a session's
                    // locks when it ends. What the transaction did, or its own error, is the outcome.
                }
            }
        }
        return $this->db->transaction(function (DatabaseConnection $tx) use ($reference, $fn): mixed {
            if ($tx->dialect() === 'pgsql') {
                $tx->query('SELECT pg_advisory_xact_lock(hashtextextended(?, ?))', [$reference, self::ADVISORY_LOCK_SEED]);
            }
            return $fn($tx);
        });
    }

    /** @param array<string, mixed>|null $incomingSwapData @return 'conflict'|'supersede'|'ignore' */
    public static function liveAttemptCommitDecision(PaymentRecord $live, ?array $incomingSwapData, int $now): string
    {
        $incomingAsset = $incomingSwapData['provider_order']['pay_in_asset'] ?? null;
        $incomingIsSwap = $incomingSwapData !== null && $incomingSwapData !== [];
        if ($live->isSwap() !== $incomingIsSwap) {
            return 'ignore';
        }
        if ($incomingIsSwap && $live->swapPayInAsset() !== (is_string($incomingAsset) ? $incomingAsset : null)) {
            return 'ignore';
        }
        return self::isReusable($live, $now) ? 'conflict' : 'supersede';
    }

    public static function isReusable(PaymentRecord $payment, int $now): bool
    {
        return $payment->expiresAt - $now > self::REUSE_BUFFER_SECONDS;
    }

    /** @param list<PaymentRecord> $rows */
    private static function anySettled(array $rows): bool
    {
        foreach ($rows as $row) {
            if ($row->status === 'settled') {
                return true;
            }
        }
        return false;
    }

    /**
     * A superseded row stays pending so the wallet scan keeps covering it, but
     * it is no longer offered to a payer — so it neither blocks a new attempt
     * nor is superseded again.
     *
     * @param list<PaymentRecord> $rows
     * @return list<PaymentRecord>
     */
    private static function liveAt(array $rows, int $now): array
    {
        return array_values(array_filter(
            $rows,
            static fn (PaymentRecord $row): bool => $row->status === 'pending' && $row->expiresAt > $now && $row->statusReason !== 'superseded'
        ));
    }

    private static function matchesCreateAction(PaymentRecord $payment, string $action, ?string $payInAsset): bool
    {
        if ($action === 'checkout.create') {
            return !$payment->isSwap();
        }
        if (!$payment->isSwap()) {
            return false;
        }
        return $payInAsset === null || $payInAsset === '' || $payment->swapPayInAsset() === $payInAsset;
    }

    /** @param array<string, mixed> $checkout @param array<string, mixed>|null $swapData */
    private static function attemptExpiresAt(array $checkout, ?array $swapData): int
    {
        $providerExpiry = $swapData['provider_order']['expires_at'] ?? null;
        return Integers::parse($providerExpiry ?? $checkout['expires_at'] ?? $checkout['expiresAt'] ?? null, 'expires_at');
    }

    /** @param array<string, mixed> $checkout */
    private static function attemptCreatedAt(array $checkout): int
    {
        return Integers::parse($checkout['created_at'] ?? $checkout['createdAt'] ?? null, 'created_at');
    }

    /** @return list<PaymentRecord> */
    private function rowsForReference(DatabaseConnection $db, string $reference): array
    {
        $rows = $db->query(
            "SELECT * FROM {$this->table} WHERE reference = ? ORDER BY created_at DESC, payment_hash DESC",
            [$reference]
        );
        // Only the exact reference counts. A MySQL or MariaDB table made before
        // the binary collation matches "Order-1" to "order-1", and one with a
        // padding collation matches a trailing space; taken as this order's
        // rows, another order's payment would mark this one paid.
        $exact = array_values(array_filter($rows, static fn (array $row): bool => (string) ($row['reference'] ?? '') === $reference));
        return array_map([self::class, 'recordFromRow'], $exact);
    }

    private function findByHash(DatabaseConnection $db, string $hash): ?PaymentRecord
    {
        $rows = $db->query("SELECT * FROM {$this->table} WHERE payment_hash = ?", [$hash]);
        return $rows === [] ? null : self::recordFromRow($rows[0]);
    }

    private function requireReference(DatabaseConnection $db, string $hash): string
    {
        $rows = $db->query("SELECT reference FROM {$this->table} WHERE payment_hash = ?", [$hash]);
        return (string) ($rows[0]['reference'] ?? '');
    }

    /** @param array<string, mixed> $row */
    private static function recordFromRow(array $row): PaymentRecord
    {
        $hash = (string) $row['payment_hash'];
        $swap = $row['swap_data'] ?? null;
        return new PaymentRecord(
            (string) $row['reference'],
            $hash,
            (string) $row['status'],
            isset($row['status_reason']) ? (string) $row['status_reason'] : null,
            Timestamps::optionalFromDb($row['paid_at'] ?? null, 'paid_at'),
            Timestamps::fromDb($row['expires_at'], 'expires_at'),
            Timestamps::fromDb($row['created_at'], 'created_at'),
            Timestamps::fromDb($row['inserted_at'], 'inserted_at'),
            self::parseRowJson((string) $row['checkout_data'], 'checkout_data', $hash),
            $swap === null || $swap === '' ? null : self::parseRowJson((string) $swap, 'swap_data', $hash),
            isset($row['client_ip']) ? (string) $row['client_ip'] : null,
        );
    }

    /**
     * The message carries the column and payment hash only — never the value,
     * which may hold server-only swap credentials.
     *
     * @return array<string, mixed>
     */
    private static function parseRowJson(string $value, string $column, string $hash): array
    {
        $parsed = json_decode($value, true);
        if (!is_array($parsed)) {
            throw new \RuntimeException("Corrupt {$column} JSON on openreceive payment attempt {$hash}; the row cannot be read.");
        }
        return Records::asArray($parsed);
    }

    /** @param array<string, mixed> $checkout */
    public static function settlementExpiresAt(array $checkout, string $hash): int
    {
        $value = $checkout['expires_at'] ?? $checkout['expiresAt'] ?? null;
        if ((!is_int($value) && !(is_string($value) && ctype_digit($value))) || (int) $value <= 0) {
            throw new \RuntimeException("Corrupt checkout_data wallet expiry on openreceive payment attempt {$hash}.");
        }
        return (int) $value;
    }

    /**
     * @param array<string, mixed> $row
     * @return array{payment_hash: string, created_at: int, created_at_source: string, expires_at: int}
     */
    private static function attemptFromRow(array $row): array
    {
        return [
            'payment_hash' => (string) $row['payment_hash'],
            'created_at' => Timestamps::fromDb($row['created_at'], 'created_at'),
            'created_at_source' => self::parseRowJson((string) $row['checkout_data'], 'checkout_data', (string) $row['payment_hash'])['created_at_source'] ?? 'host',
            'expires_at' => self::settlementExpiresAt(self::parseRowJson((string) $row['checkout_data'], 'checkout_data', (string) $row['payment_hash']), (string) $row['payment_hash']),
        ];
    }
}
