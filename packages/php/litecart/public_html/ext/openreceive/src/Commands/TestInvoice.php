<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart\Commands;

use OpenReceiveLiteCart\Endpoint;
use OpenReceiveLiteCart\Host;
use OpenReceiveLiteCart\Runtime;

/**
 * `cli.php test-invoice <order id>`: a Lightning invoice for an order waiting
 * for its OpenReceive payment, through the same route its page uses. `--new`
 * first places a small test order: one line that is no product of the shop,
 * so it touches no stock, for a customer at openreceive-test@example.invalid.
 */
final class TestInvoice
{
    public const TEST_CUSTOMER = 'openreceive-test@example.invalid';

    public function run(?string $id, bool $new, string $amount): int
    {
        if ($new === ($id !== null)) {
            return Cli::fail('Pass the id of an order waiting for its OpenReceive payment, or --new to place a test order.');
        }
        if ($new) {
            if (!preg_match('/\A[0-9]{1,9}(\.[0-9]{1,2})?\z/', $amount) || (float) $amount <= 0) {
                return Cli::fail('--amount must be a positive amount such as 5.00.');
            }
            if (!Runtime::ready()) {
                return Cli::fail('Save the wallet code first: php ext/openreceive/cli.php configure --nwc-uri=- < /path/to/code-file');
            }
            $id = (string) $this->placeTestOrder($amount);
        }
        $order = Host::order((string) $id);
        if ($order === null || $order['status'] !== Runtime::awaitingStatus()) {
            return Cli::fail("Order {$id} is not an order waiting for its OpenReceive payment. Pass such an order's id, or --new to place a test order.");
        }

        $answer = Endpoint::handle('POST', '/checkouts', $order['key'], ['Content-Type' => 'application/json'], (string) json_encode(['reference' => (string) $order['id']]), ['REMOTE_ADDR' => '127.0.0.1']);
        $body = json_decode($answer['body'], true) ?: [];
        if ($answer['status'] !== 201) {
            return Cli::fail(sprintf('%s (HTTP %d, request_id %s)', $body['message'] ?? 'Checkout failed.', $answer['status'], $body['request_id'] ?? 'none'));
        }
        $checkout = $body['checkout'];
        echo 'Invoice: ', $checkout['bolt11'], "\n";
        echo 'Payment hash: ', $checkout['payment_hash'], "\n";
        $page = Runtime::payUrl($order['id'], $order['key']);
        echo 'Order page (it shows the checkout for this same invoice): ', Runtime::shopFile()->url() !== ''
            ? $page
            : preg_replace('#\Ahttps?://[^/]+#', '', $page) . ' on your shop. Its address is not known here yet: php ext/openreceive/cli.php install --url=https://shop.example/', "\n";
        $methods = array_filter($body['payment_methods'] ?? [], 'is_array');
        if ($methods === []) {
            echo "Checkout methods: Bitcoin Lightning only (no swap provider configured).\n";
        } else {
            echo "Checkout methods on the order page:\n  Bitcoin Lightning: available\n";
            foreach ($methods as $method) {
                printf("  %s on %s: %s\n", $method['label'] ?? '?', $method['network_label'] ?? '?',
                    ($method['available'] ?? false) ? 'available' : 'unavailable — ' . ($method['unavailable_message'] ?? $method['unavailable_reason'] ?? 'no reason given'));
            }
        }
        $due = (new Host())->amountFor((string) $order['id']);
        printf("Order #%d: %s sats for %s %s, expires %s UTC.\n", $order['id'], number_format(intdiv((int) $checkout['amount_msats'], 1000)), $due['value'] ?? '?', $due['currency'] ?? '', gmdate('Y-m-d H:i', (int) $checkout['expires_at']));
        return 0;
    }

    private function placeTestOrder(string $amount): int
    {
        $currency = (string) \settings::get('store_currency_code');
        $country = (string) \settings::get('store_country_code');
        $order = new \ent_order();
        $customer = ['email' => self::TEST_CUSTOMER, 'firstname' => 'OpenReceive', 'lastname' => 'Test', 'address1' => '1 Test Street', 'city' => 'Test', 'postcode' => '10001', 'country_code' => $country];
        $order->data['customer'] = array_replace($order->data['customer'], $customer);
        $order->data['customer']['shipping_address'] = array_replace($order->data['customer']['shipping_address'], array_diff_key($customer, ['email' => '']));
        $order->data['currency_code'] = $currency;
        $order->data['currency_value'] = \currency::$currencies[$currency]['value'];
        $order->data['payment_option'] = ['id' => Runtime::OPTION, 'name' => Runtime::paymentName()];
        $order->data['order_status_id'] = Runtime::awaitingStatus();
        $order->add_item(['name' => 'OpenReceive test payment', 'price' => (float) $amount, 'tax' => 0, 'quantity' => 1, 'weight' => 0, 'weight_class' => (string) \settings::get('store_weight_class')]);
        $order->save();
        printf("Placed test order #%d for %s %s, for %s. Cancel or delete it under Orders when you are done.\n", $order->data['id'], $amount, $currency, self::TEST_CUSTOMER);
        return (int) $order->data['id'];
    }
}
