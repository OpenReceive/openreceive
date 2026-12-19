<?php

declare(strict_types=1);

namespace OpenReceiveThirtyBees\Commands;

use OpenReceiveThirtyBees\Endpoint;
use OpenReceiveThirtyBees\Host;
use OpenReceiveThirtyBees\Runtime;

/**
 * `cli.php test-invoice <order id>`: a Lightning invoice for an order waiting
 * for its OpenReceive payment, through the same route its page uses. `--new`
 * first places a small test order: a hidden virtual product, bought by a test
 * guest the command creates once (openreceive-test@example.invalid), so no
 * real customer sees it.
 */
final class TestInvoice
{
    public const TEST_CUSTOMER = 'openreceive-test@example.invalid';

    public const TEST_PRODUCT = 'OPENRECEIVE-TEST';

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
                return Cli::fail('Save the wallet code first: php modules/openreceive/cli.php configure --nwc-uri=- < /path/to/code-file');
            }
            $order = $this->placeTestOrder($amount);
        } else {
            $order = Host::order((string) $id);
            if ($order === null || !in_array((int) $order->current_state, Runtime::payableStates(), true)) {
                return Cli::fail("Order {$id} is not an order waiting for its OpenReceive payment. Pass such an order's id, or --new to place a test order.");
            }
            $primary = Runtime::engineWork(static fn (): int => Host::primaryId($order));
            $order = $primary === (int) $order->id ? $order : new \Order($primary);
        }

        $answer = Endpoint::handle('POST', '/checkouts', ['Content-Type' => 'application/json'], (string) json_encode(['reference' => (string) $order->id]), ['REMOTE_ADDR' => '127.0.0.1']);
        $body = json_decode($answer['body'], true) ?: [];
        if ($answer['status'] !== 201) {
            return Cli::fail(sprintf('%s (HTTP %d, request_id %s)', $body['message'] ?? 'Checkout failed.', $answer['status'], $body['request_id'] ?? 'none'));
        }
        $checkout = $body['checkout'];
        echo 'Invoice: ', $checkout['bolt11'], "\n";
        echo 'Payment hash: ', $checkout['payment_hash'], "\n";
        $customer = new \Customer((int) $order->id_customer);
        echo $customer->is_guest
            ? 'Order page (it shows the checkout for this same invoice): ' . Runtime::guestTrackingUrl($order, $customer)
            : 'Order page: the customer opens it from Order history in their account; it shows the checkout for this same invoice', "\n";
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
        $amount = Runtime::engineWork(static fn (): ?array => (new Host())->amountFor((string) $order->id));
        printf("Order %s: %s sats for %s %s, expires %s UTC.\n", $order->reference, number_format(intdiv((int) $checkout['amount_msats'], 1000)), $amount['value'] ?? '?', $amount['currency'] ?? '', gmdate('Y-m-d H:i', (int) $checkout['expires_at']));
        return 0;
    }

    private function placeTestOrder(string $amount): \Order
    {
        $context = \Context::getContext();
        $customer = self::testCustomer();
        $address = self::testAddress($customer);
        $product = self::testProduct($amount);

        $cart = new \Cart();
        $cart->id_customer = (int) $customer->id;
        $cart->id_address_delivery = (int) $address->id;
        $cart->id_address_invoice = (int) $address->id;
        $cart->id_currency = (int) $context->currency->id;
        $cart->id_lang = (int) $context->language->id;
        $cart->id_shop = (int) $context->shop->id;
        $cart->id_shop_group = (int) $context->shop->id_shop_group;
        $cart->secure_key = (string) $customer->secure_key;
        $context->customer = $customer;
        if (!$cart->add()) {
            throw new \RuntimeException('thirty bees did not make the test cart.');
        }
        $context->cart = $cart;
        if ($cart->updateQty(1, (int) $product->id) !== true) {
            throw new \RuntimeException('thirty bees did not put the test product in the cart.');
        }

        $module = \Module::getInstanceByName(Runtime::MODULE);
        if (!$module instanceof \PaymentModule) {
            throw new \RuntimeException('The OpenReceive module is not installed.');
        }
        $module->validateOrder((int) $cart->id, Runtime::awaitingState(), (float) $cart->getOrderTotal(true, \Cart::BOTH), Runtime::paymentName(), null, [], (int) $cart->id_currency, false, (string) $customer->secure_key);
        $order = new \Order((int) $module->currentOrder);
        printf("Placed test order %s (id %d) for %s %s, bought by %s. Cancel it in Orders when you are done; thirty bees keeps every order.\n", $order->reference, $order->id, $amount, $context->currency->iso_code, $customer->email);
        return $order;
    }

    /**
     * A guest only for test orders, made once. Guest tracking shows its order
     * to any browser with the reference and this address. It never signs in:
     * a guest has no login, and its password is random and unknown.
     */
    private static function testCustomer(): \Customer
    {
        foreach (\Customer::getCustomersByEmail(self::TEST_CUSTOMER) as $row) {
            $customer = new \Customer((int) $row['id_customer']);
            if ($customer->is_guest) {
                return $customer;
            }
        }
        $customer = new \Customer();
        $customer->email = self::TEST_CUSTOMER;
        $customer->firstname = 'OpenReceive';
        $customer->lastname = 'Test';
        $customer->passwd = \Tools::hash(bin2hex(random_bytes(24)));
        $customer->is_guest = false;
        $customer->active = true;
        $customer->newsletter = false;
        $customer->optin = false;
        $customer->note = 'Made by php modules/openreceive/cli.php test-invoice --new for test orders. Safe to delete.';
        $customer->id_default_group = (int) \Configuration::get('PS_GUEST_GROUP');
        // thirty bees refuses a new guest while guest checkout is off, so it becomes one once saved.
        $saved = $customer->add();
        $customer->is_guest = true;
        if (!$saved || !$customer->update()) {
            throw new \RuntimeException('thirty bees did not save the test customer.');
        }
        return $customer;
    }

    private static function testAddress(\Customer $customer): \Address
    {
        $id = (int) \Address::getFirstCustomerAddressId((int) $customer->id);
        if ($id > 0) {
            return new \Address($id);
        }
        $country = new \Country((int) \Configuration::get('PS_COUNTRY_DEFAULT'));
        $address = new \Address();
        $address->id_customer = (int) $customer->id;
        $address->alias = 'OpenReceive test';
        $address->firstname = 'OpenReceive';
        $address->lastname = 'Test';
        $address->address1 = '1 Test Street';
        $address->city = 'Test';
        $address->id_country = (int) $country->id;
        $address->postcode = strtr((string) $country->zip_code_format, ['N' => '1', 'L' => 'A', 'C' => (string) $country->iso_code]);
        $address->phone = '0000000000';
        if ($country->contains_states) {
            $states = \State::getStatesByIdCountry((int) $country->id);
            $address->id_state = (int) ($states[0]['id_state'] ?? 0);
        }
        if ($country->need_identification_number) {
            $address->dni = '0000000000';
        }
        if (!$address->add()) {
            throw new \RuntimeException('thirty bees did not save the test customer\'s address.');
        }
        return $address;
    }

    /** A virtual product, so the order needs no carrier; hidden from the catalog and search. */
    private static function testProduct(string $amount): \Product
    {
        $id = (int) \Db::getInstance()->getValue('SELECT id_product FROM `' . _DB_PREFIX_ . "product` WHERE reference = '" . pSQL(self::TEST_PRODUCT) . "'", false);
        $product = new \Product($id > 0 ? $id : null);
        $languages = array_map('intval', array_column(\Language::getLanguages(false), 'id_lang'));
        $product->reference = self::TEST_PRODUCT;
        $product->name = array_fill_keys($languages, 'OpenReceive test payment');
        $product->link_rewrite = array_fill_keys($languages, 'openreceive-test-payment');
        $product->price = (float) $amount;
        $product->id_tax_rules_group = 0;
        $product->is_virtual = true;
        $product->visibility = 'none';
        $product->active = true;
        $product->available_for_order = true;
        $product->show_price = true;
        $product->id_category_default = (int) \Configuration::get('PS_HOME_CATEGORY');
        if (!($id > 0 ? $product->update() : $product->add())) {
            throw new \RuntimeException('thirty bees did not save the test product.');
        }
        if ($id === 0) {
            $product->addToCategories([(int) \Configuration::get('PS_HOME_CATEGORY')]);
        }
        \StockAvailable::setQuantity((int) $product->id, 0, 1000);
        return $product;
    }
}
