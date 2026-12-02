<?php

declare(strict_types=1);

namespace OpenReceive\Laravel\Tests\Fixtures;

use OpenReceive\Host;
use OpenReceive\Hosts\AllowAllAuthorize;
use OpenReceive\Hosts\LoggingOnPaid;

/** A host the container cannot build: its constructor wants a value nobody bound. */
final class UnbuildableHost implements Host
{
    use AllowAllAuthorize;
    use LoggingOnPaid;

    public function __construct(private readonly string $shopApiKey)
    {
    }

    public function amountFor(string $reference): ?array
    {
        return $this->shopApiKey === '' ? null : ['sats' => 2100];
    }
}
