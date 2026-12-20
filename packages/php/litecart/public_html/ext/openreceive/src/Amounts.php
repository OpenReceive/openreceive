<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

use Brick\Math\BigDecimal;
use Brick\Math\RoundingMode;

/**
 * Order amounts as decimal strings. LiteCart keeps an order's total in the
 * shop's main currency and the order's own exchange rate beside it, both as
 * single-precision FLOAT columns. They are read as DECIMAL text and divided
 * here as exact decimals, never as binary floats, then rounded to the order
 * currency's own decimals: the amount LiteCart shows on the order.
 */
final class Amounts
{
    /** What an order owes in its own currency, half up to exactly `$decimals` places. Never below zero. */
    public static function due(string $total, string $rate, int $decimals): string
    {
        $divisor = self::decimal($rate);
        if (!$divisor->isPositive()) {
            throw new \InvalidArgumentException("Not a positive exchange rate: {$rate}");
        }
        $due = str_starts_with($total, '-') ? BigDecimal::zero() : self::decimal($total);
        return (string) $due->dividedBy($divisor, max(0, min(6, $decimals)), RoundingMode::HalfUp);
    }

    public static function isPositive(string $value): bool
    {
        return BigDecimal::of($value)->isPositive();
    }

    /** Whether two decimal strings are the same amount, however many zeros they end in. */
    public static function same(string $one, string $other): bool
    {
        return BigDecimal::of($one)->isEqualTo($other);
    }

    private static function decimal(string $amount): BigDecimal
    {
        if (!preg_match('/\A[0-9]{1,18}(\.[0-9]{1,9})?\z/', $amount)) {
            throw new \InvalidArgumentException("Not a non-negative decimal amount: {$amount}");
        }
        return BigDecimal::of($amount);
    }
}
