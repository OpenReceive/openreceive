<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model;

use OpenReceive\Magento\Vendor\Psr\Log\AbstractLogger;

/**
 * The engine's log lines, in Magento's var/log/openreceive.log (di.xml gives
 * it a Monolog channel with that file). The engine logs through its own,
 * prefixed PSR-3 interface; this forwards each line to Magento's logger. The
 * engine never logs a code.
 */
class Logger extends AbstractLogger
{
    /** @var \Psr\Log\LoggerInterface */
    private \Psr\Log\LoggerInterface $log;

    /**
     * @param \Psr\Log\LoggerInterface $log
     */
    public function __construct(\Psr\Log\LoggerInterface $log)
    {
        $this->log = $log;
    }

    /**
     * @inheritDoc
     */
    public function log($level, string|\Stringable $message, array $context = []): void
    {
        $this->log->log((string) $level, 'OpenReceive: ' . $message, $context);
    }
}
