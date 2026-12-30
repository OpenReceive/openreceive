<?php
// Run with wp eval-file inside the disposable Docker testkit shop, which runs
// WooCommerce and Easy Digital Downloads side by side.
use OpenReceive\WP\EddGateway;
use OpenReceive\WP\EddOrderHost;
use OpenReceive\WP\Plugin;
use OpenReceive\WP\StoreHost;
use OpenReceive\WP\Vendor\OpenReceive\Server\AuthorizeContext;

if (!defined('OPENRECEIVE_DEMO_WALLET') || OPENRECEIVE_DEMO_WALLET !== 'testkit') { throw new RuntimeException('Requires a disposable testkit shop.'); }
$checks = 0;
$check = static function ($condition, string $message) use (&$checks): void {
    if (!$condition) { throw new RuntimeException($message); }
    $checks++;
};
// See integration.php: a scan issued in the same second as a route is refused as gate_busy.
$scan = static function () use ($check): void {
    $reconciler = Plugin::engine()->reconciler();
    $scanned = false;
    for ($spin = 0; $spin < 50 && !$scanned; $spin++) {
        if ($spin > 0) { usleep(200000); }
        $scanned = ($reconciler->gatedReconcile()['reason'] ?? '') !== 'gate_busy';
    }
    $check($scanned, 'reconcile gate opened for a settlement scan');
};
$download = get_page_by_path('safety-orange-download', OBJECT, 'download');
$check($download instanceof WP_Post, 'the demo seeded an Easy Digital Downloads download');
$makeOrder = static function (int $userId = 0, string $currency = 'USD') use ($download): int {
    $email = 'edd-' . wp_generate_uuid4() . '@example.test';
    $item = ['id' => $download->ID, 'quantity' => 1, 'options' => []];
    return (int) edd_insert_payment([
        'price' => 7.0, 'user_email' => $email, 'purchase_key' => strtolower(md5($email)), 'currency' => $currency,
        'downloads' => [$item], 'gateway' => EddGateway::ID, 'status' => 'pending',
        'user_info' => ['id' => $userId, 'email' => $email, 'first_name' => 'Demo', 'last_name' => 'Payer', 'discount' => 'none'],
        'cart_details' => [['name' => $download->post_title, 'id' => $download->ID, 'item_number' => $item, 'item_price' => 7.0, 'quantity' => 1, 'discount' => 0, 'subtotal' => 7.0, 'tax' => 0, 'fees' => [], 'price' => 7.0]],
    ]);
};
$dispatch = static function (string $route, array $body) {
    $request = new WP_REST_Request('POST', '/openreceive/v1' . $route);
    $request->set_header('content-type', 'application/json');
    $request->set_body(wp_json_encode($body));
    return Plugin::dispatch($request);
};

$check(StoreHost::woocommerce() && StoreHost::edd(), 'both stores are active');
$check(in_array('OpenReceive', array_map(static fn ($gateway) => $gateway['admin_label'] === 'OpenReceive (Bitcoin Lightning)' ? 'OpenReceive' : '', edd_get_payment_gateways()), true), 'Easy Digital Downloads lists the gateway');
$check(isset(edd_get_enabled_payment_gateways()[EddGateway::ID]), 'checkout offers the gateway once a wallet code is set');
// As in integration.php: offering the gateway makes no network call, so a
// failing price lookup cannot hide it. The testkit's static prices have no EUR.
$currency = edd_get_option('currency', 'USD');
try {
    edd_update_option('currency', 'EUR');
    Plugin::resetEngine();
    try { Plugin::engine()->service()->listRates(['currencies' => ['EUR']]); $priced = true; } catch (Throwable) { $priced = false; }
    $check(!$priced, 'the EUR price lookup fails');
    Plugin::resetEngine();
    $check(isset(edd_get_enabled_payment_gateways()[EddGateway::ID]), 'a failing price lookup leaves the gateway offered');
    $check((new ReflectionProperty(Plugin::class, 'engine'))->getValue() === null, 'offering the gateway builds no engine: no wallet preflight, no price feed');
    edd_update_option('currency', 'KES');
    $check(!isset(edd_get_enabled_payment_gateways()[EddGateway::ID]), 'a currency the price feeds never quote is not offered');
    // A shop that sells in Australian dollars, beside a WooCommerce shop in
    // US dollars: both currencies are priced, each at its own BTC rate.
    // A$7.00 at the testkit's 80000.00 is 8,750 sats; $7.00 would be 14,000.
    edd_update_option('currency', 'AUD');
    Plugin::resetEngine();
    $check(isset(edd_get_enabled_payment_gateways()[EddGateway::ID]), 'checkout offers the gateway in AUD');
    $check(Plugin::engine()->service()->priceCurrencies() === ['USD', 'AUD'], 'both shops\' currencies are priced: ' . implode(', ', Plugin::engine()->service()->priceCurrencies()));
    $audRef = EddOrderHost::reference($makeOrder(0, 'AUD'));
    $audAmount = (new EddOrderHost())->amountFor($audRef);
    $check(($audAmount['currency'] ?? null) === 'AUD' && ($audAmount['value'] ?? null) === '7.00', 'the EDD order is priced in AUD: ' . wp_json_encode($audAmount));
    $audCheckout = Plugin::engine()->service()->createCheckout(['reference' => $audRef, 'amount' => $audAmount]);
    $check($audCheckout['fiat_quote']['fiat'] === ['currency' => 'AUD', 'value' => '7.00'] && $audCheckout['fiat_quote']['btc_fiat_price'] === '80000.00', 'AUD quote: ' . wp_json_encode($audCheckout['fiat_quote']));
    $check($audCheckout['amount_msats'] === 8_750_000, 'A$7.00 is 8,750 sats: ' . $audCheckout['amount_msats']);
} finally {
    edd_update_option('currency', $currency);
    Plugin::resetEngine();
}
$check(str_contains(implode("\n", Plugin::diagnostics()), 'Store: WooCommerce and Easy Digital Downloads active'), 'doctor names both stores');

$orderId = $makeOrder();
$otherId = $makeOrder();
$reference = EddOrderHost::reference($orderId);
$check(EddOrderHost::order($reference)?->id == $orderId, 'edd-<id> resolves the EDD order');
$check(EddOrderHost::order((string) $orderId) === null, 'a bare id is never an EDD order');
$host = new StoreHost();
$context = new AuthorizeContext('checkout.create', null, ['reference' => $reference]);
wp_set_current_user(0);
$check(!$host->authorize($context), 'a visitor with no cookie is refused');
$order = edd_get_order($orderId);
$_COOKIE['openreceive_pay_edd_' . $orderId] = EddOrderHost::cookie($order, time() + 3600);
$check($host->authorize($context), 'the receipt page cookie authorizes its order');
$check(!$host->authorize(new AuthorizeContext('checkout.create', null, ['reference' => EddOrderHost::reference($otherId)])), 'the cookie cannot authorize another order');
$valid = $_COOKIE['openreceive_pay_edd_' . $orderId];
$_COOKIE['openreceive_pay_edd_' . $orderId] = EddOrderHost::cookie($order, time() - 1);
$check(!$host->authorize($context), 'an expired cookie is refused');
$_COOKIE['openreceive_pay_edd_' . $orderId] = $valid;
$customer = wp_create_user('or-edd-' . wp_generate_uuid4(), wp_generate_password(), 'or-edd-' . wp_generate_uuid4() . '@example.test');
$owned = $makeOrder($customer);
wp_set_current_user($customer);
$check($host->authorize(new AuthorizeContext('checkout.create', null, ['reference' => EddOrderHost::reference($owned)])), 'the signed-in customer is authorized for their order');
$check(!$host->authorize(new AuthorizeContext('checkout.create', null, ['reference' => EddOrderHost::reference($otherId)])), 'the signed-in customer is refused for another order');
wp_set_current_user(0);
$check($host->amountFor($reference) === ['currency' => 'USD', 'value' => '7.00', 'description' => 'Order #' . $order->get_number()], 'EDD owns the price: ' . wp_json_encode($host->amountFor($reference)));

$created = $dispatch('/checkouts', ['reference' => $reference]);
$check($created->get_status() === 201, 'create route: ' . wp_json_encode($created->get_data()));
$hash = $created->get_data()['checkout']['payment_hash'];
$check($dispatch('/checkouts', ['reference' => $reference])->get_data()['checkout']['payment_hash'] === $hash, 'retry reuses the attempt');
ob_start(); EddGateway::receipt(edd_get_order($orderId)); $markup = ob_get_clean();
$check(str_contains($markup, 'reference="' . $reference . '"') && str_contains($markup, 'csrf-header="X-WP-Nonce"') && str_contains($markup, 'resume-payment-rail="lightning"'), 'the receipt page renders the checkout and resumes it');

Plugin::engine()->service()->nwcClient()->settleInvoice($hash);
$scan();
$paid = edd_get_order($orderId);
$check($paid->status === 'complete', 'the EDD order completed: ' . $paid->status);
$check(edd_get_payment_transaction_id($orderId) === $hash, 'the payment hash is the transaction id');
$check(edd_get_order_meta($orderId, '_openreceive_completion_pending', true) === '', 'the completion marker is gone');
ob_start(); EddGateway::receipt($paid); $after = ob_get_clean();
$check($after === '', 'a completed order shows no checkout');

// COMMIT, then the process dies before afterPaid: repair completes the order.
$recoveryId = $makeOrder();
$recoveryRef = EddOrderHost::reference($recoveryId);
$checkout = Plugin::engine()->service()->createCheckout(['reference' => $recoveryRef, 'amount' => $host->amountFor($recoveryRef)]);
$repo = Plugin::repository();
$repo->commitAttempt($recoveryRef, $checkout['payment_hash'], $checkout);
$repo->markPaidOnce($checkout['payment_hash'], time(), null, [$host, 'onPaid']);
$check(edd_get_order($recoveryId)->status === 'pending', 'interrupted completion setup');
StoreHost::repair();
$check(edd_get_order($recoveryId)->status === 'complete', 'interrupted completion repaired');

// The merchant revoked the order while the payer was paying: it stays revoked,
// the note says the money arrived, and repair's query runs on real tables.
$revokedId = $makeOrder();
$revokedRef = EddOrderHost::reference($revokedId);
$checkout = Plugin::engine()->service()->createCheckout(['reference' => $revokedRef, 'amount' => $host->amountFor($revokedRef)]);
$repo->commitAttempt($revokedRef, $checkout['payment_hash'], $checkout);
edd_update_order_status($revokedId, 'revoked');
$repo->markPaidOnce($checkout['payment_hash'], time(), null, [$host, 'onPaid']);
$host->afterPaid(new OpenReceive\WP\Vendor\OpenReceive\PaymentSettlement($revokedRef, $checkout['payment_hash'], time(), null));
StoreHost::repair();
$check(edd_get_order($revokedId)->status === 'revoked', 'a revoked order is never reopened');
$revokedNotes = array_map(static fn ($note): string => (string) $note->content, edd_get_notes(['object_id' => $revokedId, 'object_type' => 'order']));
$check(count(array_filter($revokedNotes, static fn (string $note): bool => str_contains($note, 'refund the customer'))) === 1, 'the merchant is told once that money arrived on a revoked order');

// Easy Digital Downloads rebuilds a resumed order from the cart: new items, new
// total, same order. The invoice made before stays payable in the wallet, and it
// was made for the earlier total, so it does not complete the rebuilt order.
$mint = static function (string $reference) use ($host, $repo): string {
    $checkout = Plugin::engine()->service()->createCheckout(['reference' => $reference, 'amount' => $host->amountFor($reference)]);
    $repo->commitAttempt($reference, $checkout['payment_hash'], $checkout);
    return $checkout['payment_hash'];
};
$notes = static fn (int $id): array => array_map(static fn ($note): string => (string) $note->content, edd_get_notes(['object_id' => $id, 'object_type' => 'order', 'number' => 100]));
$rebuiltId = $makeOrder();
$rebuiltRef = EddOrderHost::reference($rebuiltId);
$firstInvoice = $mint($rebuiltRef);
edd_update_order($rebuiltId, ['subtotal' => 507.0, 'total' => 507.0]);
$check($host->amountFor($rebuiltRef)['value'] === '507.00', 'the order costs 507.00 after it is rebuilt');
Plugin::engine()->service()->nwcClient()->settleInvoice($firstInvoice);
$scan(); StoreHost::repair(); $scan(); StoreHost::repair();
$rebuilt = edd_get_order($rebuiltId);
$check($rebuilt->status === 'pending', 'an invoice made for 7.00 does not complete a 507.00 order: ' . $rebuilt->status);
$check($repo->findByPaymentHash($firstInvoice)->status === 'settled', 'the payment itself is recorded');
$check(edd_get_order_meta($rebuiltId, '_openreceive_paid_price', true) === '7.00 USD', 'the order carries what the paid invoice was made for');
$check(edd_get_order_meta($rebuiltId, '_openreceive_completion_pending', true) === '', 'no completion marker is left on the order');
$check(empty(edd_get_payment_transaction_id($rebuiltId)), 'the order has no transaction id');
$check(count(array_filter($notes($rebuiltId), static fn (string $note): bool => str_contains($note, 'its invoice was made for 7.00 USD and the order now costs 507.00 USD'))) === 1, 'the merchant is told once what arrived and what the order costs');
ob_start(); EddGateway::receipt($rebuilt); $notice = ob_get_clean();
$check(str_contains($notice, 'for a different total') && !str_contains($notice, '<openreceive-checkout'), 'the receipt says so and shows no checkout');

// "Complete Purchase" resumes a pending order. A cart at another total, while
// the order has an invoice, becomes a new order and leaves that one alone.
final class OpenReceiveTestRedirect extends RuntimeException {}
$stop = static function (): never { throw new OpenReceiveTestRedirect(); };
// Ahead of WP-CLI's own handler, which prints a backtrace for every redirect.
add_filter('wp_redirect', $stop, 1);
$purchase = static function (float $price, string $key) use ($download): array {
    $email = 'edd-' . wp_generate_uuid4() . '@example.test';
    $item = ['id' => $download->ID, 'quantity' => 1, 'options' => []];
    return [
        'price' => $price, 'date' => gmdate('Y-m-d H:i:s'), 'user_email' => $email, 'purchase_key' => $key, 'downloads' => [$item],
        'user_info' => ['id' => 0, 'email' => $email, 'first_name' => 'Demo', 'last_name' => 'Payer', 'discount' => 'none'],
        'cart_details' => [['name' => $download->post_title, 'id' => $download->ID, 'item_number' => $item, 'item_price' => $price, 'quantity' => 1, 'discount' => 0, 'subtotal' => $price, 'tax' => 0, 'fees' => [], 'price' => $price]],
        'gateway_nonce' => wp_create_nonce('edd-gateway'),
    ];
};
$process = static function (array $data) use ($check): void {
    try { EddGateway::process($data); $sent = false; } catch (OpenReceiveTestRedirect) { $sent = true; }
    $check($sent, 'the purchase was sent on to its confirmation page');
};
try {
    $resumedId = $makeOrder();
    $resumedKey = (string) edd_get_order($resumedId)->payment_key;
    $resumedInvoice = $mint(EddOrderHost::reference($resumedId));
    EDD()->session->set('edd_resume_payment', $resumedId);
    $process($purchase(507.0, $resumedKey));
    $kept = edd_get_order($resumedId);
    $check((float) $kept->total === 7.0 && $kept->payment_key === $resumedKey, 'the order that has an invoice keeps its total: ' . $kept->total);
    $check(!in_array('Payment recovery processed', $notes($resumedId), true), 'Easy Digital Downloads did not rebuild it');
    $newKey = (string) (edd_get_purchase_session()['purchase_key'] ?? '');
    $newOrder = $newKey !== '' && $newKey !== $resumedKey ? edd_get_order_by('payment_key', $newKey) : null;
    $check($newOrder && (int) $newOrder->id !== $resumedId && (float) $newOrder->total === 507.0, 'the bigger cart is a new order, which the confirmation page finds');
    $check($repo->listForReference(EddOrderHost::reference((int) $newOrder->id)) === [], 'the new order starts with no invoice');

    // At the same total the order is rebuilt in place, as Easy Digital Downloads means it to be, and its invoice pays it.
    EDD()->session->set('edd_resume_payment', $resumedId);
    $process($purchase(7.0, $resumedKey));
    $check(in_array('Payment recovery processed', $notes($resumedId), true), 'at the same total the order is rebuilt in place');
    Plugin::engine()->service()->nwcClient()->settleInvoice($resumedInvoice);
    $scan();
    $check(edd_get_order($resumedId)->status === 'complete', 'its invoice completes it');
    $check(edd_get_order((int) $newOrder->id)->status === 'pending', 'the new order is still unpaid');

    // An order whose every invoice has closed unpaid can be rebuilt at any total.
    $closedId = $makeOrder();
    $closedInvoice = $mint(EddOrderHost::reference($closedId));
    $repo->recordReconciliation($closedInvoice, 'expired', time(), 'expired_unpaid');
    EDD()->session->set('edd_resume_payment', $closedId);
    $process($purchase(507.0, (string) edd_get_order($closedId)->payment_key));
    $check((float) edd_get_order($closedId)->total === 507.0, 'an order with no open invoice is rebuilt in place at the new total');
} finally {
    remove_filter('wp_redirect', $stop, 1);
    EDD()->session->set('edd_resume_payment', null);
}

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
// The receipt page as a browser gets it from the web server: Easy Digital
// Downloads itself decides whether this visitor sees the receipt. The page may
// not need the wallet, whose lock this process holds.
$visit = static function (string $url, array $cookies = []): array {
    $response = wp_remote_get($url, ['timeout' => 30, 'redirection' => 0, 'cookies' => $cookies]);
    if (is_wp_error($response)) { throw new RuntimeException('page request failed: ' . $response->get_error_message()); }
    $set = [];
    foreach (wp_remote_retrieve_cookies($response) as $cookie) { $set[$cookie->name] = (string) $cookie->value; }
    return ['status' => wp_remote_retrieve_response_code($response), 'html' => (string) wp_remote_retrieve_body($response), 'cookies' => $set];
};
$signedIn = static fn (int $user): array => [LOGGED_IN_COOKIE => wp_generate_auth_cookie($user, time() + HOUR_IN_SECONDS, 'logged_in')];
$buyer = wp_create_user('or-edd-' . wp_generate_uuid4(), wp_generate_password(), 'or-edd-' . wp_generate_uuid4() . '@example.test');
// The purchases above left a purchase session, and under one Easy Digital
// Downloads resumes the last pending order where a new one is asked for.
$newOrder = static function (int $userId) use ($makeOrder): int {
    EDD()->session->set('edd_resume_payment', null);
    return $makeOrder($userId);
};

// A pending order with two swaps: its receipt resumes the newest and keeps the
// refund screen of the other above the checkout.
$openId = $newOrder($buyer);
$openRef = EddOrderHost::reference($openId);
$openSwaps = [$swapFor($openRef, 'USDT_TRON'), $swapFor($openRef, 'SOL_SOL')];
$newest = $repo->listForReference($openRef)[0]->paymentHash;
$earlier = array_values(array_diff($openSwaps, [$newest]))[0];
ob_start(); EddGateway::receipt(edd_get_order($openId)); $openMarkup = ob_get_clean();
$check(str_contains($openMarkup, 'resumable="true"') && str_contains($openMarkup, 'resume-payment-hash="' . $newest . '" resume-payment-rail="swap"'), 'the receipt still resumes the newest attempt');
$check($refundScreen($openMarkup, $earlier) && $refundScreens($openMarkup) === 1, 'the receipt keeps the earlier swap\'s refund screen, and only that one: ' . $openMarkup);
$check(strpos($openMarkup, 'refund-only') < strpos($openMarkup, 'resumable="true"'), 'the refund screen is above the checkout');
$openPage = $visit(edd_get_receipt_page_uri($openId), $signedIn($buyer));
$check($openPage['status'] === 200 && isset($openPage['cookies']['openreceive_pay_edd_' . $openId]) && $files($openPage['html']), 'the receipt page of a pending order sets the cookie and loads the checkout');
$check($refundScreen($openPage['html'], $earlier) && str_contains($openPage['html'], 'resume-payment-hash="' . $newest . '"'), 'the receipt page carries both elements');

// An order that is no longer pending, with a swap that never settled: Easy
// Digital Downloads shows its receipt to the customer, signed in.
$closedId = $newOrder($buyer);
$closedRef = EddOrderHost::reference($closedId);
$closedSwap = $swapFor($closedRef, 'USDT_TRON');
edd_update_order_status($closedId, 'abandoned');
$check(edd_get_order($closedId)->status === 'abandoned' && $host->amountFor($closedRef) === null, 'an abandoned order cannot be paid');
ob_start(); EddGateway::receipt(edd_get_order($closedId)); $unprepared = ob_get_clean();
$check($unprepared === '', 'the receipt of a closed order prints nothing unless the page checked the visitor first');
$page = $visit(edd_get_receipt_page_uri($closedId), $signedIn($buyer));
$check($page['status'] === 200 && $refundScreen($page['html'], $closedSwap) && $refundScreens($page['html']) === 1, 'the receipt of a closed order shows its swap\'s refund screen');
$check(!str_contains($page['html'], 'resumable="true"'), 'the receipt of a closed order shows no checkout');
$check(str_contains($page['html'], '<meta name="csrf-token"') && $files($page['html']), 'the receipt carries the nonce and the checkout\'s files');
$grant = $page['cookies']['openreceive_pay_edd_' . $closedId] ?? '';
$_COOKIE['openreceive_pay_edd_' . $closedId] = $grant;
$check($grant !== '' && $host->authorize(new AuthorizeContext('swap.read', null, ['reference' => $closedRef])), 'the receipt sets the cookie the routes authorize');
$check($dispatch('/swaps/status', ['reference' => $closedRef, 'payment_hash' => $closedSwap])->get_status() === 200, 'the swap of a closed order is read with the receipt\'s cookie');
unset($_COOKIE['openreceive_pay_edd_' . $closedId]);
$check($dispatch('/swaps/status', ['reference' => $closedRef, 'payment_hash' => $closedSwap])->get_status() === 403, 'and refused without it');
// The refund itself goes through that cookie too: the order is closed, its swap is not.
$_COOKIE['openreceive_pay_edd_' . $closedId] = $grant;
$swapProvider = Plugin::engine()->service()->swapProviders()[0];
$swapProvider->forceRefundRequired(['provider_order_id' => $repo->listForReference($closedRef)[0]->swapData['provider_order']['provider_order_id']]);
$owed = $dispatch('/swaps/status', ['reference' => $closedRef, 'payment_hash' => $closedSwap]);
$check($owed->get_status() === 200 && str_contains(wp_json_encode($owed->get_data()), '"provider_state":"refund_required"'), 'the swap of a closed order reports the refund it owes: ' . wp_json_encode($owed->get_data()));
$refunded = $dispatch('/swaps/refunds', ['reference' => $closedRef, 'payment_hash' => $closedSwap, 'refund_address' => $swapProvider::NETWORK_DEPOSIT_ADDRESS['TRX']]);
$check($refunded->get_status() === 200, 'the refund of a closed order\'s swap is accepted: ' . wp_json_encode($refunded->get_data()));
unset($_COOKIE['openreceive_pay_edd_' . $closedId]);
$check($dispatch('/swaps/refunds', ['reference' => $closedRef, 'payment_hash' => $closedSwap, 'refund_address' => $swapProvider::NETWORK_DEPOSIT_ADDRESS['TRX']])->get_status() === 403, 'and refused without the cookie');
$check(edd_get_order($closedId)->status === 'abandoned', 'the order stays abandoned');
$stranger = wp_create_user('or-edd-' . wp_generate_uuid4(), wp_generate_password(), 'or-edd-' . wp_generate_uuid4() . '@example.test');
foreach (['another customer' => $signedIn($stranger), 'a visitor who is not signed in' => []] as $who => $cookies) {
    $page = $visit(edd_get_receipt_page_uri($closedId), $cookies);
    $check($refundScreens($page['html']) === 0 && !isset($page['cookies']['openreceive_pay_edd_' . $closedId]) && !$files($page['html']), "the receipt gives {$who} no refund screen, no cookie and no files");
}

// A closed order with no swap that could owe a refund: nothing is added to its receipt.
$quietId = $newOrder($buyer);
$mint(EddOrderHost::reference($quietId));
edd_update_order_status($quietId, 'abandoned');
$page = $visit(edd_get_receipt_page_uri($quietId), $signedIn($buyer));
$check($page['status'] === 200 && $refundScreens($page['html']) === 0 && !isset($page['cookies']['openreceive_pay_edd_' . $quietId]) && !$files($page['html']), 'an order closed with a Lightning invoice only gets no refund screen, no cookie and no files');

foreach ([$otherId, $owned] as $id) { edd_destroy_order($id); }
echo "Easy Digital Downloads integration: {$checks} checks passed.\n";
