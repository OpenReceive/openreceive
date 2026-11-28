<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model;

use OpenReceive\Magento\Vendor\Brick\Math\BigDecimal;
use OpenReceive\Magento\Vendor\Brick\Math\RoundingMode;

/**
 * Order totals as decimal strings. Magento stores them as DECIMAL(20,4),
 * which MySQL hands over as strings; they are rounded here as exact
 * decimals, never as binary floats.
 */
class Amounts
{
    /** Magento rounds prices to two decimals in every currency. */
    public const DECIMALS = 2;

    /**
     * A total rounded half up to two decimals: '12.5000' is '12.50'.
     *
     * @param string $total
     * @return string
     */
    public static function total(string $total): string
    {
        if (!preg_match('/\A[0-9]{1,18}(\.[0-9]{1,9})?\z/', $total)) {
            throw new \InvalidArgumentException('Not a non-negative decimal amount: ' . $total);
        }
        return (string) BigDecimal::of($total)->toScale(self::DECIMALS, RoundingMode::HalfUp);
    }

    /**
     * Whether a decimal string is above zero.
     *
     * @param string $value
     * @return bool
     */
    public static function isPositive(string $value): bool
    {
        return BigDecimal::of($value)->isPositive();
    }
}
