<?php

declare(strict_types=1);

namespace OpenReceive\Symfony;

use OpenReceive\ConfigurationError;
use OpenReceive\Host;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;

/**
 * Stands in when `openreceive.host` names no class: the container still
 * compiles (so `openreceive:install` can run), and the first OpenReceive
 * request says exactly what to do.
 */
final class MissingHost implements Host
{
    public function __construct(private readonly string $configured)
    {
    }

    public function configured(): string
    {
        return $this->configured;
    }

    public function authorize(AuthorizeContext $context): bool
    {
        throw $this->error();
    }

    public function amountFor(string $reference): ?array
    {
        throw $this->error();
    }

    public function onPaid(PaymentSettlement $settlement): void
    {
        throw $this->error();
    }

    private function error(): ConfigurationError
    {
        return new ConfigurationError(
            "openreceive.host is {$this->configured}, which is not a class implementing OpenReceive\\Host. "
            . 'Run `bin/console openreceive:install` to scaffold src/OpenReceive/Host.php. https://openreceive.org/guides/quickstart-symfony.md'
        );
    }
}
