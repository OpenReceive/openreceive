<?php

declare(strict_types=1);

namespace OpenReceive\Laravel\Tests\Fixtures;

use Illuminate\Support\Facades\DB;
use OpenReceive\Host;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;

/**
 * A host that fulfills the way Laravel applications do: its own
 * DB::transaction() around the order's writes, and the work that must wait
 * for the commit handed to DB::afterCommit().
 */
final class TransactingHost implements Host
{
    /** Set to make the next onPaid fail after its own transaction has written. */
    public static bool $failAfterWriting = false;
    /** @var list<string> what happened, in order */
    public static array $log = [];

    public static function reset(): void
    {
        self::$failAfterWriting = false;
        self::$log = [];
    }

    public function authorize(AuthorizeContext $context): bool
    {
        return true;
    }

    public function amountFor(string $reference): ?array
    {
        return ['currency' => 'USD', 'value' => '1.00', 'description' => 'One button'];
    }

    public function onPaid(PaymentSettlement $settlement): void
    {
        DB::transaction(static function () use ($settlement): void {
            DB::table('shop_orders')->insert(['reference' => $settlement->reference, 'state' => 'paid']);
            self::$log[] = 'wrote at level ' . DB::transactionLevel();
        });
        DB::afterCommit(static function () use ($settlement): void {
            $row = DB::table('openreceive_payments')->where('payment_hash', $settlement->paymentHash)->value('status');
            self::$log[] = 'after commit at level ' . DB::transactionLevel() . ", payment {$row}";
        });
        if (self::$failAfterWriting) {
            throw new \RuntimeException('the shop failed after writing the order');
        }
    }
}
