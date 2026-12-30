<?php

declare(strict_types=1);

namespace OpenReceiveHikaShop\Tests;

use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\PdoConnection;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceiveHikaShop\Grants;
use OpenReceiveHikaShop\Runtime;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/joomla.php';
require_once dirname(__DIR__) . '/plg_hikashoppayment_openreceive/openreceive.php';

/**
 * What the plugin prints on an order's pages for a customer who comes back,
 * through the plugin's own hooks, over stand-ins for Joomla's and HikaShop's
 * classes (Fixtures/joomla.php) and the engine's real payment table.
 *
 * HikaShop shows its thank-you page and the order's page for the order's own
 * token, or to the order's signed-in customer, and runs the plugin's hooks
 * only then. Both open the checkout on the attempt the customer left. An
 * earlier swap of the order may still owe them a refund, so its refund screen
 * is there too, also once the order is paid or cancelled; an order with no
 * such swap gets nothing then, and no permission in the session.
 */
final class OrderPagesTest extends TestCase
{
    private const PREFIX = '/index.php?option=com_hikashop&amp;ctrl=checkout&amp;task=notify&amp;notif_payment=openreceive&amp;tmpl=component&amp;format=raw&amp;lang=en&amp;path=';

    private \PDO $pdo;

    private SqlPaymentRepository $repository;

    private \plgHikashoppaymentOpenreceive $plugin;

    protected function setUp(): void
    {
        \JoomlaFixture::reset();
        $this->pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $this->pdo->exec('CREATE TABLE jos_hikashop_order (order_id INTEGER NOT NULL PRIMARY KEY, order_number VARCHAR(255) NOT NULL, order_status VARCHAR(255) NOT NULL, order_user_id INTEGER NOT NULL, order_full_price DECIMAL(17,5) NOT NULL, order_currency_id INTEGER NOT NULL, order_payment_id INTEGER NOT NULL, order_type VARCHAR(255) NOT NULL, order_payment_method VARCHAR(255) NOT NULL)');
        // The plugin's own connection is the link of Joomla's MySQL driver; here it is this SQLite one.
        $connection = new PdoConnection($this->pdo);
        (new \ReflectionProperty(Runtime::class, 'connection'))->setValue(null, $connection);
        PaymentsSchema::migrate($connection, Runtime::table(), Runtime::metaTable());
        $this->repository = new SqlPaymentRepository($connection, null, Runtime::table(), Runtime::metaTable());
        $this->plugin = new \plgHikashoppaymentOpenreceive();
    }

    protected function tearDown(): void
    {
        (new \ReflectionProperty(Runtime::class, 'connection'))->setValue(null, null);
        \JoomlaFixture::reset();
    }

    /** The order as HikaShop hands it to the plugin's hooks. */
    private function order(int $id, string $status = 'created', string $method = Runtime::PLUGIN): object
    {
        $this->pdo->prepare('INSERT INTO jos_hikashop_order (order_id, order_number, order_status, order_user_id, order_full_price, order_currency_id, order_payment_id, order_type, order_payment_method) VALUES (?, ?, ?, 5, ?, 1, 3, ?, ?)')
            ->execute([$id, 'A' . $id, $status, '50.00000', 'sale', $method]);
        return (object) ['order_id' => $id, 'order_status' => $status, 'order_payment_method' => $method];
    }

    private function moveTo(int $order, string $status): object
    {
        $this->pdo->prepare('UPDATE jos_hikashop_order SET order_status = ? WHERE order_id = ?')->execute([$status, $order]);
        return (object) ['order_id' => $order, 'order_status' => $status, 'order_payment_method' => Runtime::PLUGIN];
    }

    private function lightning(int $order, string $name): string
    {
        $hash = hash('sha256', $name);
        $this->repository->commitAttempt((string) $order, $hash, [
            'reference' => (string) $order, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 62_500_000, 'created_at' => time() - 60, 'expires_at' => time() + 540, 'fiat_quote' => null,
        ]);
        return $hash;
    }

    /** A swap the customer started: its row never says whether a deposit reached the provider. */
    private function swap(int $order, string $asset, int $age = 300): string
    {
        $hash = hash('sha256', $order . ':' . $asset);
        $this->repository->commitAttempt((string) $order, $hash, [
            'reference' => (string) $order, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 62_500_000, 'created_at' => time() - $age, 'expires_at' => time() - $age + 600, 'fiat_quote' => null,
        ], ['version' => 1, 'provider_order' => [
            'provider' => 'fixedfloat', 'provider_order_id' => 'o-' . $asset, 'provider_token' => 't', 'pay_in_asset' => $asset,
            'deposit_address' => 'addr', 'deposit_amount' => '50.05', 'expires_at' => time() - $age + 900, 'state' => 'awaiting_deposit',
        ]]);
        return $hash;
    }

    private function settle(string $hash): void
    {
        $this->repository->markPaidOnce($hash, time(), null, static function (): void {
        });
    }

    /** HikaShop's thank-you page: what the plugin hands it for the order. */
    private function thankYou(object $order): string|array
    {
        return $this->plugin->getThankYouContent($order);
    }

    /** The order's page: what the plugin prints under the products, for the kind of page given. */
    private function orderPage(object $order, string $type = 'order_front_show'): string
    {
        ob_start();
        try {
            $this->plugin->onAfterOrderProductsListingDisplay($order, $type);
        } finally {
            $html = (string) ob_get_clean();
        }
        return $html;
    }

    private static function granted(int $order): bool
    {
        return Grants::allows((string) \JoomlaFixture::session()->get(Runtime::SESSION_GRANTS, ''), $order);
    }

    /**
     * The checkout elements in the HTML, each as its attributes.
     *
     * @return list<array<string, string>>
     */
    private static function checkouts(string $html): array
    {
        preg_match_all('/<openreceive-checkout\b([^>]*)>/', $html, $tags);
        $elements = [];
        foreach ($tags[1] as $attributes) {
            preg_match_all('/([a-z-]+)(?:="([^"]*)")?/', $attributes, $pairs, PREG_SET_ORDER);
            $element = [];
            foreach ($pairs as $pair) {
                $element[$pair[1]] = $pair[2] ?? '';
            }
            $elements[] = $element;
        }
        return $elements;
    }

    public function testAnUnpaidOrderOpensOnTheAttemptTheCustomerLeft(): void
    {
        $fresh = $this->order(7);
        $content = $this->thankYou($fresh);
        $this->assertIsArray($content);
        $this->assertTrue($content['awaiting_payment']);
        $this->assertStringStartsWith('<section>', $content['html']);
        $this->assertSame([['reference' => '7', 'prefix' => self::PREFIX, 'resumable' => 'true']], self::checkouts($content['html']));
        $this->assertTrue(self::granted(7));

        $invoiced = $this->order(8);
        $invoice = $this->lightning(8, 'the live invoice');
        $resumed = [['reference' => '8', 'prefix' => self::PREFIX, 'resume-payment-hash' => $invoice, 'resume-payment-rail' => 'lightning', 'resumable' => 'true']];
        $this->assertSame($resumed, self::checkouts($this->thankYou($invoiced)['html']));
        $this->assertSame($resumed, self::checkouts($this->orderPage($invoiced)));

        $swapped = $this->order(9);
        $swap = $this->swap(9, 'USDT_TRON');
        $this->assertSame(
            [['reference' => '9', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resume-payment-rail' => 'swap', 'resumable' => 'true']],
            self::checkouts($this->orderPage($swapped)),
            'the newest attempt is the swap: the checkout resumes it, and no second element shows it',
        );
    }

    public function testAnEarlierSwapOfAnUnpaidOrderGetsItsRefundScreenAboveTheCheckout(): void
    {
        $order = $this->order(7);
        $swap = $this->swap(7, 'USDT_TRON');
        $invoice = $this->lightning(7, 'the invoice the customer switched to');
        $expected = [
            ['refund-only' => '', 'reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resumable' => 'true'],
            ['reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $invoice, 'resume-payment-rail' => 'lightning', 'resumable' => 'true'],
        ];

        $content = $this->thankYou($order);
        $this->assertTrue($content['awaiting_payment']);
        $this->assertSame($expected, self::checkouts($content['html']));
        $html = $this->orderPage($order);
        $this->assertSame($expected, self::checkouts($html));
        $this->assertSame(1, substr_count($html, 'name="csrf-token"'));
        $this->assertSame(1, substr_count($html, 'openreceive-checkout.js'));
        $this->assertStringContainsString("event.target.hasAttribute('refund-only')) { return; }", $html, 'a refund screen never reloads the page as paid');
    }

    public function testAPaidOrderWhoseEarlierSwapMayOweARefundShowsThatRefundScreen(): void
    {
        $this->order(7);
        $swap = $this->swap(7, 'USDT_TRON');
        $this->settle($this->lightning(7, 'the invoice that was paid'));
        $paid = $this->moveTo(7, 'confirmed');
        $expected = [['refund-only' => '', 'reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resumable' => 'true']];

        $content = $this->thankYou($paid);
        $this->assertIsArray($content);
        $this->assertSame(['html'], array_keys($content), 'HikaShop drops the HTML of a paid order that says it awaits its payment');
        $html = $content['html'];
        $this->assertSame($expected, self::checkouts($html));
        $this->assertStringNotContainsString('<section', $html, 'no card around a refund screen that may have nothing to give');
        $token = (string) \JoomlaFixture::session()->get('session.token');
        $this->assertStringContainsString('<meta name="csrf-token" content="' . $token . '">', $html);
        $this->assertStringContainsString('/media/plg_hikashoppayment_openreceive/openreceive-checkout.css', $html);
        $this->assertStringContainsString('<script type="module" src="/media/plg_hikashoppayment_openreceive/openreceive-checkout.js', $html);
        $this->assertStringNotContainsString('openreceive-settled', $html, 'nothing on this page waits for a payment');
        $this->assertSame('', trim(strip_tags($html)));
        $this->assertTrue(self::granted(7), 'the refund screen asks the checkout\'s routes');

        \JoomlaFixture::reset();
        $this->assertSame($expected, self::checkouts($this->orderPage($paid)));
        $this->assertTrue(self::granted(7));
    }

    public function testACancelledOrderWithAnEarlierSwapShowsItsRefundScreen(): void
    {
        $this->order(7);
        $swap = $this->swap(7, 'USDT_TRON');
        $cancelled = $this->moveTo(7, 'cancelled');
        $expected = [['refund-only' => '', 'reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resumable' => 'true']];

        $this->assertSame($expected, self::checkouts($this->orderPage($cancelled)));
        $this->assertSame($expected, self::checkouts($this->thankYou($cancelled)['html']));
    }

    public function testAClosedOrderWithNoSwapToRefundGetsNoElementNoGrantAndNoCheckoutFiles(): void
    {
        // Paid over Lightning, never a swap.
        $this->order(7);
        $this->settle($this->lightning(7, 'paid'));
        // Paid by its swap: a settled swap owes nothing.
        $this->order(8);
        $this->settle($this->swap(8, 'USDT_TRON'));
        // Cancelled, its swap long past the window a refund screen is offered in.
        $this->order(9);
        $this->swap(9, 'USDT_TRON', age: 40 * 86_400);

        foreach ([7 => 'confirmed', 8 => 'confirmed', 9 => 'cancelled'] as $id => $status) {
            $order = $this->moveTo($id, $status);
            $this->assertSame('', $this->thankYou($order), "order {$id}");
            $this->assertSame('', $this->orderPage($order), "order {$id}");
            $this->assertFalse(self::granted($id), "order {$id}");
        }
        $this->assertFalse(\JoomlaFixture::session()->has('session.token'));
    }

    /**
     * HikaShop prints the order page's hook inside that page's own form. A
     * browser drops a form written inside another one, and the refund screen's
     * address form would go with it: nothing would answer its button.
     */
    public function testTheOrdersPageMovesItsCheckoutOutOfHikaShopsForm(): void
    {
        $unpaid = $this->order(7);
        $this->order(8);
        $this->swap(8, 'USDT_TRON');
        $cancelled = $this->moveTo(8, 'cancelled');
        $moved = '#\A<div data-openreceive-order-page>.*<openreceive-checkout\b[^>]*></openreceive-checkout>\s*</div>\s*<script>.*\.closest\(\'form\'\).*\.insertBefore\(.*</script>\z#s';

        $this->assertMatchesRegularExpression($moved, trim($this->orderPage($unpaid)), 'the checkout of an unpaid order');
        $this->assertMatchesRegularExpression($moved, trim($this->orderPage($cancelled)), 'the refund screen of a cancelled order');
        // The thank-you page prints the same elements outside any form.
        $this->assertStringNotContainsString('data-openreceive-order-page', $this->thankYou($unpaid)['html']);
        $this->assertStringNotContainsString('data-openreceive-order-page', $this->thankYou($cancelled)['html']);
        $this->assertStringNotContainsString('<script>', $this->thankYou($cancelled)['html']);
    }

    /** The same event runs for the back office's order page and for every order email. */
    public function testOnlyTheStorefrontsOrderPageIsPrintedOn(): void
    {
        $unpaid = $this->order(7);
        $this->swap(7, 'USDT_TRON');
        $this->lightning(7, 'the invoice the customer switched to');
        $this->order(8);
        $this->swap(8, 'USDT_TRON');
        $paid = $this->moveTo(8, 'confirmed');

        foreach (['order_back_show', 'order_back_invoice', 'email_notification_html'] as $type) {
            $this->assertSame('', $this->orderPage($unpaid, $type), $type);
            $this->assertSame('', $this->orderPage($paid, $type), $type);
        }
        $this->assertFalse(self::granted(7));
        $this->assertFalse(self::granted(8));
    }

    public function testAnOrderOfAnotherPaymentMethodGetsNothing(): void
    {
        $other = $this->order(7, 'confirmed', 'banktransfer');
        $this->swap(7, 'USDT_TRON');

        $this->assertSame('', $this->thankYou($other));
        $this->assertSame('', $this->orderPage($other));
        $this->assertSame('', $this->thankYou((object) ['order_id' => 99]));
        $this->assertSame('', $this->thankYou((object) []));
        $this->assertFalse(self::granted(7));
    }

    public function testAttemptsThatCannotBeReadLeaveTheOrdersPagesAsTheyWere(): void
    {
        $unpaid = $this->order(7);
        $this->swap(7, 'USDT_TRON');
        $this->order(8);
        $this->swap(8, 'USDT_TRON');
        $paid = $this->moveTo(8, 'confirmed');
        $this->pdo->exec('DROP TABLE ' . Runtime::table());

        $this->assertSame([['reference' => '7', 'prefix' => self::PREFIX, 'resumable' => 'true']], self::checkouts($this->orderPage($unpaid)));
        $this->assertSame('', $this->thankYou($paid));
        $this->assertSame('', $this->orderPage($paid));
        $this->assertFalse(self::granted(8));
    }
}
