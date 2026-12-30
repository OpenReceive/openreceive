<?php
declare(strict_types=1);
namespace OpenReceive\WP;
defined('ABSPATH') || exit;

use OpenReceive\Server\ReturnAttempts;

final class Gateway extends \WC_Payment_Gateway
{
    public function __construct()
    {
        $this->id = 'openreceive';
        $this->method_title = 'OpenReceive';
        $this->method_description = __('Receive Bitcoin Lightning payments directly into your wallet.', 'openreceive');
        $this->has_fields = false;
        $this->supports = ['products'];
        $this->form_fields = [
            'enabled' => ['title' => __('Enable', 'openreceive'), 'type' => 'checkbox', 'label' => __('Enable OpenReceive', 'openreceive'), 'default' => 'no'],
            'title' => ['title' => __('Title', 'openreceive'), 'type' => 'text', 'default' => '', 'description' => __('Leave empty for the default, which names stablecoins once a swap code is saved.', 'openreceive')],
            'description' => ['title' => __('Description', 'openreceive'), 'type' => 'textarea', 'default' => __('Pay directly with Lightning or a supported swap currency.', 'openreceive')],
            'allow_spend' => ['title' => __('Spend-capable wallet override', 'openreceive'), 'type' => 'checkbox', 'default' => 'no', 'description' => __('Danger: a spend-capable code can drain your wallet if this server is compromised. Use a receive-only code instead.', 'openreceive')],
            'rate_limiting' => ['title' => __('Rate limiting', 'openreceive'), 'type' => 'checkbox', 'default' => 'no', 'description' => __('Limits invoice creation per client IP. Behind a CDN or proxy, first set up your server to pass the visitor\'s address, or every customer shares one limit.', 'openreceive')],
            'remove_data' => ['title' => __('Remove data on uninstall', 'openreceive'), 'type' => 'checkbox', 'default' => 'no', 'description' => __('Delete OpenReceive payment attempts when deleting this plugin. WooCommerce orders are retained.', 'openreceive')],
        ];
        // Merchants know these as codes from their wallet and swap provider; the
        // variable names stay in wp-config.php constants and Doctor's lines.
        $codes = [
            'nwc_uri' => [__('NWC code', 'openreceive'), 'nostr+walletconnect://…',
                __('Receive-only code from your Lightning wallet. Stored encrypted; never displayed.', 'openreceive'),
                'https://openreceive.org/get_a_nwc_code_to_receive_payments'],
            'lsc_uri_primary' => [__('Lightning Swap Connect code', 'openreceive'), 'lightning+swapconnect://…',
                __('Optional. Lets customers pay with USDT, USDC, SOL or ETH, converted to BTC over Lightning into your wallet; assets depend on the provider. Swap refunds go through the order\'s payment page, so keep it available.', 'openreceive'),
                'https://openreceive.org/set_up_swap_provider'],
            'lsc_uri_backup' => [__('Backup Lightning Swap Connect code', 'openreceive'), 'lightning+swapconnect://…',
                __('Optional. Used only while the first provider is down.', 'openreceive'), null],
        ];
        foreach (Secrets::FIELDS as $field => $name) {
            [$title, $scheme, $description, $guide] = $codes[$field];
            $constant = 'OPENRECEIVE_' . $name;
            $this->form_fields[$field] = ['title' => $title, 'type' => 'password', 'default' => '',
                'placeholder' => defined($constant) ? __('Set in wp-config.php', 'openreceive') : $scheme,
                'custom_attributes' => ['autocomplete' => 'new-password'] + (defined($constant) ? ['disabled' => 'disabled'] : []),
                'description' => esc_html($description) . ($guide === null ? '' : ' <a href="' . esc_url($guide) . '" target="_blank" rel="noopener">' . esc_html__('How to get one', 'openreceive') . '</a>')];
        }
        $this->init_settings();
        $this->title = Configuration::title($this->settings);
        $this->description = $this->get_option('description');
        $this->enabled = $this->get_option('enabled', 'no');
        add_action('woocommerce_update_options_payment_gateways_openreceive', [$this, 'process_admin_options']);
        add_action('woocommerce_receipt_openreceive', [$this, 'receipt_page']);
    }

    public function generate_password_html($key, $data)
    {
        $stored = $this->settings[$key] ?? '';
        $this->settings[$key] = '';
        if ($stored !== '') {
            $data['placeholder'] = in_array(Secrets::FIELDS[$key] ?? '', Secrets::unreadable([$key => $stored]), true)
                ? __('Can no longer be read: enter it again', 'openreceive')
                : __('Set — enter a new value to replace', 'openreceive');
        }
        try { return parent::generate_password_html($key, $data); }
        finally { $this->settings[$key] = $stored; }
    }

    /** An empty Title follows the swap setup, so the field shows checkout's title as its placeholder. */
    public function generate_text_html($key, $data)
    {
        if ($key !== 'title') { return parent::generate_text_html($key, $data); }
        $stored = $this->settings[$key] ?? '';
        $this->settings[$key] = Configuration::customTitle($this->settings);
        $data['placeholder'] = Configuration::title($this->settings);
        try { return parent::generate_text_html($key, $data); }
        finally { $this->settings[$key] = $stored; }
    }

    public function validate_password_field($key, $value)
    {
        $existing = (string) ($this->settings[$key] ?? '');
        if (defined('OPENRECEIVE_' . Secrets::FIELDS[$key]) || trim((string) $value) === '') { return $existing; }
        return Secrets::encrypt(trim((string) $value));
    }

    public function process_admin_options()
    {
        // WooCommerce verifies the settings form nonce before this callback.
        $original = $this->settings;
        $next = $original;
        try {
            foreach ($this->form_fields as $key => $field) { $next[$key] = $this->get_field_value($key, $field, $this->get_post_data()); }
            Configuration::save($next);
        } catch (\Throwable $error) {
            // The codes as entered, so the reason never shows them.
            try { $values = array_values(Secrets::environment($next)); } catch (\Throwable) { $values = []; }
            \WC_Admin_Settings::add_error(Configuration::saveFailure($error, $values,
                __('OpenReceive settings were not saved. Check the receive-only NWC code, relay access and optional LSC codes. Spend-capable wallets require the explicit override.', 'openreceive')));
            return false;
        }
        $this->settings = $next;
        return true;
    }

    /**
     * No network call: see Plugin::checkoutAvailable. On the pay page of an
     * existing order the currency is that order's, which need not be the
     * store's today; WooCommerce's own gateways read the order there too.
     */
    public function is_available()
    {
        return parent::is_available() && Plugin::checkoutAvailable(self::payPageCurrency() ?? (string) get_woocommerce_currency());
    }

    /** The currency of the order being paid on the order-pay page, or null anywhere else. */
    private static function payPageCurrency(): ?string
    {
        if (!function_exists('is_checkout_pay_page') || !is_checkout_pay_page()) { return null; }
        $order = wc_get_order(absint(get_query_var('order-pay')));
        return $order instanceof \WC_Order ? (string) $order->get_currency() : null;
    }

    public function process_payment($order_id)
    {
        $order = OrderHost::order((string) $order_id);
        if (!$order || !$order->needs_payment()) { return ['result' => 'failure']; }
        return ['result' => 'success', 'redirect' => $order->get_checkout_payment_url(true)];
    }

    public function process_refund($order_id, $amount = null, $reason = '')
    {
        return new \WP_Error('openreceive_manual_refund', __('A receive-only wallet cannot send refunds. Refund this order manually from your wallet.', 'openreceive'));
    }

    /**
     * A closed order's page that this request may show swap refund screens on,
     * found before the page renders: closedOrderPage prints them from the hook
     * WooCommerce fires once it has decided to show the order.
     *
     * @var array{order: int, hashes: list<string>}|null
     */
    private static ?array $refundPage = null;

    /**
     * Before the page renders: the signed cookie the checkout's routes
     * authorize, and the checkout's files. On the pay page of an order that can
     * still be paid, always. On a page of an order that cannot (its pay page,
     * its order-received page, its My Account page), only when one of its swaps
     * may still owe the payer a refund.
     */
    public static function prepareReceipt(): void
    {
        self::$refundPage = null;
        [$order, $cookie] = self::pageOrder();
        if (!$order) { return; }
        if ($order->needs_payment()) {
            // The checkout is on the pay page; the order's other pages link there.
            if (!is_checkout_pay_page()) { return; }
        } else {
            $hashes = Plugin::refundableSwaps((string) $order->get_id());
            if ($hashes === []) { return; }
            self::$refundPage = ['order' => $order->get_id(), 'hashes' => $hashes];
        }
        if ($cookie) {
            $expires = time() + HOUR_IN_SECONDS;
            setcookie('openreceive_pay_' . $order->get_id(), OrderHost::cookie($order, $expires), [
                'expires' => $expires, 'path' => '/', 'secure' => is_ssl(), 'httponly' => true, 'samesite' => 'Lax',
            ]);
        }
        nocache_headers();
        $url = plugin_dir_url(OPENRECEIVE_PLUGIN_FILE);
        wp_enqueue_style('openreceive-checkout', $url . 'assets/openreceive-checkout.css', [], OPENRECEIVE_PLUGIN_VERSION);
        wp_enqueue_script_module('openreceive-checkout', $url . 'assets/openreceive-checkout.js', [], OPENRECEIVE_PLUGIN_VERSION);
        wp_enqueue_script('openreceive-receipt', $url . 'assets/receipt.js', [], OPENRECEIVE_PLUGIN_VERSION, true);
    }

    /**
     * The order of the page being shown and whether its visitor gets the
     * signed cookie; no order on any other page, and for a visitor the page is
     * not for. The pay page and the order-received page are opened with the
     * order's key. An order that belongs to an account is shown on its
     * order-received page and on its My Account page only to that customer,
     * signed in, whom the routes authorize without a cookie; so is its pay
     * page once the order takes no payment any more.
     *
     * @return array{0: ?\WC_Order, 1: bool}
     */
    private static function pageOrder(): array
    {
        if (is_checkout_pay_page()) {
            $order = self::keyedOrder('order-pay');
            if ($order === null) { return [null, false]; }
            // An order that takes no payment any more has only a refund to show. The pay link and the
            // order-received link carry the same key, so an account's order follows the same rule on both.
            if ($order->get_customer_id() > 0 && !$order->needs_payment()) {
                return $order->get_customer_id() === get_current_user_id() ? [$order, false] : [null, false];
            }
            return [$order, true];
        }
        if (function_exists('is_order_received_page') && is_order_received_page()) {
            $order = self::keyedOrder('order-received');
            if ($order === null) { return [null, false]; }
            if ($order->get_customer_id() > 0) { return $order->get_customer_id() === get_current_user_id() ? [$order, false] : [null, false]; }
            return [$order, true];
        }
        if (function_exists('is_view_order_page') && is_view_order_page()) {
            $order = OrderHost::order((string) absint(get_query_var('view-order')));
            return $order && get_current_user_id() > 0 && $order->get_customer_id() === get_current_user_id() ? [$order, false] : [null, false];
        }
        return [null, false];
    }

    /** The order the page's link names, when the link carries that order's key. */
    private static function keyedOrder(string $endpoint): ?\WC_Order
    {
        $order = OrderHost::order((string) absint(get_query_var($endpoint)));
        // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- An order link is authorized by the WooCommerce order key, verified with hash_equals below; guests do not have a user nonce.
        $key = isset($_GET['key']) && is_string($_GET['key']) ? sanitize_text_field(wp_unslash($_GET['key'])) : '';
        return $order && $key !== '' && hash_equals($order->get_order_key(), $key) ? $order : null;
    }

    public function receipt_page($order_id): void
    {
        $order = OrderHost::order((string) $order_id);
        if (!$order) { return; }
        // WooCommerce shows this order's receipt, so the order can be paid: nothing is left for closedPayPage.
        self::$refundPage = null;
        $reference = (string) $order_id;
        if (OrderHost::paidAtOtherTotal($order)) {
            Plugin::refundScreens($reference, Plugin::refundableSwaps($reference), true);
            // The payment is recorded and the order is not paid: a checkout here would only show "paid".
            echo '<p>' . esc_html__('A payment arrived for this order, but for a different total than the order has now. Please contact the shop, which can see the payment.', 'openreceive') . '</p>';
            return;
        }
        if (!Plugin::canPrice((string) $order->get_currency())) {
            Plugin::refundScreens($reference, Plugin::refundableSwaps($reference), true);
            Plugin::unpriceable('#' . $order->get_order_number(), (string) $order->get_currency(), $order->get_checkout_payment_url());
            return;
        }
        $resume = null;
        $earlier = [];
        try {
            $repository = Plugin::repository();
            $resume = ReturnAttempts::resumableAttempt($repository, $reference);
            $earlier = ReturnAttempts::refundableSwapAttempts($repository, $reference, $resume['payment_hash'] ?? null);
        } catch (\Throwable) { /* The checkout displays the service error. */ }
        echo '<meta name="csrf-token" content="' . esc_attr(wp_create_nonce('wp_rest')) . '">';
        // Above the checkout: an earlier swap of this order, in case it has a refund to give.
        Plugin::refundScreens($reference, $earlier);
        echo '<openreceive-checkout resumable="true" reference="' . esc_attr($reference) . '" prefix="' . esc_url(untrailingslashit(rest_url('openreceive/v1'))) . '" csrf-header="X-WP-Nonce"';
        if ($resume !== null) { echo ' resume-payment-hash="' . esc_attr($resume['payment_hash']) . '" resume-payment-rail="' . esc_attr($resume['rail']) . '"'; }
        echo ' data-thank-you="' . esc_url($order->get_checkout_order_received_url()) . '"></openreceive-checkout>';
    }

    /**
     * WooCommerce's order-received page and its My Account order page, from the
     * hook each fires after it has checked the visitor: the refund screens
     * prepareReceipt found for this closed order, and nothing else.
     *
     * @param int|string $order_id
     */
    public static function closedOrderPage($order_id): void
    {
        $page = self::$refundPage;
        if ($page === null || (int) $order_id !== $page['order']) { return; }
        self::$refundPage = null;
        Plugin::refundScreens((string) $page['order'], $page['hashes'], true);
    }

    /**
     * The pay page of an order that can no longer be paid, where WooCommerce
     * prints only its notice: the same refund screens, under it. This hook
     * names no order, so the order is the one prepareReceipt checked the key of.
     */
    public static function closedPayPage(): void
    {
        if (self::$refundPage !== null && is_checkout_pay_page()) { self::closedOrderPage(self::$refundPage['order']); }
    }

    public function admin_options()
    {
        // WooCommerce's Payments list offers Enable before any code is saved;
        // checkout leaves the method out until a code is saved.
        try { $unset = Secrets::environment($this->settings)['NWC_URI'] === '' && !Plugin::testkit(); } catch (\Throwable) { $unset = false; }
        if ($unset) { $this->form_fields['enabled']['description'] = __('Enter your NWC code below first. Checkout offers this method once a code is saved.', 'openreceive'); }
        $unreadable = Configuration::unreadableNotice($this->settings);
        if ($unreadable !== null) { echo '<div class="notice notice-error inline"><p>' . esc_html($unreadable) . '</p></div>'; }
        parent::admin_options();
        echo '<h3>' . esc_html__('OpenReceive Doctor', 'openreceive') . '</h3><ul>';
        foreach (Plugin::diagnostics() as $line) { echo '<li>' . esc_html($line) . '</li>'; }
        echo '</ul>';
        try {
            global $wpdb;
            $rows = Plugin::repository()->connection()->query("SELECT DISTINCT reference FROM {$wpdb->prefix}openreceive_payments WHERE status = ? LIMIT 50", ['attention']);
            if ($rows !== []) {
                echo '<h3>' . esc_html__('Attention orders', 'openreceive') . '</h3><ul>';
                foreach ($rows as $row) {
                    $order = OrderHost::order((string) $row['reference']);
                    if ($order) { echo '<li><a href="' . esc_url($order->get_edit_order_url()) . '">' . esc_html($order->get_order_number()) . '</a></li>'; }
                }
                echo '</ul>';
            }
        } catch (\Throwable) { /* Doctor reports the configuration failure above. */ }
        echo '<p><a href="https://openreceive.org/guides/swap-refunds">' . esc_html__('Swap refunds and recovery links', 'openreceive') . '</a></p>';
    }
}
