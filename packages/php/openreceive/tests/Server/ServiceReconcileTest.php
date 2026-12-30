<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Server;

use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Server\ReconcileScan;
use OpenReceive\Server\Service;
use OpenReceive\Tests\VectorSupport;
use OpenReceive\Tests\Vectors\WalletScanTruncationTest;
use PHPUnit\Framework\TestCase;

/** The production reconcile pass against the wallet-scan-truncation vectors (the crosslang harness's reading). */
final class ServiceReconcileTest extends TestCase
{
    use VectorSupport;

    /** @param callable(array<string, mixed>): array<string, mixed> $list */
    private static function wallet(callable $list): ReceiveNwcClient
    {
        return new class ($list) implements ReceiveNwcClient {
            /** @var callable(array<string, mixed>): array<string, mixed> */
            private $list;

            public function __construct(callable $list)
            {
                $this->list = $list;
            }

            public function makeInvoice(array $request): array
            {
                throw new \LogicException('not minted here');
            }

            public function listTransactions(array $request): array
            {
                return ($this->list)($request);
            }

            public function preflight(): array
            {
                return ['methods' => ['make_invoice', 'list_transactions'], 'encryption' => ['nip04']];
            }

            public function subscribeNotifications(callable $handler, ?callable $onIdle = null): void
            {
            }
        };
    }

    public function testATruncatedPassOmitsUndecidedHashesInsteadOfClosingThem(): void
    {
        $family = self::vector('wallet-scan-truncation');
        foreach ($family['cases'] as $case) {
            $service = new Service(self::wallet(WalletScanTruncationTest::walletFor($case['wallet'])), false, [], ['USD'], static fn (): int => $case['clock']);
            $input = ['attempts' => $case['attempts']];
            if (isset($case['max_pages'])) {
                $input['max_pages'] = $case['max_pages'];
            }
            $results = $service->reconcilePayments($input);
            $byHash = [];
            foreach ($results as $row) {
                $byHash[$row['payment_hash']] = $row['status'];
            }
            foreach ($case['expected']['results'] as $row) {
                self::assertSame($row['status'], $byHash[$row['payment_hash']] ?? null, "{$case['name']} {$row['payment_hash']}");
            }
            foreach ($case['expected']['omitted'] as $hash) {
                self::assertArrayNotHasKey($hash, $byHash, "{$case['name']} {$hash} must be omitted");
            }
            self::assertCount(count($case['expected']['results']), $results, "{$case['name']} result count");
        }
    }

    public function testADeadlineCutWalkEndsTruncated(): void
    {
        $pages = 0;
        $wallet = self::wallet(static function () use (&$pages): array {
            $pages++;
            return ['transactions' => WalletScanTruncationTest::buildPages([['filler_rows' => 20]])[0]];
        });
        $service = new Service($wallet, false, [], ['USD'], static fn (): int => 2000);
        $results = $service->reconcilePayments([
            'attempts' => [['payment_hash' => str_repeat('2', 64), 'created_at' => 1000]],
            'deadline' => hrtime(true) / 1e9 - 1,
        ]);
        self::assertSame([], $results, 'a deadline-cut walk proves nothing');
        self::assertLessThanOrEqual(4, $pages, 'the walk replays the previous page and stops instead of paging to the cap');
    }

    /**
     * The walk ends by the wallet's clock, never by this host's (the Go engine's
     * TestWalkEndsByTheWalletsClock): where its last attempt may be closed when
     * the wallet timed every attempt, and nowhere when the host timed one.
     */
    public function testTheWalkEndsByTheWalletsClock(): void
    {
        $hash = str_repeat('0', 62) . 'aa';
        $createdAt = 10_000; // by the wallet's clock, three minutes ahead of the host's
        $paidAt = $createdAt + 20;
        $hostNow = $createdAt - 180 + 30;
        $asked = [];
        // The wallet lists a payment at the time it was paid, as Alby Hub does.
        $wallet = self::wallet(static function (array $request) use (&$asked, $hash, $createdAt, $paidAt): array {
            $asked[] = $request;
            $listed = $request['offset'] === 0 && $request['from'] <= $paidAt && (!isset($request['until']) || $paidAt <= $request['until']);
            return ['transactions' => $listed ? [['type' => 'incoming', 'payment_hash' => $hash, 'amount_msats' => 1000, 'created_at' => $createdAt, 'settled_at' => $paidAt]] : []];
        });
        $service = new Service($wallet, false, [], ['USD'], static fn (): int => $hostNow);

        $timed = ['payment_hash' => $hash, 'created_at' => $createdAt, 'expires_at' => $createdAt + 600, 'created_at_source' => 'wallet'];
        $checks = $service->reconcilePayments(['attempts' => [$timed]]);
        self::assertSame(['settled'], array_column($checks, 'status'), "a payment the wallet lists after the host's time");
        self::assertSame($createdAt - 60, $asked[0]['from']);
        self::assertSame($createdAt + 600 + \OpenReceive\Payments\Reconciliation::EXPIRY_GRACE_SECONDS, $asked[0]['until']);

        // An invoice the host timed has no end the wallet gave: the walk has none.
        $asked = [];
        $hosted = ['payment_hash' => $hash, 'created_at' => $hostNow - 30, 'expires_at' => $hostNow + 570, 'created_at_source' => 'host'];
        $checks = $service->reconcilePayments(['attempts' => [$hosted]]);
        self::assertSame(['settled'], array_column($checks, 'status'));
        self::assertArrayNotHasKey('until', $asked[0]);
        // So has one that names no source and no expiry, as payments/check passes it.
        $asked = [];
        $service->reconcilePayments(['attempts' => [['payment_hash' => $hash, 'created_at' => $hostNow - 30]]]);
        self::assertArrayNotHasKey('until', $asked[0]);
        // A caller's own end is still the end.
        $asked = [];
        $service->reconcilePayments(['attempts' => [$timed], 'until' => $createdAt + 5]);
        self::assertSame($createdAt + 5, $asked[0]['until']);
    }

    /** @param list<string> $lines */
    private static function lineLogger(array &$lines): \Psr\Log\LoggerInterface
    {
        return new class ($lines) extends \Psr\Log\AbstractLogger {
            /** @param list<string> $lines */
            public function __construct(private array &$lines)
            {
            }

            public function log($level, string|\Stringable $message, array $context = []): void
            {
                $this->lines[] = "{$level}: {$message}";
            }
        };
    }

    /** @param callable(): int $clock */
    private static function ledger(callable $clock): \OpenReceive\Storage\SqlPaymentRepository
    {
        $db = new \OpenReceive\Storage\PdoConnection(new \PDO('sqlite::memory:'));
        \OpenReceive\Storage\PaymentsSchema::migrate($db);
        return new \OpenReceive\Storage\SqlPaymentRepository($db, $clock);
    }

    /** @return array<string, mixed> */
    private static function checkout(string $reference, string $hash, int $createdAt): array
    {
        return ['reference' => $reference, 'payment_hash' => $hash, 'bolt11' => 'lnbc-test', 'amount_msats' => 21_000,
            'created_at' => $createdAt, 'created_at_source' => 'wallet', 'expires_at' => $createdAt + 600, 'fiat_quote' => null];
    }

    /**
     * One pending row that cannot be read must not stop the pass from finding
     * the payments of the others. It is passed over and named in the engine's
     * own log (the reconciler hands its logger to the repository).
     */
    public function testAPassFindsAPaymentBesideAnUnreadablePendingRow(): void
    {
        $now = 1_700_000_100;
        $clock = static fn (): int => $now;
        $repository = self::ledger($clock);
        $broken = str_repeat('b', 64);
        $paid = str_repeat('c', 64);
        $repository->commitAttempt('order-broken', $broken, self::checkout('order-broken', $broken, 1_700_000_000));
        $repository->commitAttempt('order-paid', $paid, self::checkout('order-paid', $paid, 1_700_000_010));
        $repository->connection()->execute('UPDATE openreceive_payments SET checkout_data = ? WHERE payment_hash = ?', ['{truncated', $broken]);
        $wallet = self::wallet(static fn (array $request): array => ['transactions' => $request['offset'] === 0 && !isset($request['unpaid'])
            ? [self::row($paid, 'settled', 1_700_000_010, ['settled_at' => 1_700_000_050, 'preimage' => str_repeat('00', 32)])] : []]);
        $lines = [];
        $settled = [];
        $reconciler = new \OpenReceive\Server\Reconciler(
            new Service($wallet, false, [], ['USD'], $clock),
            $repository,
            static function (array $event) use ($repository, &$settled): void {
                $repository->markPaidOnce($event['payment_hash'], $event['paid_at'], $event['details'], static function () use (&$settled, $event): void {
                    $settled[] = $event['payment_hash'];
                });
            },
            true,
            self::lineLogger($lines),
            $clock,
        );

        $pass = $reconciler->gatedReconcile();

        self::assertSame('ran', $pass['reason'], implode("\n", $lines));
        self::assertSame([$paid], $settled, 'the other order is paid');
        self::assertSame('pending', $repository->connection()->query('SELECT status FROM openreceive_payments WHERE payment_hash = ?', [$broken])[0]['status']);
        $unreadable = array_values(array_filter($lines, static fn (string $line): bool => str_contains($line, 'payment.reconcile.unreadable_row')));
        self::assertNotSame([], $unreadable);
        self::assertStringContainsString($broken, $unreadable[0]);
    }

    /**
     * The gate's lease outlasts the longest pass. A pass may run for the whole
     * scan timeout (9 s), and the gate counts whole seconds, so its last
     * checkpoint can come ten seconds after its claim: with a 10 s lease that
     * checkpoint found the lease over and what the pass had found was dropped.
     */
    public function testAPassThatUsedItsWholeTimeStillRecordsWhatItFound(): void
    {
        $now = 1_700_000_100;
        $clock = static function () use (&$now): int {
            return $now;
        };
        $repository = self::ledger($clock);
        $hash = str_repeat('d', 64);
        $repository->commitAttempt('order-slow', $hash, self::checkout('order-slow', $hash, 1_700_000_000));
        $calls = 0;
        // The first page takes the whole scan timeout and the second it was claimed in.
        $wallet = self::wallet(static function () use (&$now, &$calls): array {
            if ($calls++ === 0) {
                $now += 10;
            }
            return ['transactions' => []];
        });
        $lines = [];
        $reconciler = new \OpenReceive\Server\Reconciler(new Service($wallet, false, [], ['USD'], $clock), $repository, static function (): void {
        }, true, self::lineLogger($lines), $clock);

        $pass = $reconciler->gatedReconcile();

        self::assertSame('ran', $pass['reason'], implode("\n", $lines));
        self::assertSame([$hash], array_column($pass['checks'] ?? [], 'payment_hash'), 'the last checkpoint is still inside the lease');
        // The pass also released the gate: the next one waits for the interval, not for a lease.
        $gate = json_decode((string) $repository->connection()->query("SELECT value FROM openreceive_meta WHERE key = 'transaction_scan_gate'")[0]['value'], true);
        self::assertSame(0, $gate['lease_until']);
        self::assertSame($now, $gate['finished_at']);
    }

    public function testANegativeOverlapIsRefused(): void
    {
        $service = new Service(self::wallet(static fn (): array => ['transactions' => []]), false, []);
        $this->expectException(\InvalidArgumentException::class);
        $service->reconcilePayments(['attempts' => [['payment_hash' => str_repeat('1', 64), 'created_at' => 1]], 'overlap_seconds' => -1]);
    }

    /**
     * A scan commits a payment the moment it sees one, and nothing else: a failed
     * or expired invoice closes only when the scan completes (fix 3e7782fd). The
     * bug zoo undid that here and no PHP test failed; this one does.
     */
    public function testOnlyASettledInvoiceCommitsBeforeTheScanCompletes(): void
    {
        $createdAt = 1_700_000_000;
        $settled = str_repeat('a', 64);
        $expired = str_repeat('b', 64);
        $failed = str_repeat('c', 64);
        $row = static fn (string $hash, string $state, array $extra = []): array => [
            'type' => 'incoming',
            'payment_hash' => $hash,
            'amount' => 21_000,
            'created_at' => $createdAt,
            'state' => $state,
        ] + $extra;
        $page = [
            $row($settled, 'settled', ['settled_at' => $createdAt + 30, 'preimage' => str_repeat('00', 32)]),
            $row($expired, 'expired'),
            $row($failed, 'failed'),
        ];
        $service = new Service(
            self::wallet(static fn (array $request): array => ['transactions' => $request['offset'] === 0 ? $page : []]),
            false,
            [],
        );
        $window = ReconcileScan::newWindow(
            array_map(static fn (string $hash): array => ['payment_hash' => $hash, 'created_at' => $createdAt], [$settled, $expired, $failed]),
            $createdAt + 3_600,
            60,
        );
        $committed = [];

        $checks = ReconcileScan::slice($service, $window, 1, hrtime(true) / 1e9 + 30, static function (array $checked) use (&$committed): bool {
            $committed[] = $checked['payment_hash'];
            return true;
        });

        self::assertSame([$settled], $committed, 'only a payment commits before the scan completes');
        self::assertNotEmpty($checks);
    }

    /** @param array<string, mixed> $extra @return array<string, mixed> */
    private static function row(string $hash, string $state, int $createdAt, array $extra = []): array
    {
        return ['type' => 'incoming', 'payment_hash' => $hash, 'amount' => 21_000, 'created_at' => $createdAt, 'state' => $state] + $extra;
    }

    /**
     * A row the normalizer skipped may be the paid attempt: absence is then
     * unproven, so the sweep closes nothing by absence. A skipped row whose
     * readable hash names none of the attempts is harmless.
     */
    public function testASkippedRowThatCouldBeAnAttemptBlocksClosingByAbsence(): void
    {
        $createdAt = 1_700_000_000;
        $paid = str_repeat('a', 64);
        $pending = str_repeat('b', 64);
        $other = str_repeat('e', 64);
        $sweep = static function (array $skipped) use ($createdAt, $paid, $pending): array {
            $page = [...$skipped, self::row($pending, 'pending', $createdAt)];
            $service = new Service(self::wallet(static fn (array $request): array => ['transactions' => $request['offset'] === 0 && !isset($request['unpaid']) ? $page : []]), false, []);
            $window = ReconcileScan::newWindow(
                array_map(static fn (string $hash): array => ['payment_hash' => $hash, 'created_at' => $createdAt], [$paid, $pending]),
                $createdAt + 3_600,
                60,
            );
            $slice = ReconcileScan::slice($service, $window, 10, hrtime(true) / 1e9 + 30, static fn (): bool => true);
            self::assertTrue($slice['complete']);
            return array_column($slice['checks'], 'status', 'payment_hash');
        };
        // The paid attempt's own row, unreadable as a transaction: its hash still reads.
        $broken = static fn (string $hash): array => ['type' => 'incoming', 'payment_hash' => $hash, 'amount' => 'twenty-one', 'state' => 'settled'];

        self::assertSame([], $sweep([$broken($paid)]), 'a skipped row naming an attempt closes nothing by absence');
        self::assertSame([], $sweep([['type' => 'incoming', 'amount' => 'twenty-one']]), 'a skipped row with no readable hash closes nothing by absence');
        self::assertSame([$paid => 'not_found', $pending => 'pending'], $sweep([$broken($other)]), 'a skipped row naming no attempt is ignored');
    }

    /** The storage-agnostic walk follows the same rule: an unproven hash is omitted, never not_found. */
    public function testTheServiceWalkNeverReportsNotFoundPastASkippedAttemptRow(): void
    {
        $paid = str_repeat('a', 64);
        $page = [
            ['type' => 'incoming', 'payment_hash' => $paid, 'amount' => 'twenty-one', 'state' => 'settled'],
            self::row(str_repeat('e', 64), 'settled', 1000, ['settled_at' => 1100]),
        ];
        $service = new Service(self::wallet(static fn (array $request): array => ['transactions' => $request['offset'] === 0 ? $page : []]), false, [], ['USD'], static fn (): int => 2000);
        self::assertSame([], $service->reconcilePayments(['attempts' => [['payment_hash' => $paid, 'created_at' => 1000]]]));
    }

    /**
     * A payment whose settlement the hook did not record must be read again by
     * the window's next slice, not skipped until the window wraps.
     */
    public function testAnUnrecordedPaymentIsReadAgainByTheNextSlice(): void
    {
        $createdAt = 1_700_000_000;
        $paid = str_repeat('a', 64);
        $filler = static fn (int $i): array => self::row(sprintf('%064x', 0xf000 + $i), 'settled', $createdAt, ['settled_at' => $createdAt + 1]);
        $pages = [
            [self::row($paid, 'settled', $createdAt, ['settled_at' => $createdAt + 30]), ...array_map($filler, range(1, 19))],
            array_map($filler, range(20, 39)),
        ];
        $service = new Service(self::wallet(static fn (array $request): array => [
            'transactions' => isset($request['unpaid']) ? [] : ($pages[intdiv($request['offset'], 20)] ?? []),
        ]), false, []);
        $window = ReconcileScan::newWindow([['payment_hash' => $paid, 'created_at' => $createdAt], ['payment_hash' => str_repeat('b', 64), 'created_at' => $createdAt]], $createdAt + 60, 60);
        $deliveries = 0;
        $first = ReconcileScan::slice($service, $window, 1, hrtime(true) / 1e9 + 30, static function () use (&$deliveries): bool {
            $deliveries++;
            return false; // the host's onPaid failed
        });
        self::assertSame([], $first['checks']);
        self::assertArrayNotHasKey($paid, $window['observations'], 'an unrecorded payment is not kept as settled in the durable window');
        // The next slice resumes on the overlap page, which holds the payment again.
        $second = ReconcileScan::slice($service, $window, 2, hrtime(true) / 1e9 + 30, static function () use (&$deliveries): bool {
            $deliveries++;
            return true;
        });
        self::assertSame(2, $deliveries, 'the next slice delivers it again');
        self::assertSame(['settled'], array_column($second['checks'], 'status'));
    }
}
