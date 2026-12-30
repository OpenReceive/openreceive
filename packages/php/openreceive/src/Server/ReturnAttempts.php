<?php

declare(strict_types=1);

namespace OpenReceive\Server;

use OpenReceive\Storage\PaymentRecord;
use OpenReceive\Storage\PaymentRepository;

/**
 * Which of an order's earlier attempts a host page brings back when the payer
 * returns to it: the attempt the checkout resumes, and the swaps whose refund
 * screen may still be needed. Host-page glue for the PHP shop plugins; it
 * reads stored rows only and never asks the wallet or the swap provider.
 *
 * A stored row cannot say whether a deposit ever reached a swap, so every
 * unsettled swap inside the window is a candidate, and the page asks the
 * provider for each one it shows. The window and the limit bound that.
 */
final class ReturnAttempts
{
    /** How long after a swap row's `expiresAt` its refund screen is still offered: 30 days. */
    public const REFUND_WINDOW_SECONDS = 2592000;
    /** The most refund screens one page shows for one order. */
    public const REFUND_ATTEMPT_LIMIT = 3;

    /**
     * The attempt an open order's checkout resumes: the order's newest row
     * when it is a swap inside the refund window, or a Lightning invoice that
     * is still pending and not yet expired. Null means the checkout starts on
     * the method grid.
     *
     * @return array{payment_hash: string, rail: 'swap'|'lightning'}|null
     */
    public static function resumableAttempt(PaymentRepository $repository, string $reference, ?int $now = null): ?array
    {
        $now ??= time();
        // listForReference returns newest first (created_at, then payment_hash, both descending).
        $newest = $repository->listForReference($reference)[0] ?? null;
        if ($newest === null) {
            return null;
        }
        if ($newest->isSwap()) {
            return self::insideRefundWindow($newest, $now) ? ['payment_hash' => $newest->paymentHash, 'rail' => 'swap'] : null;
        }
        if ($newest->status === 'pending' && $newest->expiresAt > $now) {
            return ['payment_hash' => $newest->paymentHash, 'rail' => 'lightning'];
        }
        return null;
    }

    /**
     * The order's swaps that may still owe the payer a refund: every swap row
     * that did not settle and is inside the refund window, without `$except`
     * (the attempt the checkout on the same page already resumes).
     *
     * @return list<string> payment hashes, newest first
     */
    public static function refundableSwapAttempts(PaymentRepository $repository, string $reference, ?string $except = null, ?int $now = null): array
    {
        $now ??= time();
        $except = $except === null ? null : strtolower(trim($except));
        $hashes = [];
        // listForReference returns newest first, so the first rows kept are the newest.
        foreach ($repository->listForReference($reference) as $attempt) {
            if (!$attempt->isSwap() || $attempt->status === 'settled' || $attempt->paymentHash === $except || !self::insideRefundWindow($attempt, $now)) {
                continue;
            }
            $hashes[] = $attempt->paymentHash;
            if (count($hashes) === self::REFUND_ATTEMPT_LIMIT) {
                break;
            }
        }
        return $hashes;
    }

    private static function insideRefundWindow(PaymentRecord $attempt, int $now): bool
    {
        return $now <= $attempt->expiresAt + self::REFUND_WINDOW_SECONDS;
    }
}
