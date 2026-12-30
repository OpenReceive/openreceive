<?php

declare(strict_types=1);

namespace PrestaShop\Module\OpenReceive;

use Brick\Math\BigDecimal;
use Brick\Math\RoundingMode;

/**
 * Order amounts as decimal strings. PrestaShop stores them as DECIMAL(20,6),
 * which MySQL hands over as strings; they are summed and rounded here as
 * exact decimals, never as binary floats.
 */
final class Amounts
{
    /**
     * What orders still owe: their totals less what is already paid on them
     * (a payment the merchant recorded by hand), rounded half up to the
     * currency's decimals and padded to exactly that many: '12.500000' with
     * 2 is '12.50'. Never below zero.
     *
     * @param list<string> $totals
     * @param list<string> $paid
     */
    public static function due(array $totals, array $paid, int $decimals): string
    {
        $due = self::sum($totals)->minus(self::sum($paid));
        if ($due->isNegative()) {
            $due = BigDecimal::zero();
        }
        return (string) $due->toScale(max(0, min(6, $decimals)), RoundingMode::HalfUp);
    }

    public static function isPositive(string $value): bool
    {
        return BigDecimal::of($value)->isPositive();
    }

    /** @param list<string> $amounts */
    private static function sum(array $amounts): BigDecimal
    {
        $sum = BigDecimal::zero();
        foreach ($amounts as $amount) {
            if (!preg_match('/\A[0-9]{1,18}(\.[0-9]{1,9})?\z/', $amount)) {
                throw new \InvalidArgumentException("Not a non-negative decimal amount: {$amount}");
            }
            $sum = $sum->plus(BigDecimal::of($amount));
        }
        return $sum;
    }
}
