<?php
declare(strict_types=1);

namespace {
    // Stand-ins from the sibling test files: the wpdb and wp_options fakes.
    require_once __DIR__ . '/AvailabilityTest.php';
    require_once __DIR__ . '/ConfigurationTest.php';
    require_once __DIR__ . '/SecretsTest.php';

    if (!class_exists('WC_Payment_Gateway')) {
        // What Gateway reads from WooCommerce's base class. Only these tests
        // reach it: Plugin's gateway registration never runs here.
        class WC_Payment_Gateway
        {
            public array $settings = [];
            public array $form_fields = [];

            public function is_available() { return true; }
            public function admin_options() { echo '<table class="form-table"></table>'; }
            public function get_post_data(): array { return []; }
            public function get_field_value($key, $field, $post_data = []) { return null; }
        }
    }
    if (!function_exists('wc_get_logger')) {
        // The store's log, as Plugin::logError writes to it.
        function wc_get_logger(): object
        {
            return new class {
                public function error(string $message, array $context = []): void { \OpenReceive\WP\StoreGatewayTest::$logged[] = $message; }
            };
        }
    }
    if (!defined('HOUR_IN_SECONDS')) { define('HOUR_IN_SECONDS', 3600); }
    if (!class_exists('WC_Admin_Settings')) {
        final class WC_Admin_Settings
        {
            public static array $errors = [];

            public static function add_error($text): void { self::$errors[] = $text; }
        }
    }
}

namespace OpenReceive\WP {

use PHPUnit\Framework\TestCase;

function esc_html(string $text): string
{
    StoreGatewayTest::$escaped[] = $text;
    return $text;
}
function add_settings_error(string $setting, string $code, string $message): void { StoreGatewayTest::$notices[] = $message; StoreGatewayTest::$noticeCodes[] = $code; }
function wp_verify_nonce(string $nonce, string $action): int { return 1; }
function sanitize_text_field(string $value): string { return $value; }
function wp_unslash(mixed $value): mixed { return $value; }
function current_user_can(string $capability): bool { return true; }
function set_transient(string $name, mixed $value, int $seconds = 0): bool { ConfigurationTest::$transients[$name] = $value; return true; }
function esc_html__(string $text, string $domain = 'default'): string { return $text; }
function esc_attr__(string $text, string $domain = 'default'): string { return $text; }
function esc_attr(string $text): string { return $text; }
function esc_url(string $url): string { return $url; }
function wp_nonce_field(string $action, string $name): void { echo '<input type="hidden" name="' . $name . '">'; }

/**
 * The two stores' gateway classes, without WordPress: each checks availability
 * and saves its settings its own way, and the helpers they call have their own
 * tests. These pin that the classes really call them.
 */
final class StoreGatewayTest extends TestCase
{
    public static array $escaped = [];
    public static array $notices = [];
    public static array $noticeCodes = [];
    public static array $logged = [];
    private const HEX = 'b889ff5b1513b641e2a139f661a661364979c5beee91842f8f0ef42ab558e9d4';

    protected function setUp(): void
    {
        if (!defined('AUTH_KEY')) { define('AUTH_KEY', 'unit-test-auth-key'); }
        if (!defined('SECURE_AUTH_KEY')) { define('SECURE_AUTH_KEY', 'unit-test-secure-auth-key'); }
        $GLOBALS['wpdb'] = new \wpdb();
        AvailabilityTest::$settings = [];
        ConfigurationTest::$writes = [];
        ConfigurationTest::$transients = [];
        self::$escaped = [];
        self::$notices = [];
        self::$logged = [];
        \WC_Admin_Settings::$errors = [];
        Plugin::resetEngine();
    }

    protected function tearDown(): void
    {
        $_POST = [];
        AvailabilityTest::$settings = [];
        Plugin::resetEngine();
    }

    private function gateway(array $settings): Gateway
    {
        $gateway = (new \ReflectionClass(Gateway::class))->newInstanceWithoutConstructor();
        $gateway->settings = $settings;
        return $gateway;
    }

    /**
     * The WooCommerce "no payment methods available" report: the availability
     * check built the engine, so a slow relay hid the gateway from an order
     * that worked minutes before. A relay that does not resolve must not.
     */
    public function testTheWooCommerceGatewayStaysAvailableWhenTheRelayIsUnreachable(): void
    {
        AvailabilityTest::$settings = ['nwc_uri' => Secrets::encrypt('nostr+walletconnect://' . self::HEX . '?relay=wss%3A%2F%2Frelay.example.invalid&secret=' . self::HEX)];
        $started = microtime(true);

        self::assertTrue($this->gateway([])->is_available());

        self::assertLessThan(0.5, microtime(true) - $started, 'no relay handshake or price request was attempted');
        self::assertNull((new \ReflectionProperty(Plugin::class, 'engine'))->getValue(), 'no engine, so no wallet preflight');
    }

    public function testAFailedWooCommerceSaveNamesTheReasonNotJustTheCodes(): void
    {
        $gateway = $this->gateway(['enabled' => 'yes', 'nwc_uri' => Secrets::encrypt('not-a-wallet-code')]);

        self::assertFalse($gateway->process_admin_options());

        self::assertCount(1, \WC_Admin_Settings::$errors);
        self::assertStringStartsWith('OpenReceive settings were not saved. Check the receive-only NWC code', \WC_Admin_Settings::$errors[0]);
        self::assertStringContainsString('nostr+walletconnect', \WC_Admin_Settings::$errors[0], 'the reason follows the lead sentence');
        self::assertSame([], ConfigurationTest::$writes, 'nothing was saved');
    }

    public function testAFailedEddSaveShowsTheEscapedReason(): void
    {
        $_POST = ['openreceive_edd_nonce' => 'nonce', 'openreceive' => ['nwc_uri' => 'not-a-wallet-code']];

        self::assertSame(['kept' => true], EddGateway::save(['kept' => true]));

        self::assertCount(1, self::$notices);
        self::assertStringStartsWith('OpenReceive settings were not saved:', self::$notices[0]);
        self::assertStringContainsString('nostr+walletconnect', self::$notices[0]);
        self::assertSame(self::$notices, self::$escaped, 'Easy Digital Downloads prints the notice as HTML, so it is escaped first');
        self::assertSame([], ConfigurationTest::$writes, 'nothing was saved');
    }

    /** Every saved code, as the site finds them after its keys (salts) in wp-config.php changed. */
    private function settingsTheSiteCanNoLongerRead(array $more = []): array
    {
        $this->sealed = [\SecretsTest::sealedUnderOtherKeys('nostr+walletconnect://lost-wallet-code'), \SecretsTest::sealedUnderOtherKeys('lightning+swapconnect://lost-swap-code')];
        return ['nwc_uri' => $this->sealed[0], 'lsc_uri_primary' => $this->sealed[1], ...$more];
    }

    /** Neither a code, nor what is saved of one, nor the site's keys. */
    private function assertNoCodeOrKey(string $text): void
    {
        foreach (['lost-wallet-code', 'lost-swap-code', AUTH_KEY, SECURE_AUTH_KEY, ...$this->sealed] as $secret) {
            self::assertStringNotContainsString($secret, $text);
        }
    }

    /** @var list<string> */
    private array $sealed = [];

    /**
     * After the keys changed, the settings page threw before it printed the
     * form (the Doctor panel read the codes unguarded), so the code could not
     * be entered again. Both stores' pages render, and say what to do.
     */
    public function testTheSettingsPagesRenderAndSayTheSavedCodeMustBeEnteredAgain(): void
    {
        AvailabilityTest::$settings = $this->settingsTheSiteCanNoLongerRead(['enabled' => 'yes']);
        $GLOBALS['wpdb']->schemaVersion = null;

        ob_start();
        try { $this->gateway(AvailabilityTest::$settings)->admin_options(); } finally { $woo = (string) ob_get_clean(); }
        ob_start();
        try { EddGateway::settings(); } finally { $edd = (string) ob_get_clean(); }

        foreach ([$woo, $edd] as $page) {
            self::assertStringContainsString('OpenReceive can no longer read what was saved here: NWC code, Lightning Swap Connect code.', $page);
            self::assertStringContainsString('Enter it again below and save.', $page);
            self::assertStringContainsString('OpenReceive Doctor', $page, 'the page was printed to its end');
            self::assertStringContainsString('NWC_URI: saved, but can no longer be read', $page);
            self::assertStringContainsString('Credentials: FAILED — The saved NWC_URI and LSC_URI_PRIMARY codes can no longer be read', $page);
            $this->assertNoCodeOrKey($page);
        }
        self::assertStringContainsString('<table class="form-table"></table>', $woo, 'the form is there to enter the code in');
        self::assertStringContainsString('name="openreceive[nwc_uri]" value="" autocomplete="new-password" spellcheck="false" placeholder="Can no longer be read: enter it again"', $edd);
    }

    public function testDoctorReportsAnUnreadableCodeAsAFailedCheck(): void
    {
        AvailabilityTest::$settings = $this->settingsTheSiteCanNoLongerRead();
        $GLOBALS['wpdb']->schemaVersion = null;

        foreach ([true, false] as $admin) {
            $report = Plugin::diagnosticReport($admin);
            self::assertFalse($report['ok'], 'wp openreceive doctor exits non-zero');
            self::assertNotSame([], preg_grep('/\ACredentials: FAILED — The saved NWC_URI and LSC_URI_PRIMARY codes can no longer be read/', $report['lines']));
            self::assertContains('NWC_URI: saved, but can no longer be read', $report['lines']);
            self::assertContains('LSC_URI_BACKUP: unset', $report['lines']);
            $this->assertNoCodeOrKey(implode("\n", $report['lines']));
        }
    }

    public function testCheckoutLeavesTheGatewayOutAndTheBackstopSkipsWithOneLogLine(): void
    {
        AvailabilityTest::$settings = $this->settingsTheSiteCanNoLongerRead(['enabled' => 'yes']);

        self::assertFalse($this->gateway([])->is_available());
        $gateways = [EddGateway::ID => ['admin_label' => 'OpenReceive (Bitcoin Lightning)']];
        self::assertSame([], EddGateway::available($gateways));

        // The every-minute backstop: three runs, no throw, no engine, one line.
        Plugin::reconcile();
        Plugin::reconcile();
        Plugin::reconcile();
        self::assertNull((new \ReflectionProperty(Plugin::class, 'engine'))->getValue(), 'no wallet was asked');
        self::assertCount(1, self::$logged);
        self::assertStringContainsString('The saved NWC_URI code can no longer be read', self::$logged[0]);
        $this->assertNoCodeOrKey(self::$logged[0]);

        // A site that never had a code stays silent, as before.
        self::$logged = [];
        ConfigurationTest::$transients = [];
        AvailabilityTest::$settings = [];
        Plugin::reconcile();
        self::assertSame([], self::$logged);
    }

    public function testSettingsStillSaveWhileASavedCodeCannotBeRead(): void
    {
        // Not enabled: the title or the off switch saves, and the saved values are left as they are.
        $settings = $this->settingsTheSiteCanNoLongerRead(['enabled' => 'no']);
        self::assertTrue($this->gateway($settings)->process_admin_options());
        self::assertSame([], \WC_Admin_Settings::$errors);
        self::assertSame([['woocommerce_openreceive_settings', $settings]], ConfigurationTest::$writes);

        // Enabled, and no new wallet code entered: refused, with the reason.
        ConfigurationTest::$writes = [];
        self::assertFalse($this->gateway([...$settings, 'enabled' => 'yes'])->process_admin_options());
        self::assertStringContainsString('The saved NWC_URI code can no longer be read', \WC_Admin_Settings::$errors[0]);
        self::assertSame([], ConfigurationTest::$writes);
    }

    /**
     * The wallet code entered again is the code the site uses, while a swap
     * code that still cannot be read is simply not there. Before, the swap
     * code's decryption failure stopped the service, and so the save.
     */
    public function testAReenteredWalletCodeWorksWhileTheSwapCodeStillCannotBeRead(): void
    {
        $code = 'nostr+walletconnect://' . self::HEX . '?relay=wss%3A%2F%2Frelay.example.invalid&secret=' . self::HEX;
        $settings = Configuration::withSecret($this->settingsTheSiteCanNoLongerRead(), 'nwc_uri', $code);
        self::assertSame(['LSC_URI_PRIMARY'], Secrets::unreadable($settings));
        // The relay does not resolve: the wallet's details come from the ten-minute cache, as on a checkout request.
        ConfigurationTest::$transients['openreceive_wallet_info'] = [
            'key' => hash_hmac('sha256', $code, wp_salt('auth')),
            'info' => ['methods' => ['make_invoice', 'list_transactions'], 'encryption' => ['nip44_v2']],
        ];

        $service = Plugin::service($settings, live: false);

        self::assertSame(['make_invoice', 'list_transactions'], $service->nwcClient()->preflight()['methods']);
        self::assertSame([], $service->swapProviders(), 'no swaps until the swap code is entered again');
        AvailabilityTest::$settings = $settings;
        self::assertTrue(Plugin::checkoutAvailable('USD'));
    }

    /** The store adds its own "Settings updated." under this id after every Save, and skips a duplicate id. */
    public function testAFailedEddSaveTakesTheIdOfTheStoresSuccessNotice(): void
    {
        self::$noticeCodes = [];
        $_POST = ['openreceive_edd_nonce' => 'nonce', 'openreceive' => ['nwc_uri' => 'not-a-wallet-code']];
        EddGateway::save([]);
        self::assertSame(['edd-notices'], self::$noticeCodes);
    }
}
}
