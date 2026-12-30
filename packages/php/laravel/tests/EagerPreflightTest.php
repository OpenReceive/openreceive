<?php

declare(strict_types=1);

namespace OpenReceive\Laravel\Tests;

use Illuminate\Contracts\Foundation\Application;
use OpenReceive\Laravel\OpenReceiveServiceProvider;
use OpenReceive\Laravel\Tests\Fixtures\SpendCapableWallet;
use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Server\Errors\SpendCapableWalletError;
use PHPUnit\Framework\Attributes\DataProvider;

/**
 * Rails' precedent, in Laravel: a production boot checks the wallet and fails
 * closed on one that can spend. Testbench boots the app itself, so the check
 * is driven through the provider's two public steps rather than by catching an
 * exception out of setUp().
 */
final class EagerPreflightTest extends TestCase
{
    protected function defineOpenReceiveEnvironment(Application $app): void
    {
        $app['env'] = 'production';
        // A wallet advertising pay_invoice, in place of the receive-only fake.
        $app->singleton(ReceiveNwcClient::class, static fn (): ReceiveNwcClient => new SpendCapableWallet());
        // Boot must not run the preflight before the assertions below own it.
        $app->make('config')->set('openreceive.eager_preflight', false);
    }

    public function testProductionBootFailsClosedOnASpendCapableWallet(): void
    {
        $this->app->make('config')->set('openreceive.eager_preflight', true);
        $provider = new OpenReceiveServiceProvider($this->app);
        self::assertTrue($provider->shouldPreflightEagerly());
        $this->expectException(SpendCapableWalletError::class);
        $provider->eagerPreflight();
    }

    public function testTheExplicitOverrideLetsItBoot(): void
    {
        $this->app->make('config')->set('openreceive.eager_preflight', true);
        $this->app->make('config')->set('openreceive.allow_spend_capable_wallet', true);
        (new OpenReceiveServiceProvider($this->app))->eagerPreflight();
        $this->addToAssertionCount(1);
    }

    /** @return iterable<string, array{0: mixed}> */
    public static function valuesThatAreNotYes(): iterable
    {
        // What Laravel's env() returns for OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC=no, =off, a typo, =0, =(empty), =null.
        foreach (['no', 'off', 'flase', 'disabled', '0', 'false', '', null, 0, []] as $value) {
            yield var_export($value, true) => [$value];
        }
    }

    #[DataProvider('valuesThatAreNotYes')]
    public function testOnlyAClearYesIsTheOverride(mixed $value): void
    {
        $this->app->make('config')->set('openreceive.eager_preflight', true);
        $this->app->make('config')->set('openreceive.allow_spend_capable_wallet', $value);
        $this->expectException(SpendCapableWalletError::class);
        (new OpenReceiveServiceProvider($this->app))->eagerPreflight();
    }

    public function testTheSettingIsReadAsTheEngineReadsItsVariable(): void
    {
        foreach ([true, 1, '1', 'true', 'TRUE', ' yes '] as $on) {
            self::assertTrue(OpenReceiveServiceProvider::spendOverride($on), var_export($on, true));
        }
        foreach ([false, 0, '0', 'false', 'no', '', null, 'off', 'on', 'flase', 2, 1.5, ['yes']] as $off) {
            self::assertFalse(OpenReceiveServiceProvider::spendOverride($off), var_export($off, true));
        }
    }

    public function testTheShippedConfigDoesNotCastTheVariableToABoolean(): void
    {
        // (bool) "no" is true. The file hands the text over, and the provider reads it.
        $before = $_SERVER['OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC'] ?? null;
        $_SERVER['OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC'] = 'no';
        try {
            $shipped = require __DIR__ . '/../config/openreceive.php';
        } finally {
            if ($before === null) { unset($_SERVER['OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC']); } else { $_SERVER['OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC'] = $before; }
        }
        self::assertFalse(OpenReceiveServiceProvider::spendOverride($shipped['allow_spend_capable_wallet']));
    }

    public function testOutsideProductionTheWalletIsBuiltLazily(): void
    {
        $this->app['env'] = 'local';
        $this->app->make('config')->set('openreceive.eager_preflight', true);
        self::assertFalse((new OpenReceiveServiceProvider($this->app))->shouldPreflightEagerly());
    }
}
