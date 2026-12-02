<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests;

use OpenReceive\Symfony\Command\InstallCommand;
use OpenReceive\Symfony\Tests\Fixtures\PlaceholderHost;
use OpenReceive\Symfony\Tests\Fixtures\ShopHost;
use Symfony\Bundle\FrameworkBundle\Console\Application;
use Symfony\Component\Console\Tester\CommandTester;

final class CommandsTest extends TestCase
{
    private function command(string $name, array $input = []): CommandTester
    {
        $application = new Application($this->kernel ?? $this->boot());
        $tester = new CommandTester($application->find($name));
        $tester->execute($input);
        return $tester;
    }

    public function testDoctorReportsPresenceOnlyAndTheMount(): void
    {
        $secret = 'nostr+walletconnect://' . str_repeat('a', 64) . '?relay=wss://r.example&secret=' . str_repeat('b', 64);
        $_ENV['NWC_URI'] = $secret;
        try {
            $this->boot();
            $out = $this->command('openreceive:doctor', ['--no-wallet' => true])->getDisplay();
        } finally {
            unset($_ENV['NWC_URI']);
        }
        self::assertStringContainsString('NWC_URI:          set', $out);
        self::assertStringContainsString('host:             ' . ShopHost::class, $out);
        self::assertStringContainsString('engine mounted:   at /openreceive', $out);
        self::assertStringNotContainsString(str_repeat('b', 64), $out);
    }

    public function testDoctorNamesThePlaceholdersAndAMissingMount(): void
    {
        $this->boot(['host' => PlaceholderHost::class], 'test', false);
        $out = $this->command('openreceive:doctor', ['--no-wallet' => true])->getDisplay();
        self::assertStringContainsString('the generated placeholder (allow-all)', $out);
        self::assertStringContainsString('the generated placeholder (logging-only)', $out);
        self::assertStringContainsString('engine mounted:   no — add config/routes/openreceive.yaml', $out);
    }

    public function testDoctorSaysWhenTheHostClassDoesNotExist(): void
    {
        $this->boot(['host' => 'App\OpenReceive\Host']);
        $out = $this->command('openreceive:doctor', ['--no-wallet' => true])->getDisplay();
        self::assertStringContainsString('NOT CONFIGURED — run `bin/console openreceive:install`', $out);
    }

    public function testDoctorChecksBothTablesAndExitsNonZeroOnAFailure(): void
    {
        $this->boot();
        $unmigrated = $this->command('openreceive:doctor', ['--no-wallet' => true]);
        self::assertStringContainsString('database tables:  FAILED — openreceive_payments and openreceive_meta do not exist', $unmigrated->getDisplay());
        self::assertSame(1, $unmigrated->getStatusCode());

        $this->migrate();
        $ok = $this->command('openreceive:doctor', ['--no-wallet' => true]);
        self::assertStringContainsString('database tables:  ok — openreceive_payments and openreceive_meta exist', $ok->getDisplay());
        self::assertSame(0, $ok->getStatusCode());
    }

    public function testDoctorShowsWhyTheHostServiceCannotBeBuilt(): void
    {
        $this->boot(['host' => \OpenReceive\Symfony\Tests\Fixtures\ExplodingHost::class]);
        $this->migrate();
        $tester = $this->command('openreceive:doctor', ['--no-wallet' => true]);
        self::assertStringContainsString('host:             FAILED — could not build the openreceive host service — RuntimeException: the shop settings table is missing', $tester->getDisplay());
        self::assertSame(1, $tester->getStatusCode());
    }

    public function testDoctorRunsTheWalletPreflight(): void
    {
        $this->boot();
        $out = $this->command('openreceive:doctor')->getDisplay();
        self::assertMatchesRegularExpression('/wallet preflight: (ok|receive-only)/i', $out);
    }

    public function testReconcileRunsOnePass(): void
    {
        $this->boot();
        $this->migrate();
        self::assertStringContainsString('checked 0 pending attempt(s)', $this->command('openreceive:reconcile')->getDisplay());
    }

    public function testInstallWritesTheScaffoldOnceAndTheMigrationOnce(): void
    {
        $this->boot();
        $first = $this->command('openreceive:install')->getDisplay();
        foreach (['config/packages/openreceive.yaml', 'config/routes/openreceive.yaml', 'src/OpenReceive/Host.php'] as $file) {
            self::assertFileExists($this->dir . '/' . $file);
            self::assertStringContainsString($file . ' written', $first);
        }
        $migrations = glob($this->dir . '/migrations/Version*.php') ?: [];
        self::assertCount(1, $migrations);

        $second = $this->command('openreceive:install')->getDisplay();
        self::assertStringContainsString('src/OpenReceive/Host.php exists', $second);
        self::assertCount(1, glob($this->dir . '/migrations/Version*.php') ?: [], 'a second install writes no second migration');
        self::assertStringContainsString('App\OpenReceive\Host', (string) file_get_contents($this->dir . '/config/packages/openreceive.yaml'));
    }

    public function testTheScaffoldsAreValidPhp(): void
    {
        foreach (['Host.php' => InstallCommand::renderHost('App'), 'Migration.php' => InstallCommand::renderMigration('DoctrineMigrations', 'Version20261128000000')] as $name => $source) {
            $file = $this->dir . '/' . $name;
            file_put_contents($file, $source);
            exec(escapeshellarg(PHP_BINARY) . ' -l ' . escapeshellarg($file) . ' 2>&1', $output, $code);
            self::assertSame(0, $code, implode("\n", $output));
        }
        self::assertStringNotContainsString('{{', InstallCommand::renderHost('App'));
    }
}
