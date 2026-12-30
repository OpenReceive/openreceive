<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart\Tests;

use OpenReceiveLiteCart\SettingsPage;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/LiteCart.php';

/**
 * Who may replace the wallet code. LiteCart asks a payment module for its
 * settings on the shop's checkout pages too, where it has checked nobody's
 * permission, so the settings page checks the backend user and the form
 * token itself, by LiteCart's own rules.
 */
final class SettingsPageTest extends TestCase
{
    private const MODULE = 'pm_openreceive';
    private const CODE = 'nostr+walletconnect://another-wallet?relay=wss://relay.example&secret=its-secret';
    private const ADMINISTRATOR = ['id' => '1', 'username' => 'admin', 'apps' => [], 'widgets' => []];

    /** @var list<array<string, string>> what was handed on to be checked with the wallet and saved */
    private array $saved = [];

    protected function setUp(): void
    {
        (new \ReflectionProperty(SettingsPage::class, 'done'))->setValue(null, false);
        \user::$data = self::ADMINISTRATOR;
        \settings::$values = ['csrf_protection' => '1'];
        \notices::$added = [];
        $_SERVER = ['REQUEST_METHOD' => 'POST'] + $_SERVER;
        unset($_SERVER['HTTP_X_CSRF_TOKEN']);
        // What LiteCart's settings form posts. The same body reaches the module on the shop's
        // order route, /order_process?doc=edit_payment&module_id=pm_openreceive.
        $_GET = ['app' => 'modules', 'doc' => 'edit_payment', 'module_id' => self::MODULE];
        $_POST = ['save' => 'true', 'csrf_token' => \session::$token, 'settings' => ['status' => '1', 'nwc_uri' => self::CODE, 'lsc_uri_primary' => '', 'name' => 'Bitcoin']];
    }

    protected function tearDown(): void
    {
        $_GET = [];
        $_POST = [];
        unset($_SERVER['REQUEST_METHOD'], $_SERVER['HTTP_X_CSRF_TOKEN']);
        \user::$data = null;
    }

    private function post(): void
    {
        SettingsPage::takePostedCodes(self::MODULE, function (array $codes): void {
            $this->saved[] = $codes;
        });
    }

    /** @param array<string, mixed> $modules */
    private static function limitedTo(array $modules): array
    {
        return ['id' => '7', 'username' => 'support', 'apps' => ['orders' => ['status' => '1', 'docs' => ['orders', 'edit_order']]] + $modules, 'widgets' => []];
    }

    public function testAFullAdministratorSavesANewWalletCode(): void
    {
        $this->post();

        self::assertSame([['nwc_uri' => self::CODE, 'lsc_uri_primary' => '']], $this->saved);
        self::assertSame('', $_POST['settings']['nwc_uri'], 'LiteCart never reads the code: it would keep it as plain text');
        self::assertSame('Bitcoin', $_POST['settings']['name']);
        self::assertArrayHasKey('save', $_POST, 'LiteCart saves the other settings');
        self::assertSame([], \notices::$added);
    }

    /** @return iterable<string, array{0: array<string, mixed>|null}> */
    public static function usersWithoutThePermission(): iterable
    {
        yield 'a backend user limited to other apps' => [self::limitedTo([])];
        yield 'the Modules app on their list, but switched off' => [self::limitedTo(['modules' => ['status' => '0', 'docs' => ['payment', 'edit_payment']]])];
        yield 'the Modules app without the payment settings page' => [self::limitedTo(['modules' => ['status' => '1', 'docs' => ['payment', 'jobs', 'edit_job']]])];
        yield 'the Modules app with no pages' => [self::limitedTo(['modules' => ['status' => '1']])];
        yield 'nobody signed in, as LiteCart keeps that' => [['id' => null, 'username' => null, 'apps' => [], 'widgets' => []]];
        yield 'no user at all' => [null];
    }

    /** @param array<string, mixed>|null $user */
    #[DataProvider('usersWithoutThePermission')]
    public function testAUserLiteCartWouldNotShowThePageToCannotReplaceTheWalletCode(?array $user): void
    {
        \user::$data = $user;

        self::assertFalse(SettingsPage::mayEditPaymentModules());
        $this->post();

        self::assertSame([], $this->saved, 'the wallet code was handed on to be saved');
        self::assertSame('', $_POST['settings']['nwc_uri'], 'and the typed code is dropped, not left for LiteCart');
        self::assertSame([], \notices::$added);
    }

    /** @return iterable<string, array{0: array<string, string>}> */
    public static function addressesThatAreNotTheSettingsPage(): iterable
    {
        yield 'the shop\'s order route, which carries no app' => [['doc' => 'edit_payment', 'module_id' => self::MODULE]];
        yield 'another backend app' => [['app' => 'orders', 'doc' => 'edit_payment', 'module_id' => self::MODULE]];
    }

    /** @param array<string, string> $address */
    #[DataProvider('addressesThatAreNotTheSettingsPage')]
    public function testOnlyTheModulesAppsPageSavesACode(array $address): void
    {
        // Even a full administrator with a good token: LiteCart's settings form posts to ?app=modules only.
        $_GET = $address;
        $this->post();

        self::assertSame([], $this->saved);
        self::assertSame('', $_POST['settings']['nwc_uri'], 'the typed code is dropped, not left for LiteCart');
    }

    public function testALimitedUserWithThePaymentSettingsPageSaves(): void
    {
        \user::$data = self::limitedTo(['modules' => ['status' => '1', 'docs' => ['payment', 'edit_payment']]]);

        self::assertTrue(SettingsPage::mayEditPaymentModules());
        $this->post();

        self::assertCount(1, $this->saved);
    }

    public function testAnAdministratorsFormWithoutItsTokenIsRefused(): void
    {
        unset($_POST['csrf_token']);
        $this->post();
        self::assertSame([], $this->saved, 'no token');

        (new \ReflectionProperty(SettingsPage::class, 'done'))->setValue(null, false);
        $_POST['settings']['nwc_uri'] = self::CODE;
        $_POST['csrf_token'] = 'another-sessions-token';
        $this->post();
        self::assertSame([], $this->saved, 'another session\'s token');
        self::assertSame('', $_POST['settings']['nwc_uri']);
    }

    public function testTheTokenMayComeInLiteCartsRequestHeader(): void
    {
        unset($_POST['csrf_token']);
        $_SERVER['HTTP_X_CSRF_TOKEN'] = \session::$token;

        $this->post();

        self::assertCount(1, $this->saved);
    }

    public function testAShopThatSwitchedFormTokensOffHasNoneToCheck(): void
    {
        \settings::$values = ['csrf_protection' => '0'];
        unset($_POST['csrf_token']);

        $this->post();

        self::assertCount(1, $this->saved, 'as LiteCart\'s own settings page behaves then');
    }

    public function testAnotherModulesFormIsLeftAlone(): void
    {
        $_GET['module_id'] = 'pm_cod';

        $this->post();

        self::assertSame([], $this->saved);
        self::assertSame(self::CODE, $_POST['settings']['nwc_uri']);
    }

    public function testAWalletThatRefusesTheCodeStopsLiteCartsSaveAndSaysWhyWithoutTheCode(): void
    {
        SettingsPage::takePostedCodes(self::MODULE, static function (array $codes): never {
            throw new \RuntimeException("The wallet behind {$codes['nwc_uri']} can send money.");
        });

        self::assertArrayNotHasKey('save', $_POST);
        self::assertSame([['errors', 'OpenReceive saved nothing: The wallet behind [REDACTED_NWC] can send money.']], \notices::$added);
    }
}
