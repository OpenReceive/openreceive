<?php
declare(strict_types=1);
namespace OpenReceive\WP;
defined('ABSPATH') || exit;

use Nyholm\Psr7\ServerRequest;
use OpenReceive\Nwc\NostrPhpNwcReceiveClient;
use OpenReceive\Nwc\Uri;
use OpenReceive\Rates\Rates;
use OpenReceive\Server\Engine;
use OpenReceive\Server\Psr15Handler;
use OpenReceive\Server\RequestHandler;
use OpenReceive\Server\ReturnAttempts;
use OpenReceive\Server\Doctor as CoreDoctor;
use OpenReceive\Server\Service;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Swap\SwapProvider;

final class Plugin
{
    public const INSTALLED_OPTION = 'openreceive_installed_version';
    private const HOSTING_URL = 'https://openreceive.org/guides/wordpress-hosting';

    private static ?Engine $engine = null;

    public static function activate(bool $network = false): void
    {
        if ($network && is_multisite()) {
            foreach (get_sites(['fields' => 'ids', 'number' => 0]) as $id) {
                switch_to_blog($id);
                try { self::install(); } finally { restore_current_blog(); }
            }
        } else { self::install(); }
        // Activation never blocks. WP-CLI has no Plugins screen to show the notice.
        if (defined('WP_CLI') && WP_CLI && self::missingRequirements() !== []) {
            \WP_CLI::warning(self::requirementsMessage(self::missingRequirements()) . ' See ' . self::HOSTING_URL);
        }
    }

    /**
     * Creates the tables on activation, and again on the first load after an
     * update or once a missing requirement is fixed. The statements are
     * idempotent. A failure leaves the version marker unset, so the next load
     * retries and Doctor reports the schema.
     */
    public static function install(): void
    {
        global $wpdb;
        if (self::missingRequirements() !== []) { return; }
        try {
            $db = new WpdbConnection($wpdb);
            foreach (PaymentsSchema::statements('mysql', $wpdb->prefix . 'openreceive_payments', $wpdb->prefix . 'openreceive_meta') as $sql) {
                // MySQL's server default may be MyISAM; settlement needs transactions.
                if (str_starts_with($sql, 'CREATE TABLE')) { $sql .= ' ENGINE=InnoDB ' . $wpdb->get_charset_collate(); }
                $db->execute($sql);
            }
            update_option(self::INSTALLED_OPTION, OPENRECEIVE_PLUGIN_VERSION, true);
        } catch (\Throwable) { /* Doctor reports the missing schema. */ }
    }

    /**
     * What this site lacks to run OpenReceive; empty when it can run. Hosts
     * such as WordPress Playground lack all of it, so the plugin activates,
     * stays idle and says why instead of failing. Boot calls this before
     * `init`, so it answers keys and requirementsMessage() translates them.
     *
     * @return list<string>
     */
    public static function missingRequirements(): array
    {
        return array_keys(array_filter([
            '64-bit' => PHP_INT_SIZE < 8,
            'gmp' => !extension_loaded('gmp'),
            'sodium' => !extension_loaded('sodium'),
            // The SQLite Database Integration drop-in defines DB_ENGINE.
            'mysql' => defined('DB_ENGINE') && DB_ENGINE === 'sqlite',
        ]));
    }

    /** @param list<string> $missing keys from missingRequirements() */
    public static function requirementsMessage(array $missing): string
    {
        $phrases = [
            '64-bit' => __('64-bit PHP', 'openreceive'),
            'gmp' => __('the PHP GMP extension', 'openreceive'),
            'sodium' => __('the PHP sodium extension', 'openreceive'),
            'mysql' => __('a MySQL or MariaDB database', 'openreceive'),
        ];
        /* translators: %s: the missing requirements, such as "the PHP GMP extension and the PHP sodium extension". */
        return sprintf(__('OpenReceive is not running: this site needs %s.', 'openreceive'), wp_sprintf('%l', array_map(static fn (string $key): string => $phrases[$key], $missing)));
    }

    /**
     * Admin notices appear only where a merchant manages OpenReceive: the
     * Plugins screen, WooCommerce settings and Easy Digital Downloads
     * settings. $message returns escaped HTML, or null when there is nothing
     * to report.
     */
    private static function notice(string $capability, callable $message): void
    {
        add_action('admin_notices', static function () use ($capability, $message): void {
            $screen = get_current_screen();
            if ($screen === null || !in_array($screen->id, ['plugins', 'woocommerce_page_wc-settings', 'download_page_edd-settings'], true) || !current_user_can($capability)) { return; }
            $html = $message();
            if ($html !== null) { echo '<div class="notice notice-error"><p>' . wp_kses_post($html) . '</p></div>'; }
        });
    }

    public static function deactivate(bool $network = false): void
    {
        if ($network && is_multisite()) {
            foreach (get_sites(['fields' => 'ids', 'number' => 0]) as $id) {
                switch_to_blog($id);
                try { self::deactivate(); } finally { restore_current_blog(); }
            }
        } else {
            if (function_exists('as_unschedule_all_actions')) { as_unschedule_all_actions('openreceive_reconcile', [], 'openreceive'); }
            wp_clear_scheduled_hook('openreceive_reconcile');
        }
    }

    public static function boot(): void
    {
        if (defined('WP_CLI') && WP_CLI) {
            \WP_CLI::add_command('openreceive configure', [new Cli(), 'configure']);
            \WP_CLI::add_command('openreceive doctor', [new Cli(), 'doctor']);
        }
        $missing = self::missingRequirements();
        if ($missing !== []) {
            self::notice('activate_plugins', static fn (): string => esc_html(self::requirementsMessage($missing))
                . ' <a href="' . esc_url(self::HOSTING_URL) . '">' . esc_html__('WordPress hosting requirements', 'openreceive') . '</a>');
            return;
        }
        if (get_option(self::INSTALLED_OPTION) !== OPENRECEIVE_PLUGIN_VERSION) { self::install(); }
        $woocommerce = StoreHost::woocommerce();
        $edd = StoreHost::edd();
        if (!$woocommerce && !$edd) {
            self::notice('activate_plugins', static fn (): string => esc_html__('OpenReceive needs WooCommerce or Easy Digital Downloads installed and active.', 'openreceive'));
            return;
        }
        if ($woocommerce) { self::bootWooCommerce(); }
        if ($edd) { EddGateway::register(); }
        add_action('rest_api_init', [self::class, 'routes']);
        // WooCommerce bundles Action Scheduler; Easy Digital Downloads alone has WP-Cron.
        add_action('action_scheduler_init', static function (): void {
            wp_clear_scheduled_hook('openreceive_reconcile');
            if (!as_has_scheduled_action('openreceive_reconcile', [], 'openreceive')) {
                as_schedule_recurring_action(time() + 60, 60, 'openreceive_reconcile', [], 'openreceive', true);
            }
        });
        add_filter('cron_schedules', static fn (array $schedules): array => $schedules + ['openreceive_minute' => ['interval' => 60, 'display' => 'Every minute (OpenReceive)']]);
        add_action('init', static function (): void {
            if (!function_exists('as_schedule_recurring_action') && !wp_next_scheduled('openreceive_reconcile')) {
                wp_schedule_event(time() + 60, 'openreceive_minute', 'openreceive_reconcile');
            }
        });
        add_action('openreceive_reconcile', [self::class, 'reconcile']);
        add_action('wp_initialize_site', static function ($site): void {
            if (is_plugin_active_for_network(plugin_basename(OPENRECEIVE_PLUGIN_FILE))) {
                switch_to_blog($site->blog_id);
                try { self::install(); } finally { restore_current_blog(); }
            }
        }, 20);
        if (defined('WP_CLI') && WP_CLI) {
            \WP_CLI::add_command('openreceive reconcile', static function (): void { self::reconcile(); \WP_CLI::success('Reconciliation complete.'); });
            \WP_CLI::add_command('openreceive notifications', static function (): void { self::engine()->notificationsWorker()->run(); });
            \WP_CLI::add_command('openreceive test-invoice', [new Cli(), 'test_invoice']);
        }
    }

    private static function bootWooCommerce(): void
    {
        // Reject unsupported secret writes before WooCommerce mutates any settings.
        add_filter('rest_pre_dispatch', static function ($result, $server, $request) {
            if (in_array($request->get_method(), ['POST', 'PUT', 'PATCH'], true)
                && preg_match('#^/wc/v[0-9]+/payment_gateways/openreceive/?$#', $request->get_route())) {
                $settings = $request->get_param('settings');
                if (is_array($settings) && array_intersect(array_keys($settings), array_keys(Secrets::FIELDS)) !== []) {
                    return new \WP_Error('openreceive_credentials_cli_required', 'Use wp openreceive configure with stdin, or the OpenReceive admin settings form, to change encrypted credentials.', ['status' => 400]);
                }
            }
            return $result;
        }, 10, 3);
        add_filter('woocommerce_payment_gateways', static function (array $gateways): array { $gateways[] = Gateway::class; return $gateways; });
        self::notice('manage_woocommerce', static function (): ?string {
            if ((get_option('woocommerce_openreceive_settings', [])['enabled'] ?? 'no') !== 'yes') { return null; }
            try {
                self::repository();
                self::engine()->service()->listRates(['currencies' => [get_woocommerce_currency()]]);
                return null;
            } catch (\Throwable) {
                return esc_html__('OpenReceive is unavailable. Check its Doctor panel for wallet permissions, database schema and a working price feed for the store currency.', 'openreceive');
            }
        });
        add_action('template_redirect', [Gateway::class, 'prepareReceipt']);
        // A closed order's own pages. WooCommerce fires the first two only once it
        // has decided to show the order to this visitor; the third is the pay page,
        // which then says only that the order cannot be paid for.
        add_action('woocommerce_before_thankyou', [Gateway::class, 'closedOrderPage']);
        add_action('woocommerce_view_order', [Gateway::class, 'closedOrderPage'], 5);
        add_action('after_woocommerce_pay', [Gateway::class, 'closedPayPage']);
        add_action('woocommerce_blocks_loaded', static function (): void {
            add_action('woocommerce_blocks_payment_method_type_registration', static function ($registry): void { $registry->register(new BlocksIntegration()); });
        });
    }

    public static function resetEngine(): void { self::$engine = null; }

    /**
     * The fake wallet behind the repository's Docker tests. Release archives
     * omit DemoWallet, so on a store the constant alone enables nothing.
     */
    public static function testkit(): bool
    {
        return defined('OPENRECEIVE_DEMO_WALLET') && OPENRECEIVE_DEMO_WALLET === 'testkit' && class_exists(DemoWallet::class);
    }

    /**
     * Whether checkout offers OpenReceive. Stores ask on every page that lists
     * payment methods, so this makes no network call: a relay or price feed
     * that is slow for a moment must not hide the method from an order that
     * worked minutes before. Paying then shows the payer the error with Try
     * again. Only local state counts: a wallet code is set (or the testkit
     * runs), the tables are there, and the price feeds quote the currency. The
     * plugin always uses the default feeds, which are asked for
     * Rates::PRICE_FEED_VS_CURRENCIES only.
     */
    public static function checkoutAvailable(string $currency): bool
    {
        try {
            $code = trim(Secrets::environment()['NWC_URI']);
            if ($code === '' && !self::testkit()) { return false; }
            if ($code !== '') { Uri::parse($code); }
            self::repository();
        } catch (\Throwable) { return false; }
        return in_array(strtolower(trim($currency)), explode(',', Rates::PRICE_FEED_VS_CURRENCIES), true);
    }

    /**
     * Whether an order in this currency can be priced: the price feeds quote
     * it, or it is bitcoin itself. An order keeps the currency it was placed
     * in, whatever the store sells in today.
     */
    public static function canPrice(string $currency): bool
    {
        return in_array(strtoupper(trim($currency)), ['BTC', 'SAT', 'SATS'], true) || Rates::isQuotedFiatCurrency($currency);
    }

    /**
     * The currencies the service prices: every one the price feeds quote, not
     * only the store's own today. A store's currency can change, and a
     * multi-currency plugin places orders in others; each order is priced in
     * its own.
     *
     * @return list<string>
     */
    public static function priceCurrencies(): array
    {
        return array_values(array_unique([...StoreHost::currencies(), ...explode(',', strtoupper(Rates::PRICE_FEED_VS_CURRENCIES))]));
    }

    /**
     * The order's currency cannot be priced, so there is no invoice to show:
     * one line with the way to another payment method, and one line in the
     * store's log. $payUrl is where the payer chooses a method, or ''.
     */
    public static function unpriceable(string $order, string $currency, string $payUrl): void
    {
        self::logError(sprintf('Order %s is in %s, which OpenReceive cannot price (https://openreceive.org/guides/currencies), so its payment page offers no invoice.', $order, $currency));
        echo '<p>' . esc_html__('This payment method is not available for this order.', 'openreceive');
        if ($payUrl !== '') { echo ' <a href="' . esc_url($payUrl) . '">' . esc_html__('Choose another payment method', 'openreceive') . '</a>'; }
        echo '</p>';
    }

    /**
     * The order's swaps that may still owe the payer a refund, newest first,
     * without the attempt the checkout on the same page resumes. None when the
     * attempts cannot be read.
     *
     * @return list<string> payment hashes
     */
    public static function refundableSwaps(string $reference, ?string $except = null): array
    {
        try { return ReturnAttempts::refundableSwapAttempts(self::repository(), $reference, $except); }
        catch (\Throwable) { return []; }
    }

    /**
     * One refund screen per swap and nothing around it: each element asks the
     * swap provider, and stays off the page unless that swap has a refund to
     * give. $token prints the nonce the element sends, on a page that has no
     * checkout to print it.
     *
     * @param list<string> $hashes
     */
    public static function refundScreens(string $reference, array $hashes, bool $token = false): void
    {
        if ($hashes === []) { return; }
        if ($token) { echo '<meta name="csrf-token" content="' . esc_attr(wp_create_nonce('wp_rest')) . '">'; }
        foreach ($hashes as $hash) {
            echo '<openreceive-checkout refund-only reference="' . esc_attr($reference) . '" prefix="' . esc_url(untrailingslashit(rest_url('openreceive/v1'))) . '" csrf-header="X-WP-Nonce" resume-payment-hash="' . esc_attr($hash) . '"></openreceive-checkout>';
        }
    }

    public static function repository(): SqlPaymentRepository
    {
        global $wpdb;
        $repo = new SqlPaymentRepository(new WpdbConnection($wpdb), null, $wpdb->prefix . 'openreceive_payments', $wpdb->prefix . 'openreceive_meta');
        // Fail closed also for missing/corrupt schema markers, not just newer schemas.
        $version = $repo->meta()->storedSchemaVersion();
        if ($version !== PaymentsSchema::SCHEMA_VERSION) { throw new \RuntimeException('OpenReceive tables are missing or from another plugin version. Check that the WordPress database user can create tables, then reload this page.'); }
        return $repo;
    }

    /**
     * PHP builds the service on every request, and its receive-only preflight
     * is a relay round trip (`get_info`), so requests reuse the last live
     * answer for ten minutes (Laravel's CachedWalletInfo does the same).
     * Saving settings and doctor pass $live and always ask the wallet. The
     * entry is keyed to the code, so a new code is never served stale info.
     */
    public static function service(?array $settings = null, bool $live = true): Service
    {
        if (self::testkit()) { return DemoWallet::service(); }
        $env = Secrets::environment($settings);
        // A wallet code that can no longer be read says so, rather than "no code".
        // phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped -- The message is plain text for the log and WP-CLI; every page that prints it escapes it.
        if (in_array('NWC_URI', Secrets::unreadable($settings), true)) { throw new \RuntimeException(Secrets::unreadableMessage(['NWC_URI'])); }
        $currencies = self::priceCurrencies();
        $key = static fn (): string => hash_hmac('sha256', trim($env['NWC_URI']), wp_salt('auth'));
        $cached = $live ? false : get_transient('openreceive_wallet_info');
        if (is_array($cached) && ($cached['key'] ?? null) === $key()) {
            $client = new NostrPhpNwcReceiveClient(trim($env['NWC_URI']));
            $client->primeInfo($cached['info']);
            return new Service($client, priceCurrencies: $currencies, env: $env, http: new WpHttpTransport(), sharedCache: new WpTransientsCache());
        }
        $service = Service::fromEnvironment($env, $currencies, http: new WpHttpTransport(), sharedCache: new WpTransientsCache(), walletInfoCacheSeconds: 0);
        set_transient('openreceive_wallet_info', ['key' => $key(), 'info' => $service->nwcClient()->preflight()], 10 * MINUTE_IN_SECONDS);
        return $service;
    }

    public static function engine(): Engine
    {
        if (self::$engine === null) {
            $settings = get_option('woocommerce_openreceive_settings', []);
            self::$engine = new Engine(new StoreHost(), self::repository(), self::service(live: false),
                rateLimiting: ($settings['rate_limiting'] ?? 'no') === 'yes',
                clientIp: static fn (): ?string => isset($_SERVER['REMOTE_ADDR']) ? sanitize_text_field(wp_unslash($_SERVER['REMOTE_ADDR'])) : null,
                logger: new WpLogger(),
                prefix: '/openreceive/v1');
        }
        return self::$engine;
    }

    public static function reconcile(): void
    {
        // Repair does not need a working wallet connection.
        StoreHost::repair();
        // Before a wallet is configured there is nothing to scan, and the scheduled run must not fail every minute.
        if (Secrets::environment()['NWC_URI'] === '' && !self::testkit()) {
            // A code that was saved and can no longer be read stops every payment: say so, once an hour, not once a minute.
            if (in_array('NWC_URI', Secrets::unreadable(), true) && get_transient('openreceive_unreadable_code_logged') === false) {
                set_transient('openreceive_unreadable_code_logged', '1', HOUR_IN_SECONDS);
                self::logError(Secrets::unreadableMessage(['NWC_URI']) . ' Checkout does not offer OpenReceive until then.');
            }
            return;
        }
        self::engine()->maybeReconcile();
        StoreHost::repair();
    }

    public static function routes(): void
    {
        // Register all methods so the canonical handler returns its own 405.
        // These are the payer's checkout routes, used by guests with no
        // WordPress account, so the REST permission check is open. The handler
        // authorizes every request against the order it names, through
        // OrderHost::authorize: the logged-in customer, the WooCommerce
        // session, or a signed cookie issued after the order key was verified.
        foreach (Psr15Handler::KNOWN_PATHS as $path) {
            register_rest_route('openreceive/v1', $path . '/?', [
                'methods' => \WP_REST_Server::ALLMETHODS, 'permission_callback' => '__return_true',
                'callback' => [self::class, 'dispatch'],
            ]);
        }
        if (self::testkit()) { DemoWallet::routes(); }
    }

    public static function dispatch(\WP_REST_Request $request): \WP_REST_Response
    {
        try {
            $uri = 'http://localhost' . $request->get_route();
            $query = http_build_query($request->get_query_params());
            if ($query !== '') { $uri .= '?' . $query; }
            $headers = [];
            foreach ($request->get_headers() as $key => $values) { $headers[str_replace('_', '-', $key)] = $values; }
            $psr = (new ServerRequest($request->get_method(), $uri, $headers, $request->get_body()))
                ->withAttribute(RequestHandler::HOST_REQUEST_ATTRIBUTE, $request);
            StoreHost::repair();
            $response = self::engine()->psr15Handler()->handle($psr);
            StoreHost::repair();
            $result = new \WP_REST_Response(json_decode((string) $response->getBody(), true), $response->getStatusCode());
            foreach ($response->getHeaders() as $key => $values) { $result->header($key, implode(', ', $values)); }
            $result->header('Cache-Control', 'no-store');
            return $result;
        } catch (\Throwable $error) {
            $requestId = 'req_' . wp_generate_uuid4();
            // The payer gets a generic 503; the merchant finds the redacted reason in the store's log.
            self::logError($requestId . ' ' . $request->get_route() . ' unavailable: ' . (new \ReflectionClass($error))->getShortName() . ': ' . Configuration::errorMessage($error));
            return new \WP_REST_Response(['code' => 'UNAVAILABLE', 'message' => 'Payment service is unavailable. Ask the merchant to check OpenReceive settings.', 'request_id' => $requestId], 503, ['Cache-Control' => 'no-store']);
        }
    }

    /** WooCommerce → Status → Logs, else Easy Digital Downloads' debug log, else PHP's error log. */
    public static function logError(string $message): void
    {
        if (function_exists('wc_get_logger')) { wc_get_logger()->error($message, ['source' => 'openreceive']); }
        elseif (function_exists('edd_debug_log')) { edd_debug_log('OpenReceive: ' . $message, true); }
        // phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log -- The last resort for a store with no log of its own; the message is redacted.
        else { error_log('OpenReceive: ' . $message); }
    }

    /** The Doctor panel on the gateway's settings page. It is printed under the settings form, so it never fails the page. */
    public static function diagnostics(): array
    {
        try { return self::diagnosticReport(true)['lines']; }
        catch (\Throwable $error) { return ['Doctor: FAILED — ' . Configuration::errorMessage($error)]; }
    }

    /** Doctor's swap check: the provider must answer with at least one asset checkout can offer. */
    public static function swapProviderStatus(SwapProvider $provider): string
    {
        try {
            $catalog = $provider->payInAssetCatalog();
        } catch (\Throwable $error) {
            // phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped -- Doctor text is plain for WP-CLI; the Doctor panel escapes each line when it prints HTML.
            throw new \RuntimeException('did not answer (' . Configuration::errorMessage($error) . '). Checkout offers no swaps through it; check its LSC code.');
        }
        $offered = array_filter($catalog, static fn (array $row): bool => ($row['available'] ?? true) !== false);
        if ($offered === []) { throw new \RuntimeException('answered with no available assets. Checkout offers no swaps through it.'); }
        return sprintf('answered, %d of %d assets available', count($offered), count($catalog));
    }

    /**
     * @param bool $admin The settings page, where an owner who has not saved a
     *   code yet is shown what to do in the form, not a WP-CLI command.
     */
    public static function diagnosticReport(bool $admin = false): array
    {
        global $wpdb;
        $lines = [];
        $unsaved = Secrets::environment()['NWC_URI'] === '' && !self::testkit();
        $ok = true;
        $check = static function (string $name, callable $probe) use (&$lines, &$ok): void {
            try { $lines[] = $name . ': ' . $probe(); }
            catch (\Throwable $error) { $ok = false; $lines[] = $name . ': FAILED — ' . Configuration::errorMessage($error); }
        };
        $check('Store', static function (): string {
            $stores = array_keys(array_filter(['WooCommerce' => StoreHost::woocommerce(), 'Easy Digital Downloads' => StoreHost::edd()]));
            if ($stores === []) { throw new \RuntimeException('Install and activate WooCommerce or Easy Digital Downloads.'); }
            return implode(' and ', $stores) . ' active';
        });
        $check('Requirements', static function (): string {
            $missing = self::missingRequirements();
            if ($missing !== []) {
                $runtimes = array_diff($missing, ['mysql']) !== [] ? ' The web PHP and the WP-CLI PHP both need them.' : '';
                // phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped -- Doctor text is plain for WP-CLI; the Doctor panel escapes each line when it prints HTML.
                throw new \RuntimeException(self::requirementsMessage($missing) . $runtimes . ' See ' . self::HOSTING_URL);
            }
            return '64-bit PHP with GMP and sodium';
        });
        $check('Credentials', static function () use (&$lines, $admin, $unsaved): string {
            $unreadable = Secrets::unreadable();
            foreach (Secrets::environment() as $name => $value) {
                if ($name === 'NWC_URI' || str_starts_with($name, 'LSC_')) { $lines[] = $name . ': ' . (in_array($name, $unreadable, true) ? 'saved, but can no longer be read' : ($value === '' ? 'unset' : 'set')); }
            }
            // phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped -- Doctor text is plain for WP-CLI; the Doctor panel escapes each line when it prints HTML.
            if ($unreadable !== []) { throw new \RuntimeException(Secrets::unreadableMessage($unreadable)); }
            if ($unsaved && $admin) { return 'not set yet. Paste your receive-only NWC code into this form and save; the checks below run once it is saved.'; }
            if ($unsaved) { throw new \RuntimeException('NWC_URI is not set. Run wp openreceive configure --nwc-uri=- with the code on stdin.'); }
            return 'readable';
        });
        $check('Schema', static function () use ($wpdb, &$lines): string {
            $repo = self::repository();
            $version = $repo->meta()->storedSchemaVersion();
            $attention = $repo->connection()->query("SELECT reference FROM {$wpdb->prefix}openreceive_payments WHERE status = ? ORDER BY id LIMIT 50", ['attention']);
            $lines[] = 'Attention orders (first 50): ' . implode(', ', array_column($attention, 'reference'));
            $gate = $repo->connection()->query("SELECT value FROM {$wpdb->prefix}openreceive_meta WHERE `key` = ?", ['transaction_scan_gate']);
            $claimed = json_decode($gate[0]['value'] ?? '{}', true)['claimed_at'] ?? null;
            $lines[] = 'Last scan claim: ' . ($claimed ? gmdate('c', (int) $claimed) : 'none');
            return (string) $version;
        });
        if ($admin && $unsaved && (StoreHost::woocommerce() || StoreHost::edd())) {
            $lines[] = 'Wallet preflight: not checked until a code is saved';
        } elseif (StoreHost::woocommerce() || StoreHost::edd()) {
            $service = null;
            $check('Wallet preflight', static function () use (&$service): string {
                $service = self::service();
                CoreDoctor::proveCodeAccepted($service->nwcClient());
                // The override lets a wallet that can spend through; Doctor never calls that passed.
                // phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped -- Doctor text is plain for WP-CLI; the Doctor panel escapes each line when it prints HTML.
                if ($service->spendCapableMethods() !== []) { throw new \RuntimeException(CoreDoctor::spendCapableLine()); }
                return 'passed';
            });
            if ($service !== null) {
                $check('Price feed', static function () use ($service): string { $currencies = StoreHost::currencies(); $service->listRates(['currencies' => $currencies]); return 'available for ' . implode(', ', $currencies); });
                // A set LSC code proves nothing about the provider, so ask each one for the catalog checkout lists.
                foreach ($service->swapProviders() as $provider) {
                    $check('Swap provider ' . $provider->name(), static fn (): string => self::swapProviderStatus($provider));
                }
            } else { $lines[] = 'Price feed: not checked because wallet configuration failed'; }
            $check('Reconcile scheduled', static function (): string {
                if (function_exists('as_has_scheduled_action')) {
                    if (!as_has_scheduled_action('openreceive_reconcile', [], 'openreceive')) { throw new \RuntimeException('No reconcile action is scheduled. Load any WordPress page with the store active.'); }
                    return 'yes, every minute on Action Scheduler';
                }
                if (!wp_next_scheduled('openreceive_reconcile')) { throw new \RuntimeException('No reconcile event is scheduled. Load any WordPress page with the store active.'); }
                return 'yes, every minute on WP-Cron';
            });
        }
        $lines[] = 'Settled orders awaiting completion are retried on checkout requests and scheduled reconciliation.';
        return ['ok' => $ok, 'lines' => $lines];
    }
}
