<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests\Fixtures;

use OpenReceive\Symfony\SettlementRepair;

final class RecordingRepair implements SettlementRepair
{
    public int $runs = 0;

    public function repair(): void
    {
        $this->runs++;
    }
}
