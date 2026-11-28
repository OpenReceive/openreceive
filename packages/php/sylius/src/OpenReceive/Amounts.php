<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\OpenReceive;

/**
 * Sylius keeps every amount as an integer of hundredths of its currency (it
 * formats them by dividing by 100, whatever the currency). The engine takes
 * a decimal string; this converts with integer math only.
 */
final class Amounts
{
    public static function decimal(int $minorUnits): string
    {
        if ($minorUnits < 0) {
            throw new \InvalidArgumentException('A payment amount cannot be negative.');
        }
        return sprintf('%d.%02d', intdiv($minorUnits, 100), $minorUnits % 100);
    }
}
