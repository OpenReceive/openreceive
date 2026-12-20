<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

use Psr\Log\AbstractLogger;
use Psr\Log\LogLevel;

/**
 * The engine's log lines. The engine never logs a code. Every line goes to
 * LiteCart's logs/openreceive.log; warnings and errors also go to PHP's error
 * log, which LiteCart keeps in logs/errors.log. Routine lines (a reconcile
 * pass every few seconds while a checkout is open) would only be noise there.
 */
final class Logger extends AbstractLogger
{
    private const ROUTINE = [LogLevel::DEBUG, LogLevel::INFO, LogLevel::NOTICE];

    public function log($level, string|\Stringable $message, array $context = []): void
    {
        $line = 'OpenReceive: ' . $message;
        if ($context !== []) {
            $line .= ' ' . json_encode($context, JSON_UNESCAPED_SLASHES | JSON_PARTIAL_OUTPUT_ON_ERROR);
        }
        $level = (string) $level;
        if (defined('FS_DIR_STORAGE')) {
            @file_put_contents(FS_DIR_STORAGE . 'logs/openreceive.log', gmdate('Y-m-d\TH:i:s\Z') . ' ' . strtoupper($level) . ' ' . $line . "\n", FILE_APPEND | LOCK_EX);
        }
        if (!in_array($level, self::ROUTINE, true)) {
            error_log($line);
        }
    }
}
