<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Server;

use OpenReceive\PaymentSettlement;
use OpenReceive\Server\ReturnAttempts;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\PdoConnection;
use OpenReceive\Storage\SqlPaymentRepository;
use PHPUnit\Framework\TestCase;

/**
 * The rule a shop page uses when a payer comes back to an order: which attempt
 * the checkout resumes, and which swaps still get a refund screen. Through the
 * real repository over SQLite, so the order of the rows is the stored one.
 */
final class ReturnAttemptsTest extends TestCase
{
    private const WINDOW = ReturnAttempts::REFUND_WINDOW_SECONDS;

    /** The repository's clock: when the rows are written. */
    private int $now = 1_100;
    private SqlPaymentRepository $repository;

    protected function setUp(): void
    {
        $db = new PdoConnection(new \PDO('sqlite::memory:'));
        PaymentsSchema::migrate($db);
        $this->repository = new SqlPaymentRepository($db, fn (): int => $this->now);
    }

    private static function hash(string $seed): string
    {
        return hash('sha256', $seed);
    }

    private function lightning(string $reference, string $seed, int $createdAt = 1_000, int $expiresAt = 1_600): string
    {
        $hash = self::hash($seed);
        $this->repository->commitAttempt($reference, $hash, [
            'reference' => $reference, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 1000, 'created_at' => $createdAt, 'expires_at' => $expiresAt, 'fiat_quote' => null,
        ]);
        return $hash;
    }

    /** A swap row expires with its provider order, not with its Lightning invoice. */
    private function swap(string $reference, string $asset, int $createdAt = 1_000, int $expiresAt = 1_900): string
    {
        $hash = self::hash($reference . ':' . $asset);
        $this->repository->commitAttempt($reference, $hash, [
            'reference' => $reference, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 1000, 'created_at' => $createdAt, 'expires_at' => 1_600, 'fiat_quote' => null,
        ], ['version' => 1, 'provider_order' => [
            'provider' => 'fixedfloat', 'provider_order_id' => 'o-' . $asset, 'provider_token' => 't', 'pay_in_asset' => $asset,
            'deposit_address' => 'addr', 'deposit_amount' => '1.05', 'expires_at' => $expiresAt, 'state' => 'awaiting_deposit',
        ]]);
        return $hash;
    }

    public function testAnOrderWithNoAttemptsHasNothingToComeBackTo(): void
    {
        self::assertNull(ReturnAttempts::resumableAttempt($this->repository, 'order-1', 1_200));
        self::assertSame([], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', null, 1_200));
    }

    public function testTheNewestRowIsResumedAsASwap(): void
    {
        $this->lightning('order-1', 'ln', 1_000);
        $swap = $this->swap('order-1', 'USDT_TRON', 1_010);
        self::assertSame(['payment_hash' => $swap, 'rail' => 'swap'], ReturnAttempts::resumableAttempt($this->repository, 'order-1', 1_200));
        // Long after its deposit window closed the swap is still the one to resume: a late deposit is refunded there.
        self::assertSame(['payment_hash' => $swap, 'rail' => 'swap'], ReturnAttempts::resumableAttempt($this->repository, 'order-1', 1_900 + 86_400));
    }

    public function testTheNewestRowIsResumedAsALiveLightningInvoice(): void
    {
        $this->swap('order-1', 'USDT_TRON', 1_000);
        $invoice = $this->lightning('order-1', 'ln', 1_010);
        self::assertSame(['payment_hash' => $invoice, 'rail' => 'lightning'], ReturnAttempts::resumableAttempt($this->repository, 'order-1', 1_599));
    }

    public function testALightningInvoicePastItsExpiryIsNotResumedAndNoOlderRowTakesItsPlace(): void
    {
        $swap = $this->swap('order-1', 'USDT_TRON', 1_000);
        $invoice = $this->lightning('order-1', 'ln', 1_010, 1_600);
        // Still pending in the table: the clock alone decides here, and the newest row alone is looked at.
        self::assertSame('pending', $this->repository->findByPaymentHash($invoice)?->status);
        self::assertNull(ReturnAttempts::resumableAttempt($this->repository, 'order-1', 1_600));
        // The older swap is not resumed, but it keeps its refund screen.
        self::assertSame([$swap], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', null, 1_600));
    }

    public function testALightningInvoiceThatWasClosedIsNotResumedBeforeItsExpiry(): void
    {
        $invoice = $this->lightning('order-1', 'ln', 1_000, 1_600);
        $this->repository->recordReconciliation($invoice, 'failed', 1_200, 'wallet_failed');
        self::assertNull(ReturnAttempts::resumableAttempt($this->repository, 'order-1', 1_300));
        self::assertSame([], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', null, 1_300), 'a Lightning attempt has no refund screen');
    }

    public function testASwapIsOfferedUntilTheEndOfTheRefundWindowAndNotASecondLonger(): void
    {
        $swap = $this->swap('order-1', 'USDT_TRON', 1_000, 1_900);
        $edge = 1_900 + self::WINDOW;
        self::assertSame(2_592_000, self::WINDOW, '30 days');
        self::assertSame(['payment_hash' => $swap, 'rail' => 'swap'], ReturnAttempts::resumableAttempt($this->repository, 'order-1', $edge));
        self::assertSame([$swap], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', null, $edge));
        self::assertNull(ReturnAttempts::resumableAttempt($this->repository, 'order-1', $edge + 1));
        self::assertSame([], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', null, $edge + 1));
    }

    public function testASwapThatSettledOwesNoRefundAndOneThatWasClosedUnpaidStillMay(): void
    {
        $settled = $this->swap('order-1', 'USDT_TRON', 1_000);
        $expired = $this->swap('order-1', 'SOL_SOL', 1_010);
        $failed = $this->swap('order-1', 'USDC_SOL', 1_020);
        $this->repository->recordReconciliation($expired, 'expired', 3_000, 'not_found_after_expiry');
        $this->repository->recordReconciliation($failed, 'failed', 3_000, 'wallet_failed');
        self::assertTrue($this->repository->markPaidOnce($settled, 1_200, null, static fn (PaymentSettlement $settlement) => null));
        self::assertSame([$failed, $expired], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', null, 3_100));
    }

    public function testTheAttemptTheCheckoutResumesIsLeftOut(): void
    {
        $older = $this->swap('order-1', 'USDT_TRON', 1_000);
        $newer = $this->swap('order-1', 'SOL_SOL', 1_010);
        self::assertSame([$newer, $older], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', null, 1_200));
        self::assertSame([$older], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', $newer, 1_200));
        self::assertSame([$older], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', strtoupper($newer), 1_200));
        self::assertSame([$newer, $older], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', self::hash('not this order'), 1_200));
    }

    public function testAtMostThreeSwapsNewestFirst(): void
    {
        $first = $this->swap('order-1', 'USDT_TRON', 1_000);
        $second = $this->swap('order-1', 'SOL_SOL', 1_010);
        $this->lightning('order-1', 'ln', 1_015);
        $third = $this->swap('order-1', 'USDC_SOL', 1_020);
        $fourth = $this->swap('order-1', 'ETH_ETH', 1_030);
        self::assertSame(3, ReturnAttempts::REFUND_ATTEMPT_LIMIT);
        self::assertSame([$fourth, $third, $second], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', null, 1_200));
        // The limit counts what is returned: the excepted row makes room for the oldest.
        self::assertSame([$third, $second, $first], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1', $fourth, 1_200));
    }

    public function testAnotherOrdersRowsAreNeverReturned(): void
    {
        $this->swap('order-1', 'USDT_TRON', 1_000);
        $mine = $this->swap('order-10', 'USDT_TRON', 1_000);
        $this->lightning('order-1', 'ln', 1_050);
        self::assertSame(['payment_hash' => $mine, 'rail' => 'swap'], ReturnAttempts::resumableAttempt($this->repository, 'order-10', 1_200));
        self::assertSame([$mine], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-10', null, 1_200));
        self::assertNull(ReturnAttempts::resumableAttempt($this->repository, 'order-100', 1_200));
        self::assertSame([], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-100', null, 1_200));
        self::assertSame([], ReturnAttempts::refundableSwapAttempts($this->repository, 'ORDER-10', null, 1_200));
    }

    public function testTheClockIsTheServersWhenNoTimeIsGiven(): void
    {
        $live = $this->swap('order-1', 'USDT_TRON', time() - 60, time() + 600);
        self::assertSame(['payment_hash' => $live, 'rail' => 'swap'], ReturnAttempts::resumableAttempt($this->repository, 'order-1'));
        self::assertSame([$live], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-1'));
        // Rows from 1970 are far outside the window on the server's own clock.
        $this->swap('order-2', 'USDT_TRON', 1_000, 1_900);
        self::assertNull(ReturnAttempts::resumableAttempt($this->repository, 'order-2'));
        self::assertSame([], ReturnAttempts::refundableSwapAttempts($this->repository, 'order-2'));
    }
}
