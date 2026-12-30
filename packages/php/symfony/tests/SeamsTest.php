<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests;

use OpenReceive\Symfony\EngineFactory;
use OpenReceive\Symfony\Tests\Fixtures\RecordingRepair;
use OpenReceive\Symfony\Tests\Fixtures\ShopSettings;
use Symfony\Bundle\FrameworkBundle\Console\Application;
use Symfony\Component\Console\Tester\CommandTester;

/** The two seams a plugin built on the bundle uses: runtime settings and settlement repair. */
final class SeamsTest extends TestCase
{
    private function factory(): EngineFactory
    {
        $factory = $this->kernel?->getContainer()->get('test.service_container')->get(EngineFactory::class);
        \assert($factory instanceof EngineFactory);
        return $factory;
    }

    private function command(string $name, array $input = []): CommandTester
    {
        $tester = new CommandTester((new Application($this->kernel ?? $this->boot()))->find($name));
        $tester->execute($input);
        return $tester;
    }

    public function testRuntimeSettingsLayTheirCodeOverTheEnvironment(): void
    {
        $this->boot(['price_currencies' => ['USD']], withSeams: true);
        self::assertSame(ShopSettings::code(), $this->factory()->environment()['NWC_URI']);
        self::assertSame(['USD', 'EUR'], $this->factory()->priceCurrencies());
    }

    public function testWithoutThemTheBundleConfigDecides(): void
    {
        $this->boot(['price_currencies' => ['usd', 'GBP']]);
        self::assertSame(['USD', 'GBP'], $this->factory()->priceCurrencies());
        self::assertNotSame(ShopSettings::code(), $this->factory()->environment()['NWC_URI'] ?? null);
    }

    public function testTheEngineIsBuiltFromTheSettings(): void
    {
        $this->boot(withSeams: true);
        $this->migrate();
        // USD from the config and EUR from the settings: the static price
        // feed quotes only USD, so the EUR half of /rates is unavailable.
        [$status] = $this->json($this->browser(), 'GET', '/openreceive/rates?currencies=USD');
        self::assertSame(200, $status);
        self::assertSame(['USD', 'EUR'], $this->factory()->service()->priceCurrencies());
    }

    public function testAKernelThatLivesOnBuildsTheEngineAgainFromTheSettingsSavedSince(): void
    {
        $this->boot(withSeams: true);
        $this->migrate();
        try {
            $first = $this->factory()->service();
            self::assertSame(['USD', 'EUR'], $first->priceCurrencies());
            // The shop's admin saves other settings, in another process.
            ShopSettings::$currencies = ['gbp'];
            self::assertSame($first, $this->factory()->service(), 'one request works with one engine');
            // What Symfony does between two requests of a worker-mode kernel, and after each Messenger message.
            $this->kernel?->getContainer()->get('services_resetter')->reset();
            self::assertSame(['USD', 'GBP'], $this->factory()->service()->priceCurrencies());
            self::assertSame(['USD', 'GBP'], $this->factory()->engine()->service()->priceCurrencies(), 'the engine too');
        } finally {
            ShopSettings::$currencies = ['eur'];
        }
    }

    public function testDoctorSeesTheSettingsCodeAsSetWithoutPrintingIt(): void
    {
        $this->boot(withSeams: true);
        $out = $this->command('openreceive:doctor', ['--no-wallet' => true])->getDisplay();
        self::assertStringContainsString('NWC_URI:          set', $out);
        self::assertStringNotContainsString(str_repeat('d', 64), $out);
    }

    public function testReconcileRunsEachRepairAfterThePass(): void
    {
        $this->boot(withSeams: true);
        $this->migrate();
        $tester = $this->command('openreceive:reconcile');
        self::assertSame(0, $tester->getStatusCode());
        $repair = $this->kernel?->getContainer()->get(RecordingRepair::class);
        \assert($repair instanceof RecordingRepair);
        self::assertSame(1, $repair->runs);
    }
}
