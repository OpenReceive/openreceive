<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Storage;

use OpenReceive\Nwc\Errors;
use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Nwc\WalletUnavailableError;
use OpenReceive\Server\Reconciler;
use OpenReceive\Server\ReconcileScan;
use OpenReceive\Server\Notifications;
use OpenReceive\Server\Service;
use OpenReceive\Storage\AbsenceClosureRepair;
use OpenReceive\Storage\PaymentRepository;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Tests\VectorSupport;
use PHPUnit\Framework\Attributes\DataProvider;
use Psr\Log\AbstractLogger;
use Psr\Log\LoggerInterface;
use Psr\Log\NullLogger;

final class PaymentSafetyTest extends DatabaseCase
{
    use VectorSupport;
    private int $now = 1000;
    private int $fulfilled = 0;
    private Service $service;

    private function reconciler(PaymentRepository $repo, callable $list, ?callable $fulfill = null, float $scanTimeout = Reconciler::RECONCILE_SCAN_TIMEOUT_SECONDS, ?LoggerInterface $logger = null): Reconciler
    {
        $wallet = new class ($list) implements ReceiveNwcClient {
            public function __construct(private readonly mixed $list) {}
            public function preflight(): array { return ['methods' => ['make_invoice', 'list_transactions'], 'encryption' => ['nip04']]; }
            public function makeInvoice(array $request): array { throw new \LogicException('not minted'); }
            public function listTransactions(array $request): array { return ($this->list)($request); }
            public function subscribeNotifications(callable $handler, ?callable $onIdle = null): void {}
        };
        $fulfill ??= function (): void { $this->fulfilled++; };
        $this->service = new Service($wallet, false, [], ['USD'], fn (): int => $this->now);
        return new Reconciler($this->service, $repo,
            static fn (array $event): bool => $repo->markPaidOnce($event['payment_hash'], $event['paid_at'], $event['details'], $fulfill),
            false, $logger ?? new NullLogger(), fn (): int => $this->now, $scanTimeout);
    }

    /** The one reconcile-progress vector carrying $key; its rule needs a dedicated test. */
    private static function progressVector(string $key): array
    {
        $matches = array_values(array_filter(self::vector('reconcile-progress')['vectors'], static fn (array $vector): bool => isset($vector[$key])));
        self::assertCount(1, $matches, $key);
        return $matches[0];
    }

    private function seed(SqlPaymentRepository $repo, string $hash, ?string $reference = null, string $source = 'wallet', int $expiry = 2800, ?array $swap = null): void
    {
        $reference ??= 'order-' . $hash;
        $repo->commitAttempt($reference, $hash, [...self::checkout($reference, $hash, 1000, $expiry), 'created_at_source' => $source], $swap);
    }

    private static function paid(string $hash): array
    {
        return ['type' => 'incoming', 'payment_hash' => $hash, 'created_at' => 1000, 'transaction_state' => 'settled', 'settled_at' => 1500];
    }

    public function testWorkerSettlesWhenHttpOpportunismIsDisabled(): void
    {
        $repo = new SqlPaymentRepository(self::freshDatabase('sqlite'), fn (): int => $this->now);
        $hash = self::hash('worker-only');
        $this->seed($repo, $hash);
        $calls = 0;
        $reconciler = $this->reconciler($repo, static function (array $request) use (&$calls, $hash): array {
            $calls++;
            return ['transactions' => ($request['offset'] ?? 0) === 0 ? [self::paid($hash)] : []];
        });
        self::assertSame(['reason' => 'disabled'], $reconciler->maybeReconcile());
        self::assertSame(0, $calls);
        $worker = new Notifications($this->service, $reconciler);
        $worker->run(static fn (): bool => false);
        self::assertSame(1, $this->fulfilled);
        self::assertSame('settled', $repo->listForReference('order-' . $hash)[0]->status);
        $before = $calls;
        $worker->run(static fn (): bool => false);
        self::assertSame($before, $calls);
        self::assertSame(1, $this->fulfilled);
    }

    #[DataProvider('dialects')]
    public function testSharedProgressVectorsUseTheDurableRepository(string $dialect): void
    {
        $family = self::vector('reconcile-progress');
        foreach ($family['vectors'] as $vector) {
            // Dedicated tests below drive the deadline-cut and host-clock rules.
            if (isset($vector['pages_before_deadline']) || isset($vector['host_created_at']) || isset($vector['mixed_clock_sources']) || isset($vector['seen_pending']) || isset($vector['listed_by'])) continue;
            $this->now = 5000;
            $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
            if (isset($vector['lease_seconds'])) {
                $claim = $repo->claimReconcileGate(0, 2, $vector['lease_seconds']);
                $next = $repo->claimReconcileGate($vector['new_claim_at'], 2, $vector['lease_seconds']);
                self::assertNotNull($next);
                self::assertSame($vector['expected_old_checkpoint'], $repo->checkpointReconcileGate($claim, $claim['scheduler'], $vector['new_claim_at']));
                continue;
            }
            if (isset($vector['coverage_started_at'])) {
                $this->now = $vector['coverage_started_at'];
                $hash = self::hash('coverage');
                $this->seed($repo, $hash, expiry: $vector['expires_at']);
                $list = function () use ($vector): array {
                    $this->now = max($this->now, $vector['completed_at']);
                    return ['transactions' => []];
                };
                $engine = $this->reconciler($repo, $list);
                $engine->reconcile();
                self::assertSame('pending', $repo->findByPaymentHash($hash)->status);
                $this->now = $vector['next_scan_at'];
                $engine->reconcile();
                self::assertSame('expired', $repo->findByPaymentHash($hash)->status);
                continue;
            }
            $target = str_pad(dechex(($vector['paid_index'] ?? 0) + 1), 64, '0', STR_PAD_LEFT);
            for ($i = 0; $i < ($vector['pending_count'] ?? 1); $i++) {
                $hash = isset($vector['pending_count']) ? str_pad(dechex($i + 1), 64, '0', STR_PAD_LEFT) : $target;
                $created = 1000 + $i * ($vector['creation_stride'] ?? 0);
                $repo->commitAttempt('progress-' . $i, $hash, [...self::checkout('progress-' . $i, $hash, $created, isset($vector['paid_index']) ? 100000 : 2800), 'created_at_source' => 'wallet']);
            }
            $rows = [];
            for ($i = 0; $i < ($vector['history_rows'] ?? 1); $i++) $rows[] = self::paid(self::hash('history-' . $i));
            if (isset($vector['paid_index'])) $rows[isset($vector['history_rows']) ? $vector['paid_index'] : 0] = self::paid($target);
            $calls = 0;
            $list = static function (array $request) use ($rows, $vector, &$calls): array {
                $calls++;
                if (isset($vector['failed_cohorts']) && $request['from'] < 1000 + $vector['paid_index'] * $vector['creation_stride'] - 60) throw new \RuntimeException('historical cohort unavailable');
                return ['transactions' => array_slice($rows, $request['offset'], $vector['page_size'] ?? 20)];
            };
            $failures = $vector['failed_fulfillments'] ?? 0;
            $fulfill = function () use (&$failures): void {
                if ($failures > 0) { $failures--; throw new \RuntimeException('host rollback'); }
                $this->fulfilled++;
            };
            for ($pass = 0; $pass < ($vector['max_passes'] ?? 4); $pass++) {
                for ($arrival = 0; $arrival < ($vector['arrivals_per_pass'] ?? 0); $arrival++) {
                    $ref = "arrival-{$pass}-{$arrival}";
                    $hash = self::hash($ref);
                    $repo->commitAttempt($ref, $hash, [...self::checkout($ref, $hash, $this->now, $this->now + 600), 'created_at_source' => 'wallet']);
                }
                $before = $calls;
                $this->reconciler($repo, $list, $fulfill)->reconcile();
                self::assertLessThanOrEqual($family['max_pages'], $calls - $before, $vector['name']);
                $this->now += 12;
                // A fresh instance each pass proves progress is stored in the database.
                $repo = new SqlPaymentRepository($repo->connection(), fn (): int => $this->now);
            }
            if (isset($vector['paid_index'])) self::assertSame('settled', $repo->findByPaymentHash($target)->status, $vector['name']);
            else self::assertSame('pending', $repo->findByPaymentHash($target)->status, $vector['name']);
            $key = $dialect === 'mysql' ? '`key`' : 'key';
            $checkpoint = $repo->connection()->query("SELECT value FROM openreceive_meta WHERE {$key} = 'transaction_scan_gate'")[0]['value'];
            self::assertLessThanOrEqual($family['max_checkpoint_bytes'], strlen($checkpoint));
            self::assertStringNotContainsString('preimage', $checkpoint);
        }
    }

    #[DataProvider('dialects')]
    public function testASeenPendingInvoiceEndsTheWalk(string $dialect): void
    {
        $vector = self::progressVector('seen_pending');
        $this->now = $vector['first_scan_at'];
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $hash = self::hash('seen-pending');
        $repo->commitAttempt('seen-pending', $hash, [...self::checkout('seen-pending', $hash, $vector['created_at'], $vector['expires_at']), 'created_at_source' => 'wallet']);
        $row = ['type' => 'incoming', 'payment_hash' => $hash, 'created_at' => $vector['created_at'], 'transaction_state' => 'pending'];
        $calls = [];
        $engine = $this->reconciler($repo, static function (array $request) use ($row, &$calls): array {
            $calls[] = $request;
            return ['transactions' => array_slice(($request['unpaid'] ?? false) === true ? [$row] : [], $request['offset'], 20)];
        });
        foreach ([[$vector['first_scan_at'], 'pending'], [$vector['last_scan_at'], $vector['status_after_grace']]] as [$at, $status]) {
            $this->now = $at;
            $calls = [];
            $engine->reconcile();
            // The settled view, then the unpaid page, and no page after it.
            self::assertCount($vector['calls_per_pass'], $calls);
            self::assertSame([false, true], array_map(static fn (array $call): bool => ($call['unpaid'] ?? false) === true, $calls));
            self::assertSame($status, $repo->findByPaymentHash($hash)->status);
        }
        self::assertSame(0, $this->fulfilled);
    }

    /** Each deadline-cut vector, once per clock source, on every dialect. */
    public static function deadlineCutCases(): iterable
    {
        foreach (self::dialects() as [$dialect]) {
            foreach (self::vector('reconcile-progress')['vectors'] as $vector) {
                if (!isset($vector['pages_before_deadline'])) continue;
                foreach ($vector['created_at_sources'] ?? ['wallet'] as $source) {
                    yield "{$dialect}: {$vector['name']} ({$source}-timed)" => [$dialect, $vector, $source];
                }
            }
        }
    }

    #[DataProvider('deadlineCutCases')]
    public function testPageCutByTheScanDeadlineKeepsTheWalksProgress(string $dialect, array $vector, string $source): void
    {
        $this->now = 5000;
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $target = self::hash('deadline-cut');
        $this->seed($repo, $target, source: $source, expiry: 100000);
        $rows = [];
        for ($i = 0; $i < $vector['history_rows']; $i++) $rows[] = self::paid(self::hash('history-' . $i));
        $rows[$vector['paid_index']] = self::paid($target);
        $calls = 0;
        // Past the answered pages the wallet goes quiet, and the page in flight
        // fails at the slice deadline exactly as the relay client fails it.
        $list = static function (array $request) use ($rows, $vector, &$calls): array {
            if (++$calls > $vector['pages_before_deadline']) {
                while (microtime(true) < $request['_deadline']) usleep(10_000);
                throw new WalletUnavailableError('NWC response timed out.');
            }
            return ['transactions' => array_slice($rows, $request['offset'], $vector['page_size'])];
        };
        for ($pass = 0; $pass < $vector['max_passes']; $pass++) {
            $calls = 0;
            $result = $this->reconciler($repo, $list, scanTimeout: 0.5)->gatedReconcile();
            self::assertSame('ran', $result['reason'], "pass {$pass}");
            self::assertLessThanOrEqual($vector['pages_before_deadline'] + 1, $calls, "pass {$pass}");
            if ($pass === 0) self::assertSame($vector['pages_before_deadline'] + 1, $calls, 'the first pass is cut by the deadline');
            $this->now += 12;
            $repo = new SqlPaymentRepository($repo->connection(), fn (): int => $this->now);
        }
        self::assertSame('settled', $repo->findByPaymentHash($target)->status, $vector['name']);
        self::assertSame(1, $this->fulfilled, $vector['name']);
    }

    #[DataProvider('dialects')]
    public function testMixedBatchesCannotSkipAHostTimedAttempt(string $dialect): void
    {
        $vector = self::progressVector('mixed_clock_sources');
        $family = self::vector('reconcile-progress');
        $start = $vector['created_at_start'];
        $count = $vector['pending_count'];
        $this->now = $start + $count + 1000;
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $rows = [];
        for ($i = 0; $i < $count; $i++) {
            $hash = str_pad(dechex($i + 1), 64, '0', STR_PAD_LEFT);
            $repo->commitAttempt("mixed-{$i}", $hash, [...self::checkout("mixed-{$i}", $hash, $start + $i, $start + $i + 100000), 'created_at_source' => $i % 2 === 0 ? 'wallet' : 'host']);
            $rows[] = ['type' => 'incoming', 'payment_hash' => $hash, 'created_at' => $start + $i]
                + ($i === $vector['paid_index'] ? ['transaction_state' => 'settled', 'settled_at' => $vector['settled_at']] : []);
        }
        $calls = 0;
        $list = static function (array $request) use ($rows, $vector, &$calls): array {
            $calls++;
            $visible = array_values(array_filter($rows, static fn (array $row): bool => (($request['unpaid'] ?? false) || isset($row['settled_at']))
                && $row['created_at'] >= $request['from'] && $row['created_at'] <= ($request['until'] ?? PHP_INT_MAX)));
            return ['transactions' => array_slice($visible, $request['offset'], $vector['page_size'])];
        };
        $key = $dialect === 'mysql' ? '`key`' : 'key';
        for ($pass = 0; $pass < $vector['max_passes']; $pass++) {
            $before = $calls;
            $this->reconciler($repo, $list)->reconcile();
            self::assertLessThanOrEqual($family['max_pages'], $calls - $before, "pass {$pass}");
            $checkpoint = $repo->connection()->query("SELECT value FROM openreceive_meta WHERE {$key} = 'transaction_scan_gate'")[0]['value'];
            self::assertLessThanOrEqual($family['max_checkpoint_bytes'], strlen($checkpoint));
            self::assertLessThanOrEqual($family['max_windows'], count(json_decode($checkpoint, true)['scheduler']['windows']));
            $this->now += $vector['pass_seconds'];
            // A fresh instance each pass proves selection progress is stored in the database.
            $repo = new SqlPaymentRepository($repo->connection(), fn (): int => $this->now);
        }
        $paid = str_pad(dechex($vector['paid_index'] + 1), 64, '0', STR_PAD_LEFT);
        self::assertSame('settled', $repo->findByPaymentHash($paid)->status, $vector['name']);
        self::assertSame(1, $this->fulfilled, $vector['name']);
        $pending = $repo->connection()->query("SELECT COUNT(*) AS n FROM openreceive_payments WHERE status = 'pending'")[0]['n'];
        self::assertSame($count - 1, (int) $pending);
    }

    #[DataProvider('dialects')]
    public function testFirstPageCutByTheScanDeadlineStillFailsThePass(string $dialect): void
    {
        $this->now = 5000;
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $hash = self::hash('silent-wallet');
        $this->seed($repo, $hash, expiry: 100000);
        $calls = 0;
        $list = static function (array $request) use (&$calls): array {
            $calls++;
            while (microtime(true) < $request['_deadline']) usleep(10_000);
            throw new WalletUnavailableError('NWC response timed out.');
        };
        $logger = new class extends AbstractLogger {
            /** @var list<string> */
            public array $warnings = [];
            public function log($level, string|\Stringable $message, array $context = []): void
            {
                if ($level === 'warning') $this->warnings[] = (string) $message;
            }
        };
        // No page answered: the slice made no progress, and a wallet that never answers must stay visible.
        self::assertSame('scan_failed', $this->reconciler($repo, $list, scanTimeout: 0.2, logger: $logger)->gatedReconcile()['reason']);
        self::assertSame(1, $calls);
        self::assertCount(1, $logger->warnings);
        self::assertStringContainsString('opportunistic reconcile failed', $logger->warnings[0]);
        self::assertSame('pending', $repo->findByPaymentHash($hash)->status);
    }

    #[DataProvider('dialects')]
    public function testHostClockAttemptCannotWidenAWalletTimedCohort(string $dialect): void
    {
        $vector = self::progressVector('host_created_at');
        $this->now = $vector['wallet_created_at'];
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $host = self::hash('host-clock'); $wallet = self::hash('wallet-clock');
        // A legacy row predates created_at_source, so the key is absent.
        $repo->commitAttempt('host-clock', $host, self::checkout('host-clock', $host, $vector['host_created_at'], 100000));
        $repo->commitAttempt('wallet-clock', $wallet, [...self::checkout('wallet-clock', $wallet, $vector['wallet_created_at'], $vector['wallet_expires_at']), 'created_at_source' => 'wallet']);
        $row = [...self::paid($wallet), 'created_at' => $vector['wallet_created_at']];
        $requests = [];
        $list = static function (array $request) use ($row, &$requests): array {
            $requests[] = $request;
            $inside = $request['from'] <= $row['created_at'] && $row['created_at'] <= ($request['until'] ?? PHP_INT_MAX);
            return ['transactions' => array_slice($inside ? [$row] : [], $request['offset'], 20)];
        };
        for ($pass = 0; $pass < $vector['max_passes']; $pass++) {
            $this->reconciler($repo, $list)->reconcile($vector['overlap']);
            if ($pass === 0) {
                self::assertSame($vector['wallet_created_at'] - $vector['overlap'], $requests[0]['from'], $vector['name']);
                self::assertSame($vector['wallet_expires_at'] + $vector['grace'], $requests[0]['until'] ?? null, $vector['name']);
                self::assertSame('settled', $repo->findByPaymentHash($wallet)->status, $vector['name']);
            }
            $this->now += 12;
        }
        self::assertNotSame([], array_filter($requests, static fn (array $request): bool => $request['from'] === 0 && !isset($request['until'])),
            'the host-clock attempt keeps its full-history walk');
        self::assertSame(1, $this->fulfilled);
    }

    /**
     * Issue #210: Alby Hub applies from/until to the time a row last changed,
     * so it lists a paid invoice at the time it was paid.
     */
    #[DataProvider('dialects')]
    public function testWalletThatListsAPaidInvoiceByItsPaymentTimeStillSettles(string $dialect): void
    {
        $vector = self::progressVector('listed_by');
        foreach ([...$vector['paid_at'], null] as $paidAt) {
            $case = $vector['name'] . ': ' . ($paidAt ?? 'unpaid');
            $this->now = $vector['scan_at'];
            $this->fulfilled = 0;
            $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
            $hash = self::hash('listed-by-payment-time-' . ($paidAt ?? 'unpaid'));
            $repo->commitAttempt('order-210', $hash, [...self::checkout('order-210', $hash, $vector['created_at'], $vector['expires_at']), 'created_at_source' => 'wallet']);
            $row = $paidAt === null ? null : [...self::paid($hash), 'created_at' => $vector['created_at'], 'settled_at' => $paidAt];
            $requests = [];
            $list = static function (array $request) use ($row, &$requests): array {
                $requests[] = $request;
                $listedAt = $row['settled_at'] ?? null;
                $inside = $listedAt !== null && $request['from'] <= $listedAt && $listedAt <= ($request['until'] ?? PHP_INT_MAX);
                return ['transactions' => array_slice($inside ? [$row] : [], $request['offset'], 20)];
            };
            $this->reconciler($repo, $list)->reconcile($vector['overlap']);
            self::assertSame($vector['created_at'] - $vector['overlap'], $requests[0]['from'], $case);
            self::assertSame($vector['expires_at'] + $vector['grace'], $requests[0]['until'] ?? null, $case);
            $stored = $repo->findByPaymentHash($hash);
            if ($paidAt === null) {
                self::assertSame(['expired', 'not_found_after_expiry', 0], [$stored->status, $stored->statusReason, $this->fulfilled], $case);
            } else {
                self::assertSame(['settled', $paidAt, 1], [$stored->status, $stored->paidAt, $this->fulfilled], $case);
            }
        }
    }

    /**
     * Issue #210: the gate checkpoint can hold a window 0.6.9 queued but had not
     * started. It carries the end 60 seconds after creation and may still prove
     * absence, so its saved end is never used.
     */
    #[DataProvider('dialects')]
    public function testAWindowSavedByAnEarlierVersionIsScannedWithTheNewEnd(string $dialect): void
    {
        $created = 5_000;
        $expires = 5_600;
        $this->now = $expires + 900 + 100;
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $hash = self::hash('saved-window');
        $repo->commitAttempt('order-saved', $hash, [...self::checkout('order-saved', $hash, $created, $expires), 'created_at_source' => 'wallet']);
        $saved = [...ReconcileScan::newWindow($repo->reconcilableAttempts(), $this->now - 30, 60), 'until' => $created + 60];
        $claim = $repo->claimReconcileGate($this->now - 30, 3);
        self::assertNotNull($claim);
        self::assertTrue($repo->checkpointReconcileGate($claim, ['cursor' => null, 'windows' => [$saved]], $this->now - 30, true));

        $row = [...self::paid($hash), 'created_at' => $created, 'settled_at' => $created + 75];
        $requests = [];
        $list = static function (array $request) use ($row, &$requests): array {
            $requests[] = $request;
            $inside = $request['from'] <= $row['settled_at'] && $row['settled_at'] <= ($request['until'] ?? PHP_INT_MAX);
            return ['transactions' => array_slice($inside ? [$row] : [], $request['offset'], 20)];
        };
        $this->reconciler($repo, $list)->reconcile();

        self::assertSame($expires + 900, $requests[0]['until'] ?? null);
        self::assertSame(['settled', $created + 75, 1], [$repo->findByPaymentHash($hash)->status, $repo->findByPaymentHash($hash)->paidAt, $this->fulfilled]);
    }

    public function testAFailedRescanRepairNeverStopsThePassAndIsTriedAgain(): void
    {
        $this->now = 1_000;
        $runs = 0;
        $repo = $this->createMockForIntersectionOfInterfaces([PaymentRepository::class, AbsenceClosureRepair::class]);
        $repo->method('reconcilableAttempts')->willReturn([]);
        $repo->method('absenceClosuresRequeued')->willReturn(false);
        $repo->method('requeueAbsenceClosures')->willReturnCallback(static function () use (&$runs): int {
            if (++$runs === 1) throw new \RuntimeException('the database went away');
            return 0;
        });
        $logger = new class () extends AbstractLogger {
            /** @var list<string> */
            public array $lines = [];
            public function log($level, string|\Stringable $message, array $context = []): void { $this->lines[] = "{$level}: {$message}"; }
        };
        $reconciler = $this->reconciler($repo, static fn (): array => ['transactions' => []], null, Reconciler::RECONCILE_SCAN_TIMEOUT_SECONDS, $logger);

        self::assertSame(['reason' => 'no_pending'], $reconciler->gatedReconcile(), 'the pass goes on');
        self::assertSame(1, $runs);
        self::assertCount(1, array_filter($logger->lines, static fn (string $line): bool => str_starts_with($line, 'warning: ') && str_contains($line, 'requeueing attempts closed as not found failed (will retry)')));
        $this->now += Reconciler::ABSENCE_REPAIR_RETRY_SECONDS - 1;
        $reconciler->gatedReconcile();
        self::assertSame(1, $runs, 'not on every pass');
        $this->now += 1;
        $reconciler->gatedReconcile();
        self::assertSame(2, $runs, 'tried again');
        $this->now += 3_600;
        $reconciler->gatedReconcile();
        self::assertSame(2, $runs, 'done for this process');
    }

    #[DataProvider('dialects')]
    public function testRescanRepairLeavesAnUnreadableRowClosedAndFinishes(string $dialect): void
    {
        $this->now = 10_000_000;
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $readable = $this->closeAsNotFound($repo, 'readable', $this->now - 86_400);
        $unreadable = $this->closeAsNotFound($repo, 'unreadable', $this->now - 86_300);
        $repo->connection()->execute('UPDATE openreceive_payments SET checkout_data = ? WHERE payment_hash = ?', ['{not json', $unreadable]);

        self::assertSame(1, $repo->requeueAbsenceClosures($this->now));
        self::assertTrue($repo->absenceClosuresRequeued());
        self::assertSame('pending', $repo->findByPaymentHash($readable)->status);
        self::assertSame([['status' => 'expired', 'status_reason' => 'not_found_after_expiry']],
            $repo->connection()->query('SELECT status, status_reason FROM openreceive_payments WHERE payment_hash = ?', [$unreadable]));
    }

    /** Closes an attempt the way a pre-0.6.10 pass did when its window left the payment out. */
    private function closeAsNotFound(SqlPaymentRepository $repo, string $name, int $createdAt, string $source = 'wallet', string $reason = 'not_found_after_expiry'): string
    {
        $hash = self::hash($name);
        $repo->commitAttempt($name, $hash, [...self::checkout($name, $hash, $createdAt, $createdAt + 600), 'created_at_source' => $source]);
        $repo->recordReconciliation($hash, 'expired', $createdAt + 1_600, $reason);
        return $hash;
    }

    /**
     * Issue #210: an attempt closed as not found while its payment sat in the
     * wallet is asked about again, once per database, when the engine upgrades.
     */
    #[DataProvider('dialects')]
    public function testAttemptsClosedAsNotFoundAreRescannedOnce(string $dialect): void
    {
        $this->now = 10_000_000;
        $recent = $this->now - 86_400;
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $paid = $this->closeAsNotFound($repo, 'paid-late', $recent);
        $unpaid = $this->closeAsNotFound($repo, 'never-paid', $recent + 5);
        $hostTimed = $this->closeAsNotFound($repo, 'host-timed', $recent + 10, 'host');
        $walletSaidExpired = $this->closeAsNotFound($repo, 'wallet-said-expired', $recent + 15, 'wallet', 'wallet_reported_expired');
        $tooOld = $this->closeAsNotFound($repo, 'too-old', $this->now - SqlPaymentRepository::ABSENCE_REQUEUE_LOOKBACK_SECONDS - 1);
        self::assertFalse($repo->absenceClosuresRequeued());

        $calls = 0;
        // The payment landed 75 seconds after the invoice was made; the wallet lists it by that time.
        $row = [...self::paid($paid), 'created_at' => $recent, 'settled_at' => $recent + 75];
        $list = static function (array $request) use ($row, &$calls): array {
            $calls++;
            $inside = !isset($request['unpaid']) && $request['from'] <= $row['settled_at'] && $row['settled_at'] <= ($request['until'] ?? PHP_INT_MAX);
            return ['transactions' => array_slice($inside ? [$row] : [], $request['offset'], 20)];
        };
        $logger = new class () extends AbstractLogger {
            /** @var list<string> */
            public array $lines = [];
            public function log($level, string|\Stringable $message, array $context = []): void { $this->lines[] = (string) $message; }
        };
        $this->reconciler($repo, $list, null, Reconciler::RECONCILE_SCAN_TIMEOUT_SECONDS, $logger)->reconcile();

        self::assertTrue($repo->absenceClosuresRequeued());
        self::assertSame(1, $this->fulfilled, 'the late payment is fulfilled once');
        self::assertSame(['settled', $recent + 75], [$repo->findByPaymentHash($paid)->status, $repo->findByPaymentHash($paid)->paidAt]);
        self::assertSame(['expired', 'not_found_after_expiry'], [$repo->findByPaymentHash($unpaid)->status, $repo->findByPaymentHash($unpaid)->statusReason], 'an unpaid attempt closes again');
        foreach ([$hostTimed => 'not_found_after_expiry', $walletSaidExpired => 'wallet_reported_expired', $tooOld => 'not_found_after_expiry'] as $hash => $reason) {
            $stored = $repo->findByPaymentHash($hash);
            self::assertSame(['expired', $reason], [$stored->status, $stored->statusReason], 'left as it was');
        }
        self::assertCount(1, array_filter($logger->lines, static fn (string $line): bool => str_contains($line, 'payment.reconcile.requeued: 2 attempts')));

        // Once per database: nothing is pending, so later passes ask the wallet nothing.
        $before = $calls;
        $this->now += 60;
        self::assertSame(['reason' => 'no_pending'], $this->reconciler($repo, $list)->gatedReconcile());
        self::assertSame(0, $repo->requeueAbsenceClosures($this->now));
        self::assertSame($before, $calls);
        self::assertSame('expired', $repo->findByPaymentHash($unpaid)->status);
        self::assertSame(1, $this->fulfilled);
    }

    #[DataProvider('dialects')]
    public function testRescanRepairTakesTheNewestAttemptsAndMarksAnEmptyLedgerDone(string $dialect): void
    {
        $this->now = 10_000_000;
        $empty = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $asked = 0;
        $silent = static function () use (&$asked): array { $asked++; return ['transactions' => []]; };
        self::assertSame(['reason' => 'no_pending'], $this->reconciler($empty, $silent)->gatedReconcile());
        self::assertTrue($empty->absenceClosuresRequeued(), 'a ledger with nothing to repair is marked done by its first pass');
        self::assertSame(0, $asked);
        self::assertNotNull($empty->claimReconcileGate($this->now, 60), 'the repair leaves the scan gate alone');

        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $limit = SqlPaymentRepository::ABSENCE_REQUEUE_LIMIT;
        $hashes = [];
        for ($i = 0; $i < $limit + 2; $i++) {
            $hashes[] = $this->closeAsNotFound($repo, "closed-{$i}", $this->now - 86_400 + $i);
        }
        self::assertSame($limit, $repo->requeueAbsenceClosures($this->now));
        $statuses = array_map(static fn (string $hash): string => $repo->findByPaymentHash($hash)->status, $hashes);
        self::assertSame(['expired', 'expired', ...array_fill(0, $limit, 'pending')], $statuses, 'the newest are taken');
        self::assertSame('requeued_for_rescan', $repo->findByPaymentHash($hashes[2])->statusReason);
        self::assertSame(0, $repo->requeueAbsenceClosures($this->now), 'never twice');
    }

    #[DataProvider('dialects')]
    public function testSnapshotExpiryAndMalformedSnapshots(string $dialect): void
    {
        foreach (self::vector('attempt-reconciliation')['snapshot_cases'] as $case) {
            $this->now = $case['observed_at'];
            $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
            $hash = self::hash($case['name']);
            $this->seed($repo, $hash, expiry: $case['wallet_expires_at'], swap: self::swapData('USDT_TRON', $case['instruction_expires_at']));
            self::assertSame($case['instruction_expires_at'], $repo->findByPaymentHash($hash)->expiresAt);
            self::assertSame($case['wallet_expires_at'], $repo->findPendingAttempt($hash)['expires_at']);
            $this->reconciler($repo, static fn (): array => ['transactions' => []])->reconcile();
            self::assertSame($case['expected']['status'] ?? 'pending', $repo->findByPaymentHash($hash)->status, $case['name']);
            $repo->connection()->execute("UPDATE openreceive_payments SET status = 'pending', checkout_data = ? WHERE payment_hash = ?", ['{"provider_token":"test-private"}', $hash]);
            try {
                $repo->findPendingAttempt($hash);
                self::fail('missing wallet expiry silently accepted');
            } catch (\RuntimeException $e) {
                self::assertStringContainsString('checkout_data', $e->getMessage());
                self::assertStringNotContainsString('test-private', $e->getMessage());
            }
        }
    }

    #[DataProvider('dialects')]
    public function testPositiveEvidenceSurvivesLaterPageFailureAndHookRollback(string $dialect): void
    {
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $paid = self::hash('paid'); $pending = self::hash('pending');
        $this->seed($repo, $paid); $this->seed($repo, $pending);
        $page = static function (array $request) use ($paid): array {
            if ($request['offset'] > 0) throw new \RuntimeException('synthetic later page failure');
            return ['transactions' => [self::paid($paid)]];
        };
        $reconciler = $this->reconciler($repo, $page);
        self::assertCount(1, $reconciler->reconcile());
        self::assertSame('settled', $repo->findByPaymentHash($paid)->status);
        self::assertSame('pending', $repo->findByPaymentHash($pending)->status);
        self::assertSame(1, $this->fulfilled);
        $this->now += 12;
        $this->reconciler($repo, static fn (array $request): array => ['transactions' => $request['offset'] === 0 ? [self::paid($pending)] : []],
            static function (): void { throw new \RuntimeException('synthetic callback failure'); })->reconcile();
        self::assertSame('pending', $repo->findByPaymentHash($pending)->status);
    }

    #[DataProvider('dialects')]
    public function testFailedFulfillmentPastGraceCannotBecomeAbsenceAndDoesNotBlockSibling(string $dialect): void
    {
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $failed = self::hash('failed-delivery'); $paid = self::hash('other-paid'); $unpaid = self::hash('unpaid');
        foreach ([$failed, $paid, $unpaid] as $hash) $this->seed($repo, $hash);
        $this->now = 4000;
        $list = static fn (array $request): array => ['transactions' => $request['offset'] === 0 && !($request['unpaid'] ?? false) ? [self::paid($failed), self::paid($paid)] : []];
        $delivered = [];
        $fail = true;
        $fulfill = static function (\OpenReceive\PaymentSettlement $event) use ($failed, &$fail, &$delivered): void {
            if ($fail && $event->paymentHash === $failed) throw new \RuntimeException('synthetic fulfillment rollback');
            $delivered[] = $event->paymentHash;
        };
        $checks = $this->reconciler($repo, $list, $fulfill)->reconcile();
        self::assertSame('pending', $repo->findByPaymentHash($failed)->status);
        self::assertSame('settled', $repo->findByPaymentHash($paid)->status);
        self::assertSame('expired', $repo->findByPaymentHash($unpaid)->status);
        self::assertNotContains($failed, array_column($checks, 'payment_hash'));
        self::assertSame([$paid], $delivered);
        $fail = false; $this->now += 12;
        $this->reconciler($repo, $list, $fulfill)->reconcile();
        $this->now += 12;
        $this->reconciler($repo, $list, $fulfill)->reconcile();
        self::assertSame('settled', $repo->findByPaymentHash($failed)->status);
        self::assertSame([$paid, $failed], $delivered);
    }

    #[DataProvider('dialects')]
    public function testUnknownCreationProvenanceAndExpiredLeaseAreConservative(string $dialect): void
    {
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $hash = self::hash('clock-skew'); $this->seed($repo, $hash, source: 'host');
        $list = function (array $request) use ($hash): array {
            self::assertSame(0, $request['from']); self::assertArrayNotHasKey('until', $request);
            $this->now += 11;
            return ['transactions' => [self::paid($hash)]];
        };
        self::assertSame([], $this->reconciler($repo, $list)->reconcile());
        self::assertSame('pending', $repo->findByPaymentHash($hash)->status, 'a stale lease cannot commit or publish evidence');
        $this->now += 12;
        $this->reconciler($repo, static fn (): array => ['transactions' => [self::paid($hash)]])->reconcile();
        self::assertSame('settled', $repo->findByPaymentHash($hash)->status);
    }

    #[DataProvider('dialects')]
    public function testExplicitAttentionReviewAndEarlyClosureRepairPreserveHistory(string $dialect): void
    {
        $repo = new SqlPaymentRepository(self::freshDatabase($dialect), fn (): int => $this->now);
        $hash = self::hash('attention'); $this->seed($repo, $hash);
        $this->now = 3700;
        $reconciler = $this->reconciler($repo, static fn (array $request): array => ['transactions' => $request['offset'] === 0 ? [['payment_hash' => $hash, 'state' => 'accepted']] : []]);
        $reconciler->reconcile();
        self::assertSame('attention', $repo->findByPaymentHash($hash)->status);
        $finality = $this->reconciler($repo, static fn (): array => ['transactions' => [self::paid($hash)]]);
        self::assertFalse($finality->settleFromNotification(['notification' => self::paid($hash)]));
        self::assertSame([], $finality->reconcile());
        $report = $repo->maintenanceCandidates(limit: 1);
        self::assertSame(1, $report['scanned']);
        $candidate = $report['candidates'][0];
        self::assertSame('operator_attention', $candidate['reason']);
        self::assertTrue($repo->requeueReviewedAttempt($candidate, 'ticket-1'));
        self::assertFalse($repo->requeueReviewedAttempt($candidate, 'ticket-1'));
        self::assertSame(0, $this->fulfilled, 'requeue grants nothing');
        $this->now += 12;
        $finality->reconcile();
        self::assertSame('settled', $repo->findByPaymentHash($hash)->status);
        self::assertSame(1, $this->fulfilled);
        self::assertFalse($repo->requeueReviewedAttempt($candidate, 'ticket-2'));
        $early = self::hash('early');
        $this->seed($repo, $early, swap: self::swapData('USDT_TRON', 1600));
        $repo->recordReconciliation($early, 'expired', 2500, 'not_found_after_expiry');
        $candidate = $repo->maintenanceCandidates()['candidates'][0];
        self::assertSame('early_deposit_deadline_closure', $candidate['reason']);
        self::assertTrue($repo->requeueReviewedAttempt($candidate, 'early-review'));
        $repo->recordReconciliation($early, 'attention', $this->now, 'unsettled_after_expiry');
        $new = $repo->maintenanceCandidates()['candidates'][0];
        self::assertFalse($repo->requeueReviewedAttempt($new, 'early-review'), 'same decision never replays after a second attention');
        $key = $dialect === 'mysql' ? '`key`' : 'key';
        $audit = $repo->connection()->query("SELECT value FROM openreceive_meta WHERE {$key} LIKE 'repair:%'");
        self::assertCount(2, $audit);
        self::assertStringNotContainsString('provider_token', json_encode($audit));
    }

    public function testSecretRedactionMatchesTheSharedFixture(): void
    {
        foreach (self::vector('secret-redaction')['vectors'] as $vector) {
            self::assertSameRecord($vector['expected'], Errors::sanitizeValue($vector['input']), $vector['name']);
        }
    }
}
