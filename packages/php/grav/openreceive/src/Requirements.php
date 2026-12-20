<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

/** What the engine needs from PHP beyond Grav's own requirements. */
final class Requirements
{
    /** @return list<string> */
    public static function missing(): array
    {
        return array_keys(array_filter([
            '64-bit PHP' => PHP_INT_SIZE < 8,
            'the gmp extension' => !extension_loaded('gmp'),
            'the sodium extension' => !extension_loaded('sodium'),
            'the pdo_sqlite extension' => !extension_loaded('pdo_sqlite'),
        ]));
    }
}
