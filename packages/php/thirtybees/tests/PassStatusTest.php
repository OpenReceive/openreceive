<?php

declare(strict_types=1);

namespace OpenReceiveThirtyBees\Tests;

use OpenReceiveThirtyBees\PassStatus;
use PHPUnit\Framework\TestCase;

/** The settings page and doctor tell the merchant when no reconcile pass runs. */
final class PassStatusTest extends TestCase
{
    private const NOW = 1_800_000_000;
    private const CLI = '/var/www/html/modules/openreceive/cli.php';

    public function testARecentPassNeedsNoWarning(): void
    {
        $this->assertNull(PassStatus::warning(self::NOW - 60, self::NOW, self::CLI));
        $this->assertNull(PassStatus::warning(self::NOW - PassStatus::STALE_SECONDS + 1, self::NOW, self::CLI));
    }

    public function testNoPassYetWarnsWithTheCronLine(): void
    {
        $warning = PassStatus::warning(0, self::NOW, self::CLI);
        $this->assertNotNull($warning);
        $this->assertStringContainsString('has run yet', $warning);
        $this->assertStringContainsString('*/5 * * * * php /var/www/html/modules/openreceive/cli.php reconcile', $warning);
    }

    public function testAStalePassWarnsWithItsTime(): void
    {
        $last = self::NOW - PassStatus::STALE_SECONDS;
        $warning = PassStatus::warning($last, self::NOW, self::CLI);
        $this->assertNotNull($warning);
        $this->assertStringContainsString('ran ' . gmdate('Y-m-d H:i', $last) . ' UTC', $warning);
    }

    public function testDoctorDescribesEachState(): void
    {
        $this->assertSame('none yet', PassStatus::describe(0, self::NOW));
        $this->assertSame(gmdate('Y-m-d H:i', self::NOW - 60) . ' UTC', PassStatus::describe(self::NOW - 60, self::NOW));
        $this->assertStringEndsWith('over an hour ago', PassStatus::describe(self::NOW - 3600, self::NOW));
    }
}
