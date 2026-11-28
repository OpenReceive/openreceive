<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Tests\Fixtures;

use OpenReceive\Shopware\OpenReceive\TransactionStates;

/**
 * Stands in for Shopware's OrderTransactionStateHandler: moves the
 * transaction to paid with a statement on the shop's connection (as the
 * DAL's write does, inside whatever transaction is open on it), and records
 * each call. `$fail` makes the next calls throw, the way a broken flow or a
 * database error inside Shopware's transition would.
 */
final class RecordingStates implements TransactionStates
{
    /** @var list<array{transaction: string, hash: string}> */
    public array $calls = [];

    public bool $fail = false;

    public function __construct(private readonly Shop $shop)
    {
    }

    public function markPaid(string $transactionId, string $paymentHash): void
    {
        $this->calls[] = ['transaction' => $transactionId, 'hash' => $paymentHash];
        $this->shop->setTransactionState($transactionId, 'paid');
        if ($this->fail) {
            throw new \RuntimeException('Shopware could not apply the transition.');
        }
    }
}
