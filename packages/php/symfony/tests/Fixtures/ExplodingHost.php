<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests\Fixtures;

use OpenReceive\Host;
use OpenReceive\Hosts\AllowAllAuthorize;
use OpenReceive\Hosts\LoggingOnPaid;

/** A host whose constructor fails, the way one reading missing app settings would. */
final class ExplodingHost implements Host
{
    use AllowAllAuthorize;
    use LoggingOnPaid;

    public function __construct()
    {
        throw new \RuntimeException('the shop settings table is missing');
    }

    public function amountFor(string $reference): ?array
    {
        return null;
    }
}
