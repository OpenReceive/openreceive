<?php

declare(strict_types=1);

namespace PrestaShop\Module\OpenReceive\Tests;

use PHPUnit\Framework\TestCase;
use PrestaShop\Module\OpenReceive\Runtime;

require_once __DIR__ . '/Fixtures/shop.php';
require_once dirname(__DIR__) . '/openreceive/openreceive.php';
require_once dirname(__DIR__) . '/openreceive/controllers/front/validation.php';

/**
 * Checkout's "Place order" and the module's settings page, through the
 * module's own class and front controller, over stand-ins for PrestaShop's
 * classes (Fixtures/shop.php). Tools::redirect ends the request there, as
 * it does in PrestaShop.
 */
final class CheckoutAndSettingsTest extends TestCase
{
    private const AWAITING = 31;

    private \PDO $pdo;

    private \OpenReceive $module;

    protected function setUp(): void
    {
        $this->pdo = \ShopFixture::reset();
        \ShopFixture::$configuration = [
            Runtime::AWAITING_SETTING => self::AWAITING,
            Runtime::CODE_SETTINGS['nwc_uri'] => 'sealed:nostr+walletconnect://' . str_repeat('ab', 32) . '?relay=wss%3A%2F%2Frelay.example&secret=' . str_repeat('cd', 32),
        ];
        \ShopFixture::$paymentModules = [['name' => 'ps_wirepayment'], ['name' => 'openreceive']];
        \ShopFixture::$moduleCurrencies = [1, 3];
        $this->pdo->exec("INSERT INTO ps_currency (id_currency, iso_code) VALUES (1, 'USD'), (2, 'EUR'), (3, 'KES')");
        $this->module = new \OpenReceive();
        $_SERVER['REQUEST_METHOD'] = 'POST';
    }

    protected function tearDown(): void
    {
        unset($_SERVER['REQUEST_METHOD']);
    }

    private function cart(int $id = 40): \Cart
    {
        $cart = new \Cart();
        $cart->id = $id;
        return $cart;
    }

    /** Where the request ended: the redirect PrestaShop would send. */
    private function place(\Cart $cart, int $signedIn = 1): string
    {
        $controller = new \OpenReceiveValidationModuleFrontController();
        $controller->module = $this->module;
        $controller->context = (object) ['cart' => $cart, 'customer' => new \Customer($signedIn)];
        try {
            $controller->postProcess();
        } catch (\ShopRedirect $redirect) {
            $this->assertSame(0, \ShopFixture::$locksHeld, 'the cart lock is released');
            return $redirect->getMessage();
        }
        $this->fail('the request did not end in a redirect');
    }

    private function orders(): int
    {
        return (int) $this->pdo->query('SELECT COUNT(*) FROM ps_orders')->fetchColumn();
    }

    public function testPlaceOrderMakesTheOrderInTheCartsCurrencyAndShowsItsPage(): void
    {
        $to = $this->place($this->cart());

        $this->assertSame([['cart' => 40, 'state' => self::AWAITING, 'total' => 50.0, 'currency' => 1, 'key' => 'key-of-customer-1']], $this->module->validated);
        $this->assertSame('index.php?controller=order-confirmation&id_cart=40&id_module=77&id_order=1&key=key-of-customer-1', $to);
    }

    /** A double click, or the browser's back and "Place order" again: one order, and its page both times. */
    public function testASecondPlaceOrderForTheSameCartShowsTheFirstOnesOrder(): void
    {
        $first = $this->place($this->cart());
        $second = $this->place($this->cart());

        $this->assertSame($first, $second);
        $this->assertCount(1, $this->module->validated);
        $this->assertSame(1, $this->orders());
    }

    /** A link to the controller, opened by a prefetching browser or pasted, places nothing. */
    public function testOnlyAPostPlacesAnOrder(): void
    {
        foreach (['GET', 'HEAD'] as $method) {
            $_SERVER['REQUEST_METHOD'] = $method;
            $this->assertSame('index.php?controller=order&step=1', $this->place($this->cart()));
        }
        $this->assertSame(0, $this->orders());
    }

    public function testACartOfAnotherCustomerIsNotPlaced(): void
    {
        $this->assertSame('index.php?controller=order&step=1', $this->place($this->cart(), signedIn: 2));
        $this->assertSame(0, $this->orders());
    }

    public function testACartThatIsNotGrantedItsLockIsNotPlaced(): void
    {
        \ShopFixture::$lockFree = false;
        $this->assertSame('index.php?controller=order&step=1', $this->place($this->cart()));
        $this->assertSame(0, $this->orders());
    }

    public function testACartTheModuleIsNotOfferedForIsNotPlaced(): void
    {
        $euros = $this->cart();
        $euros->id_currency = 2;
        $this->assertFalse($this->module->offeredFor($euros), 'euros are not ticked for the module');
        $shillings = $this->cart();
        $shillings->id_currency = 3;
        $this->assertFalse($this->module->offeredFor($shillings), 'ticked, but the price feeds quote no KES');
        $empty = $this->cart();
        $empty->products = 0;
        $free = $this->cart();
        $free->total = 0.0;
        $noAddress = $this->cart();
        $noAddress->id_address_delivery = 0;
        foreach ([$euros, $shillings, $empty, $free, $noAddress] as $cart) {
            $this->assertSame('index.php?controller=order&step=1', $this->place($cart));
        }
        // PrestaShop no longer offers the module for the cart's country, carrier or group.
        \ShopFixture::$paymentModules = [['name' => 'ps_wirepayment']];
        $this->assertSame('index.php?controller=order&step=1', $this->place($this->cart()));
        // No wallet code saved.
        \ShopFixture::$paymentModules = [['name' => 'openreceive']];
        unset(\ShopFixture::$configuration[Runtime::CODE_SETTINGS['nwc_uri']]);
        $this->assertFalse($this->module->offeredFor($this->cart()));
        $this->assertSame([], $this->module->hookPaymentOptions(['cart' => $this->cart()]));
        $this->assertSame('index.php?controller=order&step=1', $this->place($this->cart()));

        $this->assertSame(0, $this->orders());
        $this->assertSame([], $this->module->validated);
    }

    public function testACartAnotherPaymentModulePlacedIsNotShownAsOurs(): void
    {
        $this->pdo->exec("INSERT INTO ps_orders (reference, id_cart, id_currency, current_state, module, secure_key, total_paid_tax_incl) VALUES ('WIREORDER', 40, 1, 10, 'ps_wirepayment', 'k', '50.000000')");

        $this->assertSame('index.php?controller=history', $this->place($this->cart()));
        $this->assertSame([], $this->module->validated);
    }

    /** An error can carry a wallet's or a database's own words; the settings page prints them as text. */
    public function testTheSettingsPageEscapesAnErrorWhenSaving(): void
    {
        \ShopFixture::$posted = ['submitOpenreceive' => '1', 'OPENRECEIVE_NAME' => 'Bitcoin'];
        \ShopFixture::$failures = [new \RuntimeException('Table <img src=x onerror=alert(1)> is marked as crashed & "broken"')];

        $html = $this->module->getContent();

        $this->assertStringContainsString('<div class="alert alert-danger">Nothing was saved: Table &lt;img src=x onerror=alert(1)&gt; is marked as crashed &amp; &quot;broken&quot;</div>', $html);
        $this->assertStringNotContainsString('<img', $html);
    }

    public function testTheSettingsPageEscapesAnErrorWhenReadingTheCodes(): void
    {
        \ShopFixture::$failures = [new \RuntimeException('<script>alert(1)</script>')];

        $html = $this->module->getContent();

        $this->assertStringContainsString('<div class="alert alert-danger">&lt;script&gt;alert(1)&lt;/script&gt;</div>', $html);
        $this->assertStringNotContainsString('<script>', $html);
    }
}
