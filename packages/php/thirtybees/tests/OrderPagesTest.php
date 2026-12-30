<?php

declare(strict_types=1);

namespace OpenReceiveThirtyBees\Tests;

use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\PdoConnection;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceiveThirtyBees\Grants;
use OpenReceiveThirtyBees\Runtime;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/shop.php';
require_once dirname(__DIR__) . '/openreceive/openreceive.php';

/**
 * What the module prints on an order's pages for a customer who comes back,
 * through the module's own hooks, over stand-ins for thirty bees' classes
 * (Fixtures/shop.php) and the engine's real payment table.
 *
 * The order confirmation (thirty bees shows it to the customer who placed the
 * order, with its secure key) and the order's page in the signed-in
 * customer's account open the checkout on the attempt the customer left. An
 * earlier swap of the order may still owe them a refund, so its refund screen
 * is there too, also once the order can no longer be paid. That screen sends
 * money to an address the visitor types: guest tracking, which an order
 * reference and an email open, never prints it, and stays as it was.
 */
final class OrderPagesTest extends TestCase
{
    private const AWAITING = 31;

    private const PAID = 2;

    private const CANCELED = 6;

    private const OWNER = 5;

    private const PREFIX = '/module/openreceive/api?path=';

    private const ORDER_PAGE = 'https://shop.example/index.php?controller=order-detail&amp;id_order=';

    private const PAID_LINE = '<p class="alert alert-success openreceive-paid">Payment received. Thank you.</p>';

    private \PDO $pdo;

    private SqlPaymentRepository $repository;

    private \OpenReceive $module;

    protected function setUp(): void
    {
        $this->pdo = \ShopFixture::reset();
        \ShopFixture::$configuration = [Runtime::AWAITING_SETTING => self::AWAITING, 'PS_OS_OUTOFSTOCK_UNPAID' => 12, 'PS_OS_PAYMENT' => self::PAID];
        \ShopFixture::$paidStates = [self::PAID];
        $this->pdo->exec("INSERT INTO tb_currency (id_currency, iso_code) VALUES (1, 'USD')");
        // The engine's connection makes PDO throw; the shop's link stays silent outside the engine's work.
        $this->repository = Runtime::engineWork(function (): SqlPaymentRepository {
            $engine = new PdoConnection($this->pdo);
            PaymentsSchema::migrate($engine, Runtime::table(), Runtime::metaTable());
            return new SqlPaymentRepository($engine, null, Runtime::table(), Runtime::metaTable());
        });
        $this->module = new \OpenReceive();
    }

    private function order(int $id, int $state = self::AWAITING, string $module = Runtime::MODULE): \Order
    {
        $this->pdo->prepare('INSERT INTO tb_orders (id_order, reference, id_cart, id_customer, id_currency, current_state, module, total_paid_tax_incl) VALUES (?, ?, ?, ?, 1, ?, ?, ?)')
            ->execute([$id, 'REF' . $id, 40 + $id, self::OWNER, $state, $module, '50.000000']);
        return new \Order($id);
    }

    private function moveTo(int $order, int $state): \Order
    {
        $this->pdo->prepare('UPDATE tb_orders SET current_state = ? WHERE id_order = ?')->execute([$state, $order]);
        return new \Order($order);
    }

    private function lightning(int $order, string $name): string
    {
        $hash = hash('sha256', $name);
        Runtime::engineWork(fn () => $this->repository->commitAttempt((string) $order, $hash, [
            'reference' => (string) $order, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 62_500_000, 'created_at' => time() - 60, 'expires_at' => time() + 540, 'fiat_quote' => null,
        ]));
        return $hash;
    }

    /** A swap the customer started: its row never says whether a deposit reached the provider. */
    private function swap(int $order, string $asset, int $age = 300): string
    {
        $hash = hash('sha256', $order . ':' . $asset);
        Runtime::engineWork(fn () => $this->repository->commitAttempt((string) $order, $hash, [
            'reference' => (string) $order, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 62_500_000, 'created_at' => time() - $age, 'expires_at' => time() - $age + 600, 'fiat_quote' => null,
        ], ['version' => 1, 'provider_order' => [
            'provider' => 'fixedfloat', 'provider_order_id' => 'o-' . $asset, 'provider_token' => 't', 'pay_in_asset' => $asset,
            'deposit_address' => 'addr', 'deposit_amount' => '50.05', 'expires_at' => time() - $age + 900, 'state' => 'awaiting_deposit',
        ]]));
        return $hash;
    }

    private function settle(string $hash): void
    {
        Runtime::engineWork(fn () => $this->repository->markPaidOnce($hash, time(), null, static function (): void {
        }));
    }

    /** A browser with no cookie and nobody signed in. */
    private function newBrowser(): void
    {
        \Context::reset();
        $this->module->context = \Context::getContext();
    }

    /** The browser's customer: signed in with their account, or a guest still in their checkout's session. */
    private function customer(int $id, bool $guest = false): void
    {
        $customer = new \Customer($id);
        $customer->logged = true;
        $customer->is_guest = $guest;
        \Context::getContext()->customer = $customer;
    }

    /** The order confirmation page, which thirty bees shows to the customer who placed the order, with its secure key. */
    private function confirmation(\Order $order): string
    {
        return $this->module->hookDisplayPaymentReturn(['objOrder' => $order]);
    }

    /** The order's page in the account of its signed-in customer. */
    private function accountPage(\Order $order): string
    {
        $this->customer(self::OWNER);
        return $this->module->hookDisplayOrderDetail(['order' => $order]);
    }

    /** Guest tracking: the same hook, in a browser that is not signed in to the order's account. */
    private function guestTracking(\Order $order): string
    {
        return $this->module->hookDisplayOrderDetail(['order' => $order]);
    }

    private static function granted(int $order): bool
    {
        return Grants::allows((string) \Context::getContext()->cookie->{Runtime::COOKIE_GRANTS}, $order);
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
        $this->assertSame([['reference' => '7', 'prefix' => self::PREFIX, 'resumable' => 'true', 'data-paid-page' => '']], self::checkouts($this->confirmation($fresh)));
        $this->assertTrue(self::granted(7));

        $invoiced = $this->order(8);
        $invoice = $this->lightning(8, 'the live invoice');
        $resumed = ['reference' => '8', 'prefix' => self::PREFIX, 'resume-payment-hash' => $invoice, 'resume-payment-rail' => 'lightning', 'resumable' => 'true'];
        $this->assertSame([$resumed + ['data-paid-page' => '']], self::checkouts($this->confirmation($invoiced)));
        $this->assertSame([$resumed + ['data-paid-page' => self::ORDER_PAGE . '8']], self::checkouts($this->accountPage($invoiced)));

        $swapped = $this->order(9);
        $swap = $this->swap(9, 'USDT_TRON');
        $this->assertSame(
            [['reference' => '9', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resume-payment-rail' => 'swap', 'resumable' => 'true', 'data-paid-page' => '']],
            self::checkouts($this->confirmation($swapped)),
            'the newest attempt is the swap: the checkout resumes it, and no second element shows it',
        );
    }

    public function testAnEarlierSwapOfAnUnpaidOrderGetsItsRefundScreenAboveTheCheckout(): void
    {
        $order = $this->order(7);
        $swap = $this->swap(7, 'USDT_TRON');
        $invoice = $this->lightning(7, 'the invoice the customer switched to');
        $refund = ['refund-only' => '', 'reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resumable' => 'true'];
        $checkout = ['reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $invoice, 'resume-payment-rail' => 'lightning', 'resumable' => 'true'];

        $html = $this->confirmation($order);
        $this->assertSame([$refund, $checkout + ['data-paid-page' => '']], self::checkouts($html));
        $this->assertSame(1, substr_count($html, 'name="csrf-token"'));
        $this->assertSame(1, substr_count($html, 'openreceive-checkout.js'));
        $this->assertStringContainsString('if (event.target.hasAttribute("refund-only")) { return; }', $html, 'a refund screen never sends the browser to the paid page');
        $this->assertSame([$refund, $checkout + ['data-paid-page' => self::ORDER_PAGE . '7']], self::checkouts($this->accountPage($order)));
    }

    public function testAPaidOrderWhoseEarlierSwapMayOweARefundShowsThatRefundScreen(): void
    {
        $this->order(7);
        $swap = $this->swap(7, 'USDT_TRON');
        $this->settle($this->lightning(7, 'the invoice that was paid'));
        $paid = $this->moveTo(7, self::PAID);
        $expected = [['refund-only' => '', 'reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resumable' => 'true']];

        $html = $this->confirmation($paid);
        $this->assertSame($expected, self::checkouts($html));
        $token = (string) \Context::getContext()->cookie->{Runtime::COOKIE_CSRF};
        $this->assertMatchesRegularExpression('/\A[0-9a-f]{64}\z/', $token);
        $this->assertStringContainsString('<meta name="csrf-token" content="' . $token . '">', $html);
        $this->assertStringContainsString('/modules/openreceive/views/assets/openreceive-checkout.css', $html);
        // The checkout's script, added by the inline one: order history loads this HTML with jQuery.
        $this->assertStringContainsString('/modules/openreceive/views/assets/openreceive-checkout.js', $html);
        $this->assertStringEndsWith(self::PAID_LINE, $html);
        $this->assertTrue(self::granted(7), 'the refund screen asks the checkout\'s routes');

        $this->newBrowser();
        $this->assertSame($expected, self::checkouts($this->accountPage($paid)));
        $this->assertTrue(self::granted(7));
    }

    public function testACanceledOrderWithAnEarlierSwapShowsItsRefundScreenAndNoWords(): void
    {
        $this->order(7);
        $swap = $this->swap(7, 'USDT_TRON');
        $html = $this->accountPage($this->moveTo(7, self::CANCELED));

        $this->assertSame([['refund-only' => '', 'reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resumable' => 'true']], self::checkouts($html));
        $this->assertSame('', trim(strip_tags((string) preg_replace('#<script>.*?</script>#s', '', $html))));
        $this->assertTrue(self::granted(7));
    }

    public function testAClosedOrderWithNoSwapToRefundGetsNoElementNoGrantAndNoCheckoutFiles(): void
    {
        // Paid over Lightning, never a swap.
        $this->order(7);
        $this->settle($this->lightning(7, 'paid'));
        // Paid by its swap: a settled swap owes nothing.
        $this->order(8);
        $this->settle($this->swap(8, 'USDT_TRON'));
        // Canceled, its swap long past the window a refund screen is offered in.
        $this->order(9);
        $this->swap(9, 'USDT_TRON', age: 40 * 86_400);

        foreach ([7 => self::PAID, 8 => self::PAID, 9 => self::CANCELED] as $id => $state) {
            $order = $this->moveTo($id, $state);
            foreach ([$this->confirmation($order), $this->accountPage($order)] as $html) {
                $this->assertSame($state === self::PAID ? self::PAID_LINE : '', $html, "order {$id}");
            }
            $this->assertFalse(self::granted($id), "order {$id}");
        }
        $this->assertFalse(\Context::getContext()->cookie->{Runtime::COOKIE_CSRF});
    }

    /** An order reference and an email open guest tracking: too little for a refund to an address the visitor types. */
    public function testGuestTrackingNeverPrintsARefundScreen(): void
    {
        $this->order(7);
        $this->swap(7, 'USDT_TRON');
        $this->lightning(7, 'the invoice the customer switched to');

        // Not signed in, a guest still in their checkout's session, and another customer signed in.
        $visitors = [
            'nobody' => static function (): void {
            },
            'the guest who placed it' => fn () => $this->customer(self::OWNER, guest: true),
            'another customer' => fn () => $this->customer(self::OWNER + 1),
        ];
        foreach ($visitors as $who => $arrive) {
            $this->newBrowser();
            $arrive();
            // Unpaid: the checkout as it always was, on the method grid, and no refund screen.
            $html = $this->guestTracking(new \Order(7));
            $this->assertSame([['reference' => '7', 'prefix' => self::PREFIX, 'resumable' => 'true', 'data-paid-page' => self::ORDER_PAGE . '7']], self::checkouts($html), $who);
            $this->assertStringNotContainsString('<openreceive-checkout refund-only', $html, $who);
        }

        foreach ([self::PAID => self::PAID_LINE, self::CANCELED => ''] as $state => $prints) {
            $closed = $this->moveTo(7, $state);
            foreach ($visitors as $who => $arrive) {
                $this->newBrowser();
                $arrive();
                $this->assertSame($prints, $this->guestTracking($closed), $who);
                $this->assertFalse(self::granted(7), $who);
            }
        }
    }

    public function testAnOrderOfAnotherModuleGetsNothing(): void
    {
        $other = $this->order(7, self::PAID, 'bankwire');
        $this->swap(7, 'USDT_TRON');

        $this->assertSame('', $this->confirmation($other));
        $this->assertSame('', $this->accountPage($other));
        $this->assertFalse(self::granted(7));
    }

    public function testAttemptsThatCannotBeReadLeaveAClosedOrdersPageAsItWas(): void
    {
        $this->order(7);
        $this->swap(7, 'USDT_TRON');
        $paid = $this->moveTo(7, self::PAID);
        $this->pdo->exec('DROP TABLE ' . Runtime::table());

        $this->assertSame(self::PAID_LINE, $this->confirmation($paid));
        $this->assertFalse(self::granted(7));
        $this->assertSame(\PDO::ERRMODE_SILENT, $this->pdo->getAttribute(\PDO::ATTR_ERRMODE), 'the shop\'s link is left as thirty bees runs it');
    }
}
