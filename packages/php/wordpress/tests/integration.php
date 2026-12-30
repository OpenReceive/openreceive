<?php
// Run with wp eval-file inside the disposable Docker testkit shop.
use OpenReceive\WP\Cli;
use OpenReceive\WP\Configuration;
use OpenReceive\WP\Gateway;
use OpenReceive\WP\OrderHost;
use OpenReceive\WP\Plugin;
use OpenReceive\WP\Secrets;
use OpenReceive\WP\Vendor\OpenReceive\Server\AuthorizeContext;
use OpenReceive\WP\Vendor\OpenReceive\Swap\Swap;
use OpenReceive\WP\Vendor\OpenReceive\Swap\SwapProvider;

if (!defined('OPENRECEIVE_DEMO_WALLET') || OPENRECEIVE_DEMO_WALLET !== 'testkit') { throw new RuntimeException('Requires a disposable testkit shop.'); }
$checks = 0;
$check = static function ($condition, string $message) use (&$checks): void {
    if (!$condition) { throw new RuntimeException($message); }
    $checks++;
};
// Every scan entry point claims the one durable reconcile gate, a directly
// driven pass included (docs/internal/settlement-sweeps.md), so a pass issued in
// the same second as a route dispatch is refused as `gate_busy` and touches no
// wallet. The scheduled action reaches the wallet on a later tick; a test that
// asserts on what a scan found waits the gate out instead.
$scan = static function () use ($check): void {
    $reconciler = Plugin::engine()->reconciler();
    $scanned = false;
    for ($spin = 0; $spin < 50 && !$scanned; $spin++) {
        if ($spin > 0) { usleep(200000); }
        $scanned = ($reconciler->gatedReconcile()['reason'] ?? '') !== 'gate_busy';
    }
    $check($scanned, 'reconcile gate opened for a settlement scan');
};
$makeOrder = static function () {
    $product = wc_get_product(wc_get_product_id_by_sku('safety-orange'));
    $order = wc_create_order();
    $order->add_product($product, 1);
    $order->set_payment_method('openreceive');
    $order->set_billing_email('payer@example.test');
    $order->calculate_totals();
    $order->save();
    return $order;
};
$dispatch = static function (string $route, array $body, string $method = 'POST') {
    $request = new WP_REST_Request($method, '/openreceive/v1' . $route);
    $request->set_header('content-type', 'application/json');
    $request->set_body(wp_json_encode($body));
    return Plugin::dispatch($request);
};
Plugin::activate();
$repo = Plugin::repository();
$check($repo->meta()->storedSchemaVersion() === 1, 'activation schema marker');
$settingsBefore = get_option('woocommerce_openreceive_settings', []);
$configured = Configuration::withSecret($settingsBefore, 'lsc_uri_primary', 'opaque-test-value');
$check(Secrets::decrypt($configured['lsc_uri_primary']) === 'opaque-test-value', 'configuration encrypts before saving');
$check(Configuration::title($configured) === 'Bitcoin & stablecoins (OpenReceive)', 'swap-aware default title');
$check(Configuration::title([...$configured, 'title' => 'Bitcoin & crypto (OpenReceive)']) === 'Bitcoin & stablecoins (OpenReceive)', 'earlier saved default follows the new default');
$check(Configuration::title([...$configured, 'title' => 'My checkout']) === 'My checkout', 'custom title preserved');
$check(!str_contains(Configuration::errorMessage(new RuntimeException('Failed opaque-test-value'), ['opaque-test-value']), 'opaque-test-value'), 'configuration errors redact supplied secret');
foreach (['nwc_uri', 'lsc_uri_primary', 'lsc_uri_backup'] as $field) {
    $request = new WP_REST_Request('PUT', '/wc/v3/payment_gateways/openreceive');
    $request->set_param('settings', [$field => 'opaque-test-value']);
    $result = apply_filters('rest_pre_dispatch', null, rest_get_server(), $request);
    $check(is_wp_error($result) && $result->get_error_data()['status'] === 400, 'generic credential update rejected');
}
$check(get_option('woocommerce_openreceive_settings', []) === $settingsBefore, 'rejected updates preserve settings');
$report = Plugin::diagnosticReport();
$check($report['ok'], 'doctor succeeds on configured testkit shop: ' . implode('; ', $report['lines']));
$check(in_array('Swap provider fixedfloat: answered, 7 of 7 assets available', $report['lines'], true), 'doctor asks the swap provider for its catalog');
$dead = Swap::providersFromEnvironment(['LSC_URI_PRIMARY' => 'lightning+swapconnect://unreachable.invalid/?key=k&secret=s'])[0];
try { Plugin::swapProviderStatus($dead); $deadReported = false; } catch (RuntimeException $error) { $deadReported = str_contains($error->getMessage(), 'did not answer'); }
$check($deadReported, 'doctor names an unreachable swap provider');
$gateway502 = new class implements SwapProvider {
    public function name(): string { return 'stub'; }
    public function supportedPayInAssets(): array { return []; }
    public function payInAssetCatalog(): array { throw new RuntimeException('HTTP 502 <html>Bad & Gateway</html>'); }
    public function invoiceExpirySeconds(?string $payInAsset = null): int { return 0; }
    public function quote(string $payInAsset, int $invoiceAmountMsats): array { return []; }
    public function createSwap(string $payInAsset, string $bolt11, int $invoiceAmountMsats): array { return []; }
    public function getStatus(array $order): array { return []; }
    public function requestRefund(array $order, string $refundAddress): void {}
};
try { Plugin::swapProviderStatus($gateway502); $plainText = false; } catch (RuntimeException $error) { $plainText = str_contains($error->getMessage(), '<html>Bad & Gateway</html>'); }
$check($plainText, 'doctor keeps provider error text plain; the Doctor panel escapes it once');
as_unschedule_all_actions('openreceive_reconcile', [], 'openreceive');
$check(!Plugin::diagnosticReport()['ok'], 'doctor fails when reconciliation is not scheduled');
as_schedule_recurring_action(time() + 60, 60, 'openreceive_reconcile', [], 'openreceive');
$order = $makeOrder();
$other = $makeOrder();
$reference = (string) $order->get_id();
$host = new OrderHost();
$context = new AuthorizeContext('checkout.create', null, ['reference' => $reference]);
$check(!$host->authorize($context), 'anonymous foreign order must be refused');
$customer = wp_create_user('or-test-' . wp_generate_uuid4(), wp_generate_password(), 'or-' . wp_generate_uuid4() . '@example.test');
$order->set_customer_id($customer); $order->save();
wp_set_current_user($customer);
$check($host->authorize($context), 'logged-in owner authorized');
$check(!$host->authorize(new AuthorizeContext('checkout.create', null, ['reference' => (string) $other->get_id()])), 'logged-in foreign owner denied');
wp_set_current_user(0);
WC()->initialize_session();
WC()->session->set('order_awaiting_payment', $order->get_id());
$check($host->authorize($context), 'checkout session owner authorized');
WC()->session->set('order_awaiting_payment', null);
$_COOKIE['openreceive_pay_' . $order->get_id()] = OrderHost::cookie($order, time() + 3600);
$check($host->authorize($context), 'signed guest return cookie');
$check(!$host->authorize(new AuthorizeContext('checkout.create', null, ['reference' => (string) $other->get_id()])), 'cookie cannot authorize a different order');
$valid = $_COOKIE['openreceive_pay_' . $order->get_id()];
$_COOKIE['openreceive_pay_' . $order->get_id()] = OrderHost::cookie($order, time() - 1);
$check(!$host->authorize($context), 'expired cookie rejected server-side');
$_COOKIE['openreceive_pay_' . $order->get_id()] = $valid;
$check($host->amountFor($reference)['value'] === $order->get_total(), 'host-owned decimal price');
$check($dispatch('/checkouts', ['reference' => $reference, 'amount' => ['sats' => 1]])->get_status() === 400, 'payer cannot set price');
$prepared = $dispatch('/checkouts/prepare', ['reference' => $reference]);
$check($prepared->get_status() === 200, 'prepare route: ' . wp_json_encode($prepared->get_data()));
$created = $dispatch('/checkouts', ['reference' => $reference]);
$check($created->get_status() === 201, 'create route: ' . wp_json_encode($created->get_data()));
$hash = $created->get_data()['checkout']['payment_hash'];
$methods = Cli::methodLines($created->get_data()['payment_methods']);
$check(in_array('  USDT on Tron: available', $methods, true) && $methods[1] === '  Bitcoin Lightning: available', 'test-invoice lists the checkout methods: ' . implode(' | ', $methods));
$check(Cli::methodLines([]) === ['Checkout methods: Bitcoin Lightning only (no swap provider configured).'], 'test-invoice says when checkout is Lightning only');
$check(Cli::isTestAmount('20.00') && Cli::isTestAmount('5') && !Cli::isTestAmount('0') && !Cli::isTestAmount('20.001') && !Cli::isTestAmount('-5') && !Cli::isTestAmount(true), 'test-invoice --amount takes a positive amount with at most two decimals');
$check(count($repo->listForReference($reference)) === 1, 'attempt persisted before response');
ob_start(); (new Gateway())->receipt_page($order->get_id()); $lightningMarkup = ob_get_clean();
$check(str_contains($lightningMarkup, 'resume-payment-rail="lightning"') && str_contains($lightningMarkup, $hash), 'Lightning receipt resumes on its own rail');
$retry = $dispatch('/checkouts', ['reference' => $reference]);
$check($retry->get_data()['checkout']['payment_hash'] === $hash, 'retry reuses attempt');
$check($dispatch('/payments/check', ['reference' => $reference, 'payment_hash' => $hash])->get_status() === 200, 'check route');
$_COOKIE['openreceive_pay_' . $other->get_id()] = OrderHost::cookie($other, time() + 3600);
$check($dispatch('/payments/check', ['reference' => (string) $other->get_id(), 'payment_hash' => $hash])->get_status() === 404, 'foreign hash rejected even for an authorized order');
$quote = $dispatch('/swaps/quote', ['reference' => $reference, 'pay_in_asset' => 'USDT_TRON']);
$check($quote->get_status() === 200, 'swap quote');
$swap = $dispatch('/swaps', ['reference' => $reference, 'pay_in_asset' => 'USDT_TRON']);
$check($swap->get_status() === 201, 'swap create: ' . wp_json_encode($swap->get_data()));
$swapHash = $swap->get_data()['swap']['checkout']['payment_hash'];
$check(!str_contains(wp_json_encode($swap->get_data()), 'provider_token'), 'no provider credentials in response');
$check($dispatch('/swaps/status', ['reference' => $reference, 'payment_hash' => $swapHash])->get_status() === 200, 'swap status');
$provider = Plugin::engine()->service()->swapProviders()[0];
$provider->forceRefundRequired(['pay_in_asset' => 'USDT_TRON']);
$refund = $dispatch('/swaps/refunds', ['reference' => $reference, 'payment_hash' => $swapHash,
    'refund_address' => $provider::NETWORK_DEPOSIT_ADDRESS['TRX']]);
$check($refund->get_status() === 200, 'provider-refreshed refund route');
$check($dispatch('/rates', [], 'GET')->get_status() === 200, 'rates route');
$gateway = new Gateway();
$check($gateway->is_available(), 'gateway available for USD');
// Availability makes no network call, so a price lookup (or wallet) that fails
// for a moment cannot hide the method. The testkit's static prices have no EUR.
$currency = get_option('woocommerce_currency');
try {
    update_option('woocommerce_currency', 'EUR');
    Plugin::resetEngine();
    try { Plugin::engine()->service()->listRates(['currencies' => ['EUR']]); $priced = true; } catch (Throwable) { $priced = false; }
    $check(!$priced, 'the EUR price lookup fails');
    Plugin::resetEngine();
    $check($gateway->is_available(), 'a failing price lookup leaves the gateway available');
    $check((new ReflectionProperty(Plugin::class, 'engine'))->getValue() === null, 'availability builds no engine: no wallet preflight, no price feed');
    update_option('woocommerce_currency', 'KES');
    $check(!$gateway->is_available(), 'a currency the price feeds never quote hides the gateway');
    // A shop that sells in Australian dollars: the order is in AUD and is
    // priced at the BTC/AUD rate (80000.00 in testkit mode), never read as
    // US dollars. A$5.00 is 6,250 sats; $5.00 would be 10,000.
    update_option('woocommerce_currency', 'AUD');
    Plugin::resetEngine();
    $check($gateway->is_available(), 'gateway available for AUD');
    $audOrder = $makeOrder();
    $check($audOrder->get_currency() === 'AUD' && $audOrder->get_total() === '5.00', 'order in the shop currency: ' . $audOrder->get_currency() . ' ' . $audOrder->get_total());
    $_COOKIE['openreceive_pay_' . $audOrder->get_id()] = OrderHost::cookie($audOrder, time() + 3600);
    $audCreated = $dispatch('/checkouts', ['reference' => (string) $audOrder->get_id()]);
    $check($audCreated->get_status() === 201, 'AUD create route: ' . wp_json_encode($audCreated->get_data()));
    $audCheckout = $audCreated->get_data()['checkout'];
    $check($audCheckout['fiat_quote']['fiat'] === ['currency' => 'AUD', 'value' => '5.00'] && $audCheckout['fiat_quote']['btc_fiat_price'] === '80000.00', 'AUD quote: ' . wp_json_encode($audCheckout['fiat_quote']));
    $check($audCheckout['amount_msats'] === 6_250_000, 'A$5.00 is 6,250 sats: ' . $audCheckout['amount_msats']);
    ob_start(); $gateway->receipt_page($audOrder->get_id()); $audMarkup = ob_get_clean();
    $check(str_contains($audMarkup, 'resume-payment-hash="' . $audCheckout['payment_hash'] . '"'), 'AUD order-pay page resumes its invoice');
    unset($_COOKIE['openreceive_pay_' . $audOrder->get_id()]);
    $audOrder->delete(true);
} finally {
    update_option('woocommerce_currency', $currency);
    Plugin::resetEngine();
}
ob_start(); $gateway->receipt_page($order->get_id()); $markup = ob_get_clean();
$check(str_contains($markup, 'csrf-header="X-WP-Nonce"') && str_contains($markup, 'resume-payment-hash='), 'receipt nonce and resume attributes');
$check(str_contains($markup, 'resume-payment-rail="swap"'), 'swap receipt retains historical recovery');
// This runs against the built plugin, whose Strauss pass once prefixed the name.
$check($gateway->method_title === 'OpenReceive', 'gateway is named OpenReceive in wp-admin: ' . $gateway->method_title);
$titleGateway = new Gateway();
$titleGateway->settings = [...$configured, 'title' => 'Bitcoin Lightning (OpenReceive)'];
$titleHtml = $titleGateway->generate_text_html('title', $titleGateway->get_form_fields()['title']);
$check(str_contains($titleHtml, 'value=""') && str_contains($titleHtml, 'placeholder="Bitcoin &amp; stablecoins (OpenReceive)"'), 'a saved default title shows empty, with the checkout title as placeholder');
$titleGateway->settings['title'] = 'My checkout';
$check(str_contains($titleGateway->generate_text_html('title', $titleGateway->get_form_fields()['title']), 'value="My checkout"'), 'a custom title shows as saved');
$cipher = Secrets::encrypt('opaque-test-value');
$gateway->settings['nwc_uri'] = $cipher;
$html = $gateway->generate_password_html('nwc_uri', $gateway->form_fields['nwc_uri']);
$check(!str_contains($html, $cipher) && !str_contains($html, 'opaque-test-value'), 'settings do not render credential or ciphertext');
$productId = wc_get_product_id_by_sku('safety-orange');
$stock = wc_get_product($productId)->get_stock_quantity();
$wallet = Plugin::engine()->service()->nwcClient();
$wallet->settleInvoice($hash);
$scan();
$paid = wc_get_order($order->get_id());
$check($paid->is_paid(), 'WooCommerce order paid');
$check($paid->get_transaction_id() === $hash, 'transaction id recorded');
$check(wc_get_product($productId)->get_stock_quantity() === $stock - 1, 'stock reduced exactly once');
$scan(); OrderHost::repair();
$check(wc_get_product($productId)->get_stock_quantity() === $stock - 1, 'settlement replay does not reduce stock again');

// Simulate COMMIT followed by process death before afterPaid. No wallet scan is
// needed to recover the host's already committed order-completion marker.
$recovery = $makeOrder();
$recoveryRef = (string) $recovery->get_id();
$checkout = Plugin::engine()->service()->createCheckout(['reference' => $recoveryRef, 'amount' => $host->amountFor($recoveryRef)]);
$repo->commitAttempt($recoveryRef, $checkout['payment_hash'], $checkout);
$repo->markPaidOnce($checkout['payment_hash'], time(), null, [$host, 'onPaid']);
$check(wc_get_order($recovery->get_id())->needs_payment(), 'interrupted completion setup');
OrderHost::repair();
$check(wc_get_order($recovery->get_id())->is_paid(), 'interrupted completion repaired');

// A merchant, or another plugin, changes a pending order after its invoice was
// made, and the customer pays that invoice. It was made for another total, so
// it does not pay the order: the order stays unpaid and a note says what
// arrived.
$edited = $makeOrder();
$editedRef = (string) $edited->get_id();
$was = $edited->get_total() . ' ' . $edited->get_currency();
$checkout = Plugin::engine()->service()->createCheckout(['reference' => $editedRef, 'amount' => $host->amountFor($editedRef)]);
$repo->commitAttempt($editedRef, $checkout['payment_hash'], $checkout);
$edited->add_product(wc_get_product($productId), 3);
$edited->calculate_totals();
$edited->save();
$now = wc_get_order($edited->get_id())->get_total() . ' ' . $edited->get_currency();
$check($now !== $was, 'the edit changed the order total');
$editedStock = wc_get_product($productId)->get_stock_quantity();
$wallet->settleInvoice($checkout['payment_hash']);
$scan(); OrderHost::repair(); $scan(); OrderHost::repair();
$unpaid = wc_get_order($edited->get_id());
$check($unpaid->needs_payment() && !$unpaid->is_paid(), 'an invoice made for another total does not pay the order: ' . $unpaid->get_status());
$check($repo->findByPaymentHash($checkout['payment_hash'])->status === 'settled', 'the payment itself is recorded');
$check($unpaid->get_meta('_openreceive_paid_price') === $was, 'the order carries what the paid invoice was made for: ' . $unpaid->get_meta('_openreceive_paid_price'));
$check($unpaid->get_meta('_openreceive_completion_pending') === '', 'no completion marker is left on the order');
$check($unpaid->get_transaction_id() === '', 'the order has no transaction id');
$check(wc_get_product($productId)->get_stock_quantity() === $editedStock, 'stock is not reduced');
$told = array_filter(wc_get_order_notes(['order_id' => $unpaid->get_id()]), static fn ($note): bool => str_contains((string) $note->content, "its invoice was made for {$was} and the order now costs {$now}"));
$check(count($told) === 1, 'the merchant is told once what arrived and what the order costs');
ob_start(); $gateway->receipt_page($unpaid->get_id()); $notice = ob_get_clean();
$check(str_contains($notice, 'for a different total') && !str_contains($notice, '<openreceive-checkout'), 'the pay page says so and shows no checkout');

// An order whose payment settled before the price was written on it (an earlier
// plugin version, completion still pending): the attempt's own price is read.
$earlier = $makeOrder();
$earlierRef = (string) $earlier->get_id();
$checkout = Plugin::engine()->service()->createCheckout(['reference' => $earlierRef, 'amount' => $host->amountFor($earlierRef)]);
$repo->commitAttempt($earlierRef, $checkout['payment_hash'], $checkout);
$repo->markPaidOnce($checkout['payment_hash'], time(), null, [$host, 'onPaid']);
$earlier = wc_get_order($earlier->get_id());
$earlier->delete_meta_data('_openreceive_paid_price');
$earlier->save_meta_data();
OrderHost::repair();
$check(wc_get_order($earlier->get_id())->is_paid(), 'an order with no recorded price is completed by its attempt\'s price');

// A swap's invoice is made for the order's price as well, so a swap pays the order.
$swapped = $makeOrder();
$swappedRef = (string) $swapped->get_id();
$swapAttempt = Plugin::engine()->service()->createSwap(['reference' => $swappedRef, 'amount' => $host->amountFor($swappedRef), 'pay_in_asset' => 'USDT_TRON']);
$repo->commitAttempt($swappedRef, $swapAttempt['checkout']['payment_hash'], $swapAttempt['checkout'], $swapAttempt['swap_data']);
$wallet->settleInvoice($swapAttempt['checkout']['payment_hash']);
$scan();
$check(wc_get_order($swapped->get_id())->is_paid(), 'an order paid through a swap is completed');
$check(is_wp_error($gateway->process_refund($order->get_id())), 'merchant refunds are manual');

// A payer comes back for a swap's refund screen. Every element with the
// refund-only attribute stands for one earlier swap of the order: it asks the
// swap provider and shows nothing unless that swap has a refund to give.
$swapFor = static function (string $reference, string $asset) use ($host, $repo): string {
    $attempt = Plugin::engine()->service()->createSwap(['reference' => $reference, 'amount' => $host->amountFor($reference), 'pay_in_asset' => $asset]);
    $repo->commitAttempt($reference, $attempt['checkout']['payment_hash'], $attempt['checkout'], $attempt['swap_data']);
    return $attempt['checkout']['payment_hash'];
};
$refundScreen = static fn (string $html, string $hash): bool => preg_match('/<openreceive-checkout refund-only [^>]*resume-payment-hash="' . $hash . '"/', $html) === 1;
$refundScreens = static fn (string $html): int => (int) preg_match_all('/<openreceive-checkout refund-only /', $html);
$files = static fn (string $html): bool => str_contains($html, 'assets/openreceive-checkout.js');
// The shop's own pages, as a browser gets them from the web server: WooCommerce
// itself decides what this visitor is shown, and the cookie is the one the page
// sets. None of these pages may need the wallet, whose lock this process holds.
$visit = static function (string $url, array $cookies = []): array {
    $response = wp_remote_get($url, ['timeout' => 30, 'redirection' => 0, 'cookies' => $cookies]);
    if (is_wp_error($response)) { throw new RuntimeException('page request failed: ' . $response->get_error_message()); }
    $set = [];
    foreach (wp_remote_retrieve_cookies($response) as $cookie) { $set[$cookie->name] = (string) $cookie->value; }
    return ['status' => wp_remote_retrieve_response_code($response), 'html' => (string) wp_remote_retrieve_body($response), 'cookies' => $set];
};
$signedIn = static fn (int $user): array => [LOGGED_IN_COOKIE => wp_generate_auth_cookie($user, time() + HOUR_IN_SECONDS, 'logged_in')];
$wrongKey = static fn (string $url): string => add_query_arg('key', 'wc_order_notthekey', $url);

// An order that can still be paid, with two swaps: its pay page resumes the
// newest and keeps the refund screen of the other above the checkout.
$open = $makeOrder();
$openRef = (string) $open->get_id();
$openSwaps = [$swapFor($openRef, 'USDT_TRON'), $swapFor($openRef, 'SOL_SOL')];
$newest = $repo->listForReference($openRef)[0]->paymentHash;
$earlier = array_values(array_diff($openSwaps, [$newest]))[0];
ob_start(); $gateway->receipt_page($open->get_id()); $openMarkup = ob_get_clean();
$check(str_contains($openMarkup, 'resumable="true"') && str_contains($openMarkup, 'resume-payment-hash="' . $newest . '" resume-payment-rail="swap"'), 'the pay page still resumes the newest attempt');
$check($refundScreen($openMarkup, $earlier) && $refundScreens($openMarkup) === 1, 'the pay page keeps the earlier swap\'s refund screen, and only that one: ' . $openMarkup);
$check(strpos($openMarkup, 'refund-only') < strpos($openMarkup, 'resumable="true"'), 'the refund screen is above the checkout');
$check(!str_contains(explode('</openreceive-checkout>', $openMarkup)[0], 'data-thank-you') && !str_contains(explode('</openreceive-checkout>', $openMarkup)[0], 'resumable'), 'a refund screen is no checkout: it resumes nothing and leaves the page alone');
$openPage = $visit($open->get_checkout_payment_url(true));
$check($openPage['status'] === 200 && isset($openPage['cookies']['openreceive_pay_' . $openRef]) && $files($openPage['html']), 'the pay page of an open order sets the cookie and loads the checkout');
$check($refundScreen($openPage['html'], $earlier) && str_contains($openPage['html'], 'resume-payment-hash="' . $newest . '"'), 'WooCommerce\'s pay page carries both elements');
$check($refundScreens($visit($wrongKey($open->get_checkout_payment_url(true)))['html']) === 0, 'the pay page without the order key shows nothing');

// A guest's order that was cancelled while its swap was still open. The pay
// page is the link the payer has; WooCommerce prints only a notice there.
$closed = $makeOrder();
$closedRef = (string) $closed->get_id();
$closedSwap = $swapFor($closedRef, 'USDT_TRON');
$closed->update_status('cancelled');
$check(!wc_get_order($closed->get_id())->needs_payment(), 'a cancelled order cannot be paid');
foreach (['order-received page' => $closed->get_checkout_order_received_url(), 'pay page' => $closed->get_checkout_payment_url(true)] as $name => $url) {
    $page = $visit($url);
    $check($page['status'] === 200 && $refundScreen($page['html'], $closedSwap) && $refundScreens($page['html']) === 1, "the {$name} of a closed order shows its swap's refund screen");
    $check(!str_contains($page['html'], 'resumable="true"'), "the {$name} of a closed order shows no checkout");
    $check(str_contains($page['html'], '<meta name="csrf-token"') && $files($page['html']), "the {$name} carries the nonce and the checkout's files");
    $grant = $page['cookies']['openreceive_pay_' . $closedRef] ?? '';
    $_COOKIE['openreceive_pay_' . $closedRef] = $grant;
    $check($grant !== '' && $host->authorize(new AuthorizeContext('swap.read', null, ['reference' => $closedRef])), "the {$name} sets the cookie the routes authorize");
    $check($dispatch('/swaps/status', ['reference' => $closedRef, 'payment_hash' => $closedSwap])->get_status() === 200, "the swap of a closed order is read with the {$name}'s cookie");
    unset($_COOKIE['openreceive_pay_' . $closedRef]);
    $check($dispatch('/swaps/status', ['reference' => $closedRef, 'payment_hash' => $closedSwap])->get_status() === 403, 'and refused without it');
    $stranger = $visit($wrongKey($url));
    $check($refundScreens($stranger['html']) === 0 && !isset($stranger['cookies']['openreceive_pay_' . $closedRef]) && !$files($stranger['html']), "the {$name} without the order key gets no refund screen, no cookie and no files");
}
// The refund itself goes through that cookie too: the order is closed, its swap is not.
$_COOKIE['openreceive_pay_' . $closedRef] = $grant;
$provider->forceRefundRequired(['provider_order_id' => $repo->listForReference($closedRef)[0]->swapData['provider_order']['provider_order_id']]);
$owed = $dispatch('/swaps/status', ['reference' => $closedRef, 'payment_hash' => $closedSwap]);
$check($owed->get_status() === 200 && str_contains(wp_json_encode($owed->get_data()), '"provider_state":"refund_required"'), 'the swap of a closed order reports the refund it owes: ' . wp_json_encode($owed->get_data()));
$refunded = $dispatch('/swaps/refunds', ['reference' => $closedRef, 'payment_hash' => $closedSwap, 'refund_address' => $provider::NETWORK_DEPOSIT_ADDRESS['TRX']]);
$check($refunded->get_status() === 200, 'the refund of a closed order\'s swap is accepted: ' . wp_json_encode($refunded->get_data()));
unset($_COOKIE['openreceive_pay_' . $closedRef]);
$check($dispatch('/swaps/refunds', ['reference' => $closedRef, 'payment_hash' => $closedSwap, 'refund_address' => $provider::NETWORK_DEPOSIT_ADDRESS['TRX']])->get_status() === 403, 'and refused without the cookie');
$check(!wc_get_order($closed->get_id())->needs_payment() && wc_get_order($closed->get_id())->get_status() === 'cancelled', 'the order stays cancelled');
// After its first minutes WooCommerce shows a guest's order only once the
// visitor has confirmed the order's email: until then, no refund screen.
$closed->set_date_created(time() - HOUR_IN_SECONDS);
$closed->save();
$asked = $visit($closed->get_checkout_order_received_url());
$check($refundScreens($asked['html']) === 0 && !str_contains($asked['html'], 'payer@example.test'), 'no refund screen while WooCommerce withholds the order from an unconfirmed guest');

// Closed orders with no swap that could owe a refund: nothing is added to their pages.
$plain = $makeOrder();
$plainRef = (string) $plain->get_id();
$_COOKIE['openreceive_pay_' . $plainRef] = OrderHost::cookie($plain, time() + 3600);
$check($dispatch('/checkouts', ['reference' => $plainRef])->get_status() === 201, 'a Lightning invoice for the order');
unset($_COOKIE['openreceive_pay_' . $plainRef]);
$plain->update_status('cancelled');
foreach (['cancelled with a Lightning invoice only' => $plain, 'paid through its swap' => wc_get_order($swapped->get_id())] as $name => $quiet) {
    foreach ([$quiet->get_checkout_order_received_url(), $quiet->get_checkout_payment_url(true)] as $url) {
        $page = $visit($url);
        $check($page['status'] === 200 && $refundScreens($page['html']) === 0 && !isset($page['cookies']['openreceive_pay_' . $quiet->get_id()]) && !$files($page['html']), "an order {$name} gets no refund screen, no cookie and no files: {$url}");
    }
}

// An order that belongs to an account: its pages are for that customer, signed
// in, whom the routes authorize without a cookie.
$owned = $makeOrder();
$owned->set_customer_id($customer);
$owned->save();
$ownedRef = (string) $owned->get_id();
$ownedSwap = $swapFor($ownedRef, 'USDT_TRON');
$owned->update_status('cancelled');
$otherCustomer = wp_create_user('or-test-' . wp_generate_uuid4(), wp_generate_password(), 'or-' . wp_generate_uuid4() . '@example.test');
foreach (['My Account order page' => $owned->get_view_order_url(), 'order-received page' => $owned->get_checkout_order_received_url(), 'pay page' => $owned->get_checkout_payment_url(true)] as $name => $url) {
    $page = $visit($url, $signedIn($customer));
    $check($page['status'] === 200 && $refundScreen($page['html'], $ownedSwap) && $refundScreens($page['html']) === 1 && $files($page['html']) && str_contains($page['html'], '<meta name="csrf-token"'), "the {$name} shows the signed-in owner the refund screen");
    $check(!isset($page['cookies']['openreceive_pay_' . $ownedRef]), "the {$name} sets no cookie for a signed-in owner");
    foreach (['another customer' => $signedIn($otherCustomer), 'a visitor who is not signed in' => []] as $who => $cookies) {
        $page = $visit($url, $cookies);
        $check($refundScreens($page['html']) === 0 && !isset($page['cookies']['openreceive_pay_' . $ownedRef]) && !$files($page['html']), "the {$name} gives {$who} no refund screen, no cookie and no files");
    }
}
wp_set_current_user($customer);
$check($dispatch('/swaps/status', ['reference' => $ownedRef, 'payment_hash' => $ownedSwap])->get_status() === 200, 'the signed-in owner reads the swap of their closed order');
wp_set_current_user(0);
echo"WordPress integration: {$checks} checks passed.\n";
