<?php

declare(strict_types=1);

namespace OpenReceive\Laravel\Tests;

use Illuminate\Contracts\Foundation\Application;
use OpenReceive\Host;
use OpenReceive\Laravel\Tests\Fixtures\PlaceholderHost;
use OpenReceive\Laravel\Tests\Fixtures\RefusingWallet;
use OpenReceive\Laravel\Tests\Fixtures\UnbuildableHost;
use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Server\Service;

final class DoctorCommandTest extends TestCase
{
    private const SENTINEL = 'sentinel-connection-value-that-must-never-be-printed';

    protected string $hostClass = PlaceholderHost::class;

    protected function defineOpenReceiveEnvironment(Application $app): void
    {
        $app->make('config')->set('openreceive.nwc_uri', self::SENTINEL);
        $app->make('config')->set('openreceive.lsc_uri_primary', null);
    }

    public function testItReportsPresenceOnlyAndNeverAValue(): void
    {
        $this->migrateOpenReceiveTables();
        $this->artisan('openreceive:doctor', ['--no-wallet' => true])
            ->expectsOutputToContain('NWC_URI:          set')
            ->expectsOutputToContain('LSC_URI_PRIMARY:  unset')
            ->expectsOutputToContain('host:             ' . PlaceholderHost::class)
            ->expectsOutputToContain('authorize:        the generated placeholder (allow-all) — replace it')
            ->expectsOutputToContain('on_paid:          the generated placeholder (logging-only) — replace it')
            ->expectsOutputToContain('engine mounted:   at /openreceive')
            ->expectsOutputToContain('database tables:  ok — openreceive_payments and openreceive_meta exist')
            ->expectsOutputToContain('wallet preflight: skipped')
            ->doesntExpectOutputToContain(self::SENTINEL)
            ->assertSuccessful();
    }

    public function testAWalletThatRefusesTheCodeFailsThoughItsDetailsAreReadable(): void
    {
        $this->migrateOpenReceiveTables();
        $this->app->singleton(ReceiveNwcClient::class, static fn (): ReceiveNwcClient => new RefusingWallet());
        $this->app->forgetInstance(Service::class);

        $this->artisan('openreceive:doctor')
            ->expectsOutputToContain('the wallet refused this code (UNAUTHORIZED)')
            ->assertFailed();
    }

    public function testTheWalletCheckRunsThePreflightThroughTheBoundClient(): void
    {
        $this->migrateOpenReceiveTables();
        $this->artisan('openreceive:doctor')
            ->expectsOutputToContain('wallet preflight: ok — the wallet answered and is receive-only')
            ->doesntExpectOutputToContain(self::SENTINEL)
            ->assertSuccessful();
    }

    public function testUnmigratedTablesFailTheDoctor(): void
    {
        $this->artisan('openreceive:doctor', ['--no-wallet' => true])
            ->expectsOutputToContain('database tables:  FAILED — openreceive_payments and openreceive_meta do not exist')
            ->assertFailed();
    }

    public function testAHostTheContainerCannotBuildShowsWhy(): void
    {
        $this->migrateOpenReceiveTables();
        $this->app->make('config')->set('openreceive.host', UnbuildableHost::class);
        $this->app->forgetInstance(Host::class);

        $this->artisan('openreceive:doctor', ['--no-wallet' => true])
            // The container's own reason, not a bare NOT CONFIGURED.
            ->expectsOutputToContain('host:             FAILED — could not build ' . UnbuildableHost::class . ' — Illuminate\Contracts\Container\BindingResolutionException: Unresolvable dependency resolving [Parameter #0 [ <required> string $shopApiKey ]]')
            ->assertFailed();
    }
}
