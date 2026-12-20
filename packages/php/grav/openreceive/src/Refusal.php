<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

/** An answer other than success from the plugin's own routes, with words for the visitor. */
final class Refusal extends \RuntimeException
{
    public function __construct(public readonly int $status, public readonly string $reason, string $message)
    {
        parent::__construct($message);
    }
}
