<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

use Grav\Common\Grav;
use Psr\Log\AbstractLogger;
use Psr\Log\LogLevel;

/** The engine's lines in Grav's own log (logs/grav.log). The engine never logs a code. */
final class Logger extends AbstractLogger
{
    /** Routine lines, such as a pass every few seconds while a checkout is open, would only be noise there. */
    private const ROUTINE = [LogLevel::DEBUG, LogLevel::INFO, LogLevel::NOTICE];

    public function log($level, string|\Stringable $message, array $context = []): void
    {
        if (in_array($level, self::ROUTINE, true)) {
            return;
        }
        $line = 'OpenReceive: ' . $message;
        if ($context !== []) {
            $line .= ' ' . json_encode($context, JSON_UNESCAPED_SLASHES | JSON_PARTIAL_OUTPUT_ON_ERROR);
        }
        Grav::instance()['log']->log((string) $level, $line);
    }
}
