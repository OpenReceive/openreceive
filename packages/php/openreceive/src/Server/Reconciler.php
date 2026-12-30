<?php

declare(strict_types=1);

namespace OpenReceive\Server;

use OpenReceive\Nwc\Requests;
use OpenReceive\Payments\Reconciliation;
use OpenReceive\Settlement\Settlement;
use OpenReceive\Storage\AbsenceClosureRepair;
use OpenReceive\Storage\PaymentRepository;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Support\Records;
use Psr\Log\LoggerAwareInterface;
use Psr\Log\LoggerInterface;

/**
 * The reconcile pass over the engine-owned ledger and the durable gate in
 * front of it (the Rails reconcile.rb twin). Attempt closure only ever happens
 * from a successful wallet scan observed at or after expiry plus the grace
 * constant — a local clock alone never closes a row. A wallet failure raises
 * and leaves every row pending; a hash absent from a truncated pass is no
 * information and stays untouched.
 */
final class Reconciler
{
    /** Floor for the durable gate interval, stretched by invoice age (3 s under 2 min old, 6 s under 5 min, else 12 s). */
    public const MIN_RECONCILE_INTERVAL_SECONDS = 3;
    /** Wall-clock bound on an awaited request-path pass, enforced as a deadline checked between page fetches. */
    public const RECONCILE_SCAN_TIMEOUT_SECONDS = 9;
    public const RECONCILE_SCAN_MAX_PAGES = 50;
    /** How long one process waits before it tries a failed one-time repair again. */
    public const ABSENCE_REPAIR_RETRY_SECONDS = 60;
    /** Cap on the notifications worker's resubscribe backoff, and the subscription lifetime past which the ramp resets. */
    public const NOTIFICATIONS_MAX_BACKOFF_SECONDS = 60;

    /** @var callable(array{payment_hash: string, paid_at: int, details: ?array<string, mixed>}): mixed */
    private $settlementHook;
    /** @var callable(): int */
    private $clock;
    /** Set once this process has seen the repository's one-time repair done. */
    private bool $absenceRepairDone = false;
    /** After a failed repair, the time before which this process does not try it again. */
    private int $absenceRepairRetryAt = 0;

    /**
     * @param callable(array{payment_hash: string, paid_at: int, details: ?array<string, mixed>}): mixed $settlementHook write-once settlement + onPaid
     * @param bool|array{min_interval_seconds?: int} $opportunisticReconcile
     * @param (callable(): int)|null $clock
     * @param float $scanTimeoutSeconds the pass deadline; RECONCILE_SCAN_TIMEOUT_SECONDS unless a test shortens it
     */
    public function __construct(
        private readonly Service $service,
        private readonly PaymentRepository $repository,
        callable $settlementHook,
        private readonly bool|array $opportunisticReconcile = true,
        private readonly ?LoggerInterface $logger = null,
        ?callable $clock = null,
        private readonly float $scanTimeoutSeconds = self::RECONCILE_SCAN_TIMEOUT_SECONDS,
    ) {
        $this->settlementHook = $settlementHook;
        $this->clock = $clock ?? static fn (): int => time();
        // A pending row the repository cannot read is passed over and named in this log.
        if ($logger !== null && $repository instanceof LoggerAwareInterface) {
            $repository->setLogger($logger);
        }
    }

    /**
     * One bounded reconciliation pass: scan the wallet for every pending
     * attempt, deliver settlements through the settlement hook, persist
     * terminal transitions. Returns the per-hash results so payments/check can
     * serve the requested hash straight from the pass.
     *
     * @return list<array<string, mixed>>
     */
    /**
     * Opportunistic settlement discovery, piggybacked on any OpenReceive call:
     * skip without a wallet call when nothing is pending, claim the durable
     * gate shared by every worker (`gate_busy` means another worker just
     * scanned), otherwise AWAIT one bounded pass. Never throws: a failed scan
     * is `scan_failed`, and claimed_at stays in place so a broken wallet cannot stampede.
     *
     * @return array{reason: string, checks?: list<array<string, mixed>>}
     */
    public function maybeReconcile(?int $now = null): array
    {
        if ($this->opportunisticReconcile === false) {
            return ['reason' => 'disabled'];
        }
        return $this->gatedReconcile($now);
    }

    /**
     * The repository's one-time AbsenceClosureRepair, before the first pass on a
     * database that has not had it: attempts an earlier version's narrower scan
     * window closed unseen go back to pending, and the pass that follows asks the
     * wallet about them again. It runs without the lease, so a ledger with
     * nothing pending is repaired too. A failure is logged, never stops the
     * pass, and is tried again after ABSENCE_REPAIR_RETRY_SECONDS.
     */
    private function requeueAbsenceClosuresOnce(int $now): void
    {
        if ($this->absenceRepairDone || !$this->repository instanceof AbsenceClosureRepair || $now < $this->absenceRepairRetryAt) return;
        try {
            if (!$this->repository->absenceClosuresRequeued()) {
                $requeued = $this->repository->requeueAbsenceClosures($now);
                if ($requeued > 0) {
                    $this->logger?->info("[openreceive] payment.reconcile.requeued: {$requeued} attempts closed as not found are checked against the wallet again");
                }
            }
            $this->absenceRepairDone = true;
        } catch (\Throwable $e) {
            $this->absenceRepairRetryAt = $now + self::ABSENCE_REPAIR_RETRY_SECONDS;
            $this->logger?->warning('[openreceive] requeueing attempts closed as not found failed (will retry): ' . self::sanitizeFailureMessage($e));
        }
    }

    /** @return list<array<string, mixed>> */
    public function reconcile(int $overlapSeconds = 60, ?int $now = null): array
    {
        return $this->gatedReconcile($now, $overlapSeconds)['checks'] ?? [];
    }

    /** @return array{reason: string, checks?: list<array<string, mixed>>} */
    public function gatedReconcile(?int $now = null, int $overlapSeconds = 60): array
    {
        $committed = [];
        try {
            $observedAt = $now ?? ($this->clock)();
            $this->requeueAbsenceClosuresOnce($observedAt);
            $attempts = $this->repository->reconcilableAttempts();
            if ($attempts === []) return ['reason' => 'no_pending'];
            // The pass may run for the whole scan timeout, and the gate counts whole
            // seconds: claimed late in a second, a pass that ends inside its bound
            // reads one second more. The lease covers both, with a second for the
            // storage calls on either side, or the last checkpoint of a pass that
            // used its whole time would find the lease over.
            $claim = $this->repository->claimReconcileGate($observedAt, $this->gateIntervalSeconds($attempts, $observedAt), (int) ceil($this->scanTimeoutSeconds) + 2);
            if ($claim === null) return ['reason' => 'gate_busy'];
            $scheduler = $claim['scheduler'];
            $windows = &$scheduler['windows'];
            if (count($windows) < 2) {
                $candidates = $this->repository->reconcilableAttempts($scheduler['cursor']);
                if ($candidates === []) {
                    $scheduler['cursor'] = null;
                    $candidates = $this->repository->reconcilableAttempts();
                }
                if ($candidates !== []) {
                    $queued = [];
                    foreach ($windows as $queuedWindow) foreach ($queuedWindow['attempts'] as $attempt) $queued[$attempt['payment_hash']] = true;
                    // A host-clock attempt's window spans the whole wallet history. It
                    // gets its own window, so it never drags wallet-timed attempts into
                    // that walk. Candidates are taken in keyset order, and the cursor
                    // moves only past those already queued or admitted: one whose clock
                    // source has no free slot stops the selection and is read again next
                    // time, never skipped.
                    $cohorts = [];
                    $taken = 0;
                    foreach ($candidates as $attempt) {
                        if (!isset($queued[$attempt['payment_hash']])) {
                            $source = ($attempt['created_at_source'] ?? 'host') === 'wallet' ? 'wallet' : 'host';
                            if (!isset($cohorts[$source]) && count($windows) + count($cohorts) >= 2) break;
                            $cohorts[$source][] = $attempt;
                        }
                        $taken++;
                    }
                    $last = $candidates[$taken - 1];
                    // A short batch taken whole already reached the ledger's tail: wrap now.
                    $scheduler['cursor'] = $taken === count($candidates) && count($candidates) < SqlPaymentRepository::RECONCILE_BATCH_SIZE
                        ? null : ['created_at' => $last['created_at'], 'payment_hash' => $last['payment_hash']];
                    foreach (['wallet', 'host'] as $source) {
                        if (isset($cohorts[$source])) $windows[] = ReconcileScan::newWindow($cohorts[$source], $observedAt, $overlapSeconds);
                    }
                }
            }
            // Remove before I/O so failure/process loss frees a cohort slot.
            // Pending rows return on cursor wrap; successful slices save progress.
            $window = array_shift($windows);
            if (!$this->repository->checkpointReconcileGate($claim, $scheduler, $now ?? ($this->clock)())) return ['reason' => 'gate_busy'];
            if ($window === null) {
                $this->repository->checkpointReconcileGate($claim, $scheduler, $observedAt, true);
                return ['reason' => 'no_pending'];
            }
            $byHash = array_column($window['attempts'], null, 'payment_hash');
            $positive = function (array $checked) use (&$committed, $claim, &$scheduler, $now, $byHash, $observedAt): bool {
                if (!$this->repository->checkpointReconcileGate($claim, $scheduler, $now ?? ($this->clock)())) {
                    throw new \RuntimeException('Reconciliation lease expired before recording wallet evidence.');
                }
                $hash = $checked['payment_hash'];
                if (($checked['status'] ?? null) === 'settled') {
                    if (!$this->settleAttempt($checked)) return false;
                } else {
                    $this->recordTransition($byHash[$hash], $checked, $observedAt);
                }
                $committed[$hash] = $checked;
                return true;
            };
            $slice = ReconcileScan::slice($this->service, $window, self::RECONCILE_SCAN_MAX_PAGES,
                hrtime(true) / 1e9 + $this->scanTimeoutSeconds, $positive);
            foreach ($slice['checks'] as $checked) {
                $hash = $checked['payment_hash'];
                if (isset($committed[$hash])) continue;
                if (!$this->repository->checkpointReconcileGate($claim, $scheduler, $now ?? ($this->clock)())) break;
                $this->recordTransition($byHash[$hash], $checked, $checked['_coverage_started_at'] ?? $observedAt);
                unset($checked['_coverage_started_at']);
                $committed[$hash] = $checked;
            }
            if (!$slice['complete'] && !$slice['stalled']) {
                $times = array_values(array_unique(array_column($window['attempts'], 'created_at')));
                sort($times);
                $trusted = count(array_filter($window['attempts'], static fn (array $a): bool => ($a['created_at_source'] ?? 'host') !== 'wallet')) === 0;
                if ($windows === [] && count($times) > 1 && $trusted) {
                    $middle = $times[intdiv(count($times), 2)];
                    foreach ([true, false] as $lower) {
                        $half = array_values(array_filter($window['attempts'], static fn (array $a): bool => ($a['created_at'] < $middle) === $lower));
                        $windows[] = ReconcileScan::newWindow($half, $observedAt, $overlapSeconds);
                    }
                } else $windows[] = $window;
            }
            $this->repository->checkpointReconcileGate($claim, $scheduler, $now ?? ($this->clock)(), true);
            $this->logPass($attempts, $committed, $overlapSeconds, $observedAt);
            return ['reason' => 'ran', 'checks' => array_values($committed)];
        } catch (\Throwable $e) {
            $this->logger?->warning('[openreceive] opportunistic reconcile failed (will retry): ' . self::sanitizeFailureMessage($e));
            return ['reason' => 'scan_failed', 'checks' => array_values($committed)];
        }
    }

    /**
     * One ungated pass over exactly `$attempts` (the JS
     * reconcileHostPayments({attempts}) twin), for a caller that must know now
     * and cannot wait for the gate: the check before a mint. It is the gated
     * pass's bounded scan over one fresh window, cut at `$deadline` (hrtime
     * seconds) the way ReconcileScan::slice cuts every pass. A payment is
     * recorded through the settlement hook while its page is read; the other
     * results are recorded as transitions. Unlike the gated pass it throws: a
     * failed walk, or a payment the hook did not record, reaches the caller.
     *
     * @param list<array{payment_hash: string, created_at: int, created_at_source: string, expires_at: int}> $attempts
     * @return array{checks: list<array<string, mixed>>, complete: bool, stalled: bool}
     */
    public function reconcileAttempts(array $attempts, float $deadline, int $overlapSeconds = 60): array
    {
        if ($attempts === []) {
            return ['checks' => [], 'complete' => true, 'stalled' => false];
        }
        $observedAt = ($this->clock)();
        $byHash = array_column($attempts, null, 'payment_hash');
        $unrecorded = [];
        // settleAttempt logs why; the pass still reads the rest of the page.
        $positive = function (array $checked) use (&$unrecorded): bool {
            if ($this->settleAttempt($checked)) {
                return true;
            }
            $unrecorded[] = $checked['payment_hash'];
            return false;
        };
        $window = ReconcileScan::newWindow($attempts, $observedAt, $overlapSeconds);
        $slice = ReconcileScan::slice($this->service, $window, self::RECONCILE_SCAN_MAX_PAGES, $deadline, $positive);
        $checks = [];
        foreach ($slice['checks'] as $checked) {
            if (($checked['status'] ?? null) !== 'settled') {
                $this->recordTransition($byHash[$checked['payment_hash']], $checked, $checked['_coverage_started_at'] ?? $observedAt);
                unset($checked['_coverage_started_at']);
            }
            $checks[] = $checked;
        }
        if ($unrecorded !== []) {
            throw new \RuntimeException('the wallet reported a payment the settlement hook did not record: ' . implode(', ', $unrecorded));
        }
        $this->logPass($attempts, $checks, $overlapSeconds, $observedAt);
        return ['checks' => $checks, 'complete' => $slice['complete'], 'stalled' => $slice['stalled']];
    }

    /**
     * One NWC-02 payload: `payment_received` that satisfies the settlement
     * rule and matches a pending attempt settles directly; anything less
     * falls back to one bounded pass. Other types are ignored.
     *
     * @param array<string, mixed> $notification
     */
    public function handleNotification(array $notification): void
    {
        $type = $notification['notification_type'] ?? $notification['type'] ?? null;
        if ($type !== 'payment_received') {
            return;
        }
        if (!$this->settleFromNotification($notification)) {
            $this->reconcile();
        }
    }

    /**
     * Direct settlement from one authenticated payment_received payload.
     * True only when the payload, normalized like a list_transactions row,
     * satisfies the shared settlement rule AND matches a pending attempt.
     *
     * @param array<string, mixed> $notification
     */
    public function settleFromNotification(array $notification): bool
    {
        try {
            $payload = $notification['notification'] ?? null;
            if (!Records::isRecord($payload)) {
                return false;
            }
            $transaction = Requests::normalizeTransaction($payload);
            if (Settlement::status($transaction) !== 'settled') {
                return false;
            }
            $hash = strtolower((string) ($transaction['payment_hash'] ?? ''));
            if ($hash === '' || $this->repository->findPendingAttempt($hash) === null) {
                return false;
            }
            $observedAt = ($this->clock)();
            ($this->settlementHook)([
                'payment_hash' => $hash,
                'paid_at' => $transaction['settled_at'] ?? $observedAt,
                'details' => [
                    'transaction' => $transaction,
                    'observed_at' => $observedAt,
                    'paid_at_source' => isset($transaction['settled_at']) ? 'settled_at' : 'observed_at',
                ],
            ]);
            return $this->repository->findByPaymentHash($hash)?->status === 'settled';
        } catch (\Throwable $e) {
            // A direct-settlement failure falls back to the scan-based safety net.
            $this->logger?->warning('[openreceive] direct settlement from notification failed (falling back to a scan): ' . self::sanitizeFailureMessage($e));
            return false;
        }
    }

    /**
     * The persisted status of one attempt, for payments/check on a gate-busy request.
     *
     * @return array{status: string, paid_at?: int}|null
     */
    public function attemptStatus(string $paymentHash): ?array
    {
        $row = $this->repository->findByPaymentHash($paymentHash);
        if ($row === null) {
            return null;
        }
        $status = ['status' => $row->status];
        if ($row->paidAt !== null) {
            $status['paid_at'] = $row->paidAt;
        }
        return $status;
    }

    /**
     * Retry delay for the notifications worker's subscribe loop: doubles per
     * consecutive failure up to the cap; a subscription that stayed up at
     * least that long was healthy, so the next drop starts the ramp from scratch.
     */
    public static function notificationsRetryDelay(?int $previousDelay, float $subscribedSeconds): int
    {
        if ($previousDelay === null || $subscribedSeconds >= self::NOTIFICATIONS_MAX_BACKOFF_SECONDS) {
            return 1;
        }
        return min($previousDelay * 2, self::NOTIFICATIONS_MAX_BACKOFF_SECONDS);
    }

    /** Failure text can embed wallet credentials (an NWC URI inside a connect error); redact before it reaches a log. */
    public static function sanitizeFailureMessage(\Throwable $error): string
    {
        return \OpenReceive\Nwc\Errors::redactErrorText($error::class . ': ' . $error->getMessage());
    }

    /** @param array<int, array{payment_hash: string, created_at: int, expires_at: int}> $attempts */
    public function gateIntervalSeconds(array $attempts, int $now): int
    {
        $floor = self::MIN_RECONCILE_INTERVAL_SECONDS;
        if (is_array($this->opportunisticReconcile) && isset($this->opportunisticReconcile['min_interval_seconds'])) {
            $floor = max((int) $this->opportunisticReconcile['min_interval_seconds'], $floor);
        }
        if ($attempts === []) {
            return $floor;
        }
        $stretch = PHP_INT_MAX;
        foreach ($attempts as $attempt) {
            $elapsed = max($now - $attempt['created_at'], 0);
            $stretch = min($stretch, $elapsed < 120 ? 3 : ($elapsed < 300 ? 6 : 12));
        }
        return max($floor, $stretch);
    }

    /**
     * One failing settlement must not abort the rest of the pass.
     *
     * @param array<string, mixed> $checked
     */
    private function settleAttempt(array $checked): bool
    {
        try {
            ($this->settlementHook)(['payment_hash' => $checked['payment_hash'], 'paid_at' => $checked['paid_at'], 'details' => $checked['details'] ?? null]);
            return $this->repository->findByPaymentHash($checked['payment_hash'])?->status === 'settled';
        } catch (\Throwable $e) {
            $this->logger?->warning("[openreceive] settlement for {$checked['payment_hash']} failed (will retry next pass): " . self::sanitizeFailureMessage($e));
            return false;
        }
    }

    /** @param array{payment_hash: string, created_at: int, expires_at: int} $attempt @param array<string, mixed> $checked */
    private function recordTransition(array $attempt, array $checked, int $observedAt): void
    {
        $transaction = Records::asArray($checked['details']['transaction'] ?? null);
        $state = $transaction['transaction_state'] ?? null;
        $transition = Reconciliation::transition($attempt['expires_at'], (string) $checked['status'], $observedAt, is_string($state) ? $state : null);
        if ($transition === null) {
            return;
        }
        $this->repository->recordReconciliation($checked['payment_hash'], $transition['status'], $observedAt, $transition['reason']);
    }

    /** @param array<int, array{payment_hash: string, created_at: int, expires_at: int}> $attempts @param list<array<string, mixed>> $results */
    private function logPass(array $attempts, array $results, int $overlapSeconds, int $observedAt): void
    {
        if ($this->logger === null) {
            return;
        }
        try {
            $counts = [];
            foreach ($results as $checked) {
                $counts[(string) $checked['status']] = ($counts[(string) $checked['status']] ?? 0) + 1;
            }
            $decided = [];
            foreach (['settled', 'pending', 'not_found'] as $status) {
                if (($counts[$status] ?? 0) > 0) {
                    $decided[] = "{$counts[$status]} " . str_replace('_', ' ', $status);
                }
            }
            $scanned = count($results) === count($attempts) ? '' : ' of ' . count($attempts) . ' attempts';
            $created = array_column($attempts, 'created_at');
            $from = $created === [] ? 0 : max(min($created) - $overlapSeconds, 0);
            $this->logger->info(sprintf(
                '[openreceive] payment.reconcile.completed: %s%s attempt_count=%d window=%d..%d',
                $decided === [] ? '0 decided' : implode(', ', $decided),
                $scanned,
                count($attempts),
                $from,
                $observedAt + $overlapSeconds
            ));
        } catch (\Throwable) {
            // Diagnostics must never affect the pass.
        }
    }
}
