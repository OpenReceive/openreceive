<?php
declare(strict_types=1);
namespace OpenReceive\WP;
defined('ABSPATH') || exit;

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

    public static function prepareReceipt(): void
    {
        if (!is_checkout_pay_page()) { return; }
        $order = OrderHost::order((string) absint(get_query_var('order-pay')));
        // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- An order-pay link is authorized by the WooCommerce order key, verified with hash_equals below; guests do not have a user nonce.
        $key = isset($_GET['key']) && is_string($_GET['key']) ? sanitize_text_field(wp_unslash($_GET['key'])) : '';
        if (!$order || !hash_equals($order->get_order_key(), $key)) { return; }
        $expires = time() + HOUR_IN_SECONDS;
        setcookie('openreceive_pay_' . $order->get_id(), OrderHost::cookie($order, $expires), [
            'expires' => $expires, 'path' => '/', 'secure' => is_ssl(), 'httponly' => true, 'samesite' => 'Lax',
        ]);
        nocache_headers();
        $url = plugin_dir_url(OPENRECEIVE_PLUGIN_FILE);
        wp_enqueue_style('openreceive-checkout', $url . 'assets/openreceive-checkout.css', [], OPENRECEIVE_PLUGIN_VERSION);
        wp_enqueue_script_module('openreceive-checkout', $url . 'assets/openreceive-checkout.js', [], OPENRECEIVE_PLUGIN_VERSION);
        wp_enqueue_script('openreceive-receipt', $url . 'assets/receipt.js', [], OPENRECEIVE_PLUGIN_VERSION, true);
    }

    public function receipt_page($order_id): void
    {
        $order = OrderHost::order((string) $order_id);
        if (!$order) { return; }
        if (OrderHost::paidAtOtherTotal($order)) {
            // The payment is recorded and the order is not paid: a checkout here would only show "paid".
            echo '<p>' . esc_html__('A payment arrived for this order, but for a different total than the order has now. Please contact the shop, which can see the payment.', 'openreceive') . '</p>';
            return;
        }
        if (!Plugin::canPrice((string) $order->get_currency())) {
            Plugin::unpriceable('#' . $order->get_order_number(), (string) $order->get_currency(), $order->get_checkout_payment_url());
            return;
        }
        $hash = '';
        $rail = 'swap';
        try {
            $attempts = Plugin::repository()->listForReference((string) $order_id);
            $attempt = $attempts[0] ?? null;
            if ($attempt !== null && ($attempt->isSwap() || ($attempt->status === 'pending' && $attempt->expiresAt > time()))) {
                $hash = $attempt->paymentHash;
                $rail = $attempt->isSwap() ? 'swap' : 'lightning';
            }
        } catch (\Throwable) { /* The checkout displays the service error. */ }
        echo '<meta name="csrf-token" content="' . esc_attr(wp_create_nonce('wp_rest')) . '">';
        echo '<openreceive-checkout resumable="true" reference="' . esc_attr((string) $order_id) . '" prefix="' . esc_url(untrailingslashit(rest_url('openreceive/v1'))) . '" csrf-header="X-WP-Nonce"';
        if ($hash !== '') { echo ' resume-payment-hash="' . esc_attr($hash) . '" resume-payment-rail="' . esc_attr($rail) . '"'; }
        echo ' data-thank-you="' . esc_url($order->get_checkout_order_received_url()) . '"></openreceive-checkout>';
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
