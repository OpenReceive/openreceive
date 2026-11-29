<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

use Brick\Math\BigDecimal;
use Brick\Math\RoundingMode;

/**
 * Shopware keeps money as JSON numbers (an order transaction's
 * `amount.totalPrice`), already rounded to the currency's decimals. The
 * engine takes a decimal string. This reads the number's own text from the
 * stored JSON and never does arithmetic on a float.
 */
final class Amounts
{
    /**
     * The `totalPrice` of a stored CalculatedPrice JSON, as a decimal string
     * with the currency's decimals; null when the JSON has none.
     */
    public static function totalPrice(string $calculatedPriceJson, int $decimals): ?string
    {
        $price = json_decode($calculatedPriceJson, false, 512, JSON_BIGINT_AS_STRING);
        $total = is_object($price) ? ($price->totalPrice ?? null) : null;
        if (!is_int($total) && !is_float($total) && !is_string($total)) {
            return null;
        }

        return self::decimal($total, $decimals);
    }

    /**
     * A JSON number as a decimal string. json_encode writes a float back as
     * the shortest text that reads as the same number, which is the text
     * Shopware wrote.
     */
    public static function decimal(int|float|string $number, int $decimals): string
    {
        if ($decimals < 0 || $decimals > 8) {
            throw new \InvalidArgumentException('A currency has 0 to 8 decimals.');
        }
        $text = is_float($number) ? json_encode($number, JSON_PRESERVE_ZERO_FRACTION | JSON_THROW_ON_ERROR) : (string) $number;

        return (string) BigDecimal::of($text)->toScale($decimals, RoundingMode::HalfUp);
    }

    public static function isPositive(string $decimal): bool
    {
        return BigDecimal::of($decimal)->isPositive();
    }
}
