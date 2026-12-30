<?php

declare(strict_types=1);

namespace OpenReceive\Server;

use OpenReceive\Nwc\WalletUnavailableError;
use OpenReceive\Payments\Reconciliation;
use OpenReceive\Server\Errors\WalletFailureError;
use OpenReceive\Settlement\Settlement;

/** Durable bounded wallet slices; checkpoints never contain wallet payloads or credentials. */
final class ReconcileScan
{
    public static function newWindow(array $attempts, int $now, int $overlap): array
    {
        if ($attempts === []) throw new \InvalidArgumentException('A reconciliation window requires pending attempts.');
        $timestamps = array_column($attempts, 'created_at');
        if ($timestamps === []) throw new \InvalidArgumentException('A reconciliation window requires creation timestamps.');
        $trusted = count(array_filter($attempts, static fn (array $attempt): bool => ($attempt['created_at_source'] ?? 'host') !== 'wallet')) === 0;
        return ['attempts' => $attempts,
            'from' => $trusted ? max(0, min($timestamps) - $overlap) : 0,
            'until' => self::until($attempts),
            'view' => 'default', 'offset' => 0, 'anchor_offset' => null, 'fingerprint' => null,
            'started_at' => $now, 'absence_safe' => true, 'observations' => []];
    }

    /**
     * Where a window ends, from its attempts alone. A wallet-timed window ends
     * where its last attempt may be closed: the wallet's own expiry plus the
     * grace. A wallet may list a paid invoice by the time it was paid, not the
     * time it was made (Alby Hub applies `from`/`until` to the row's last
     * update), and the engine promises nothing for a payment that lands after
     * the attempt may be closed. An end 60 seconds after creation left out
     * every later payment (issue #210). A host-timed attempt, or one without
     * an expiry, leaves the window open-ended.
     */
    public static function until(array $attempts): ?int
    {
        $expiries = [];
        foreach ($attempts as $attempt) {
            if (($attempt['created_at_source'] ?? 'host') !== 'wallet' || !is_int($attempt['expires_at'] ?? null)) return null;
            $expiries[] = $attempt['expires_at'];
        }
        return $expiries === [] ? null : max($expiries) + Reconciliation::EXPIRY_GRACE_SECONDS;
    }

    /** @return array{checks: list<array<string, mixed>>, complete: bool, stalled: bool} */
    public static function slice(Service $service, array &$window, int $maxPages, float $deadline, ?callable $onPositive = null): array
    {
        // The end is never read from a saved window: one queued by 0.6.9 or
        // earlier still carries the end 60 seconds after creation.
        $window['until'] = self::until($window['attempts']);
        $results = [];
        /** @var array<string, true> $finalSeen hashes this slice read as settled, expired or failed */
        $finalSeen = [];
        $expected = array_fill_keys(array_column($window['attempts'], 'payment_hash'), true);
        $used = 0;
        $resumed = $window['offset'] > 0 || $window['view'] !== 'default';
        // Offset membership can move between passes. Stable boundaries alone
        // cannot prove that unseen earlier entries did not change.
        if ($resumed) $window['absence_safe'] = false;
        $anchor = $resumed ? $window['anchor_offset'] : null;
        $previous = $window['fingerprint'];
        $replayingAnchor = $anchor !== null;
        // The last answered page was the overlap re-read. A slice that ends here
        // spends the overlap, so the next slice reads the unseen page first: a
        // wallet answering one page per slice still advances. The fingerprint
        // stays, to catch a wallet that ignores offset.
        $overlapOnly = false;
        while ($used < $maxPages && hrtime(true) / 1e9 < $deadline) {
            $offset = $replayingAnchor ? $anchor : $window['offset'];
            $request = ['type' => 'incoming', 'limit' => 20, 'offset' => $offset, 'from' => $window['from']];
            if ($window['until'] !== null) $request['until'] = $window['until'];
            if ($window['view'] === 'inclusive') $request['unpaid'] = true;
            // Monotonic clock first: the client's wall-clock deadline never falls before this one.
            $remaining = max(0, $deadline - hrtime(true) / 1e9);
            $request['_deadline'] = microtime(true) + $remaining;
            try {
                $page = $service->reconciliationPage($request);
            } catch (WalletFailureError | WalletUnavailableError $e) {
                // The client cuts the in-flight page at this deadline. That ends the
                // slice like a page answered late: the completed pages keep their
                // progress. Failing the pass would drop the resume offset, and a
                // wallet too slow to finish the walk in one slice would then re-walk
                // the same first pages on every pass. A cut first page made no
                // progress and still fails the pass, so a silent wallet stays visible.
                if (hrtime(true) / 1e9 < $deadline || $used === 0) throw $e;
                return self::continued($window, $results, $overlapOnly);
            }
            if (hrtime(true) / 1e9 >= $deadline) return self::continued($window, $results, $overlapOnly);
            $used++;
            $overlapOnly = false;
            $rows = $page['transactions'];
            $skippedRows = $page['skipped_rows'] ?? 0;
            $physical = count($rows) + $skippedRows;
            // A row the normalizer skipped could be a paid attempt this walk then
            // never sees. Only a skipped row whose readable hash names none of the
            // attempts being checked is harmless; any other leaves absence unproven,
            // so this sweep closes nothing by absence (it still settles what it read).
            $skippedHashes = $page['skipped_payment_hashes'] ?? [];
            if ($skippedRows > count($skippedHashes) || array_intersect_key($expected, array_flip($skippedHashes)) !== []) {
                $window['absence_safe'] = false;
            }
            $fingerprint = hash('sha256', json_encode(array_column($rows, 'payment_hash'), JSON_THROW_ON_ERROR));
            foreach ($rows as $row) {
                $hash = $row['payment_hash'] ?? null;
                if (!isset($expected[$hash]) || !in_array($row['type'] ?? null, [null, 'incoming'], true)) continue;
                $status = Settlement::status($row);
                if (in_array($status, ['settled', 'expired', 'failed'], true)) {
                    // A replayed sparse row must never erase positive finality.
                    if (($results[$hash]['status'] ?? null) === 'settled') continue;
                    // Finality is never kept in the durable window (the JS scan's
                    // rule): a payment whose settlement was not recorded is read
                    // again by the next slice instead of being skipped until the
                    // window wraps. Within this sweep it still blocks absence.
                    unset($window['observations'][$hash]);
                    $finalSeen[$hash] = true;
                    $checked = $service->paymentResult($hash, $row);
                    // Commit a payment while this page is available: a later page
                    // failure cannot erase authenticated wallet evidence. A wallet-reported
                    // failure or expiry closes nothing until this scan completes.
                    if ($status === 'settled' && $onPositive !== null && !$onPositive($checked)) continue;
                    $results[$hash] = $checked;
                } elseif (!isset($finalSeen[$hash])) {
                    $window['observations'][$hash] = ['status' => $status, 'transaction_state' => $row['transaction_state'] ?? null];
                }
            }
            if ($replayingAnchor) {
                $replayingAnchor = false;
                $window['offset'] = $offset + $physical;
                $previous = $fingerprint;
                if ($physical > 0) {
                    $window['anchor_offset'] = $offset;
                    $window['fingerprint'] = $fingerprint;
                    $overlapOnly = true;
                    continue;
                }
            }
            if ($physical === 0) {
                if ($window['view'] === 'default') {
                    $window['view'] = 'inclusive';
                    $window['offset'] = 0;
                    $window['anchor_offset'] = null;
                    $window['fingerprint'] = null;
                    $previous = null;
                    continue;
                }
                return self::complete($window, $expected, $results, $finalSeen);
            }
            if ($fingerprint === $previous) return ['checks' => array_values($results), 'complete' => false, 'stalled' => true];
            $window['anchor_offset'] = $offset;
            $window['fingerprint'] = $fingerprint;
            $window['offset'] = $offset + $physical;
            $previous = $fingerprint;
            // Every expected hash has been seen, pending ones too: a wallet lists
            // each invoice once, so later pages cannot change what this walk found.
            if (array_diff_key($expected, $window['observations'], $finalSeen) === []) return self::complete($window, $expected, $results, $finalSeen);
        }
        return self::continued($window, $results, $overlapOnly);
    }

    /**
     * A fresh sweep certifies, from its start, every expected hash it saw
     * pending or did not see at all: the proof that closes one after expiry.
     *
     * @param array<string, true> $finalSeen
     * @return array{checks: list<array<string, mixed>>, complete: bool, stalled: bool}
     */
    private static function complete(array $window, array $expected, array $results, array $finalSeen): array
    {
        if ($window['absence_safe']) {
            foreach (array_keys($expected) as $hash) {
                $observation = $window['observations'][$hash] ?? null;
                // A final status in an observation is a checkpoint written before finality left the window.
                if (isset($results[$hash]) || isset($finalSeen[$hash]) || in_array($observation['status'] ?? null, ['settled', 'expired', 'failed'], true)) continue;
                $checked = ['payment_hash' => $hash, 'status' => $observation['status'] ?? 'not_found', '_coverage_started_at' => $window['started_at']];
                if ($observation !== null) {
                    // payments/check may serve these details, and `observed_at` is required
                    // there (OpenAPI PaymentDetails). The sweep saw the invoice unpaid from
                    // its start on, which is also what the JS and Ruby scans report.
                    $checked['details'] = [
                        'observed_at' => $window['started_at'],
                        'transaction' => ['payment_hash' => $hash, 'transaction_state' => $observation['transaction_state']],
                    ];
                }
                $results[$hash] = $checked;
            }
        }
        return ['checks' => array_values($results), 'complete' => true, 'stalled' => false];
    }

    /** @return array{checks: list<array<string, mixed>>, complete: bool, stalled: bool} */
    private static function continued(array &$window, array $results, bool $overlapOnly): array
    {
        if ($overlapOnly) $window['anchor_offset'] = null;
        return ['checks' => array_values($results), 'complete' => false, 'stalled' => false];
    }
}
