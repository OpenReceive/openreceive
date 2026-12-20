<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart\Tests;

use OpenReceiveLiteCart\PassStatus;
use PHPUnit\Framework\TestCase;

/** The settings page and doctor tell the merchant when no reconcile pass runs. */
final class PassStatusTest extends TestCase
{
    private const NOW = 1_800_000_000;
    private const SHOP = 'https://shop.example/';

    public function testARecentPassNeedsNoWarning(): void
    {
        $this->assertNull(PassStatus::warning(self::NOW - 60, self::NOW, self::SHOP));
        // LiteCart runs its jobs at most once an hour without a cron line, which is no reason to warn.
        $this->assertNull(PassStatus::warning(self::NOW - 4000, self::NOW, self::SHOP));
    }

    public function testNoPassYetWarnsWithTheCronLine(): void
    {
        $warning = PassStatus::warning(0, self::NOW, self::SHOP);
        $this->assertNotNull($warning);
        $this->assertStringContainsString('has run yet', $warning);
        $this->assertStringContainsString('*/5 * * * * curl -fsS -o /dev/null https://shop.example/push_jobs', $warning);
        $this->assertStringContainsString('https://your-shop.example/push_jobs', (string) PassStatus::warning(0, self::NOW, ''), 'a shop whose address is not known yet');
    }

    public function testAStalePassWarnsWithItsTime(): void
    {
        $last = self::NOW - PassStatus::STALE_SECONDS;
        $warning = PassStatus::warning($last, self::NOW, self::SHOP);
        $this->assertNotNull($warning);
        $this->assertStringContainsString('ran ' . gmdate('Y-m-d H:i', $last) . ' UTC', $warning);
    }

    public function testDoctorDescribesEachState(): void
    {
        $this->assertSame('none yet', PassStatus::describe(0, self::NOW));
        $this->assertSame(gmdate('Y-m-d H:i', self::NOW - 60) . ' UTC', PassStatus::describe(self::NOW - 60, self::NOW));
        $this->assertStringEndsWith('over two hours ago', PassStatus::describe(self::NOW - 7200, self::NOW));
    }
}
