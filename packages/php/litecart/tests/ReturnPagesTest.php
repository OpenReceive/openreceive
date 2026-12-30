<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart\Tests;

use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\PdoConnection;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceiveLiteCart\Runtime;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/LiteCart.php';

/**
 * What an order's pages bring back for a customer who returns. The payment
 * page of an order still waiting opens its checkout on the attempt they left.
 * An earlier swap of the order may still owe them a refund, so its refund
 * screen is printed too: above the checkout, on the payment page of an order
 * that is no longer waiting, and on LiteCart's own order page.
 *
 * That screen sends money to an address the visitor types. It is printed only
 * where the address of the page carries the order's secret public key, and it
 * and the checkout's files are printed only when such a swap exists.
 *
 * The attempts are the engine's real rows, on SQLite; the page addresses come
 * from a stand-in for LiteCart's document::ilink.
 */
final class ReturnPagesTest extends TestCase
{
    private const ORDER = 7;
    private const KEY = 'the-orders-public-key';
    private const PREFIX = '/shop/ajax/openreceive_callback?order_id=7&amp;public_key=the-orders-public-key&amp;path=';

    private SqlPaymentRepository $repository;

    protected function setUp(): void
    {
        $db = new PdoConnection(new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]));
        PaymentsSchema::migrate($db);
        $this->repository = new SqlPaymentRepository($db, null);
    }

    private function lightning(string $name): string
    {
        $hash = hash('sha256', $name);
        $this->repository->commitAttempt((string) self::ORDER, $hash, [
            'reference' => (string) self::ORDER, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 14_000_000, 'created_at' => time() - 60, 'expires_at' => time() + 540, 'fiat_quote' => null,
        ]);
        return $hash;
    }

    /** A swap the customer started: its row never says whether a deposit reached the provider. */
    private function swap(string $asset, int $age = 300): string
    {
        $hash = hash('sha256', 'swap:' . $asset);
        $this->repository->commitAttempt((string) self::ORDER, $hash, [
            'reference' => (string) self::ORDER, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 14_000_000, 'created_at' => time() - $age, 'expires_at' => time() - $age + 600, 'fiat_quote' => null,
        ], ['version' => 1, 'provider_order' => [
            'provider' => 'fixedfloat', 'provider_order_id' => 'o-' . $asset, 'provider_token' => 't', 'pay_in_asset' => $asset,
            'deposit_address' => 'addr', 'deposit_amount' => '13.25', 'expires_at' => time() - $age + 900, 'state' => 'awaiting_deposit',
        ]]);
        return $hash;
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

    /** The payment page of an order still waiting, as pages/openreceive.inc.php prints it. */
    private function paymentPage(): string
    {
        return Runtime::checkoutHtml(self::ORDER, self::KEY, Runtime::returnAttempts(self::ORDER, true, $this->repository));
    }

    /** The payment page of an order that is no longer waiting. */
    private function closedPaymentPage(): string
    {
        return Runtime::refundScreensHtml(self::ORDER, self::KEY, Runtime::returnAttempts(self::ORDER, false, $this->repository)['refunds']);
    }

    private const PAID_PAGE = 'https://shop.example/shop/order_success?order_id=7&amp;public_key=the-orders-public-key';

    public function testAWaitingOrderWithNoAttemptOpensOnThePlainCheckout(): void
    {
        $this->assertSame(
            [['reference' => '7', 'prefix' => self::PREFIX, 'resumable' => 'true', 'data-paid-page' => self::PAID_PAGE]],
            self::checkouts($this->paymentPage()),
        );
        // A caller that names no attempts prints the same.
        $this->assertSame($this->paymentPage(), Runtime::checkoutHtml(self::ORDER, self::KEY));
    }

    public function testAWaitingOrderOpensOnTheAttemptTheCustomerLeft(): void
    {
        $invoice = $this->lightning('the live invoice');
        $this->assertSame(
            [['reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $invoice, 'resume-payment-rail' => 'lightning', 'resumable' => 'true', 'data-paid-page' => self::PAID_PAGE]],
            self::checkouts($this->paymentPage()),
        );
    }

    public function testAWaitingOrderWhoseNewestAttemptIsASwapResumesItInTheCheckoutAlone(): void
    {
        $swap = $this->swap('USDT_TRON');
        $this->assertSame(
            [['reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resume-payment-rail' => 'swap', 'resumable' => 'true', 'data-paid-page' => self::PAID_PAGE]],
            self::checkouts($this->paymentPage()),
        );
    }

    public function testAnEarlierSwapOfAWaitingOrderGetsItsRefundScreenAboveTheCheckout(): void
    {
        $swap = $this->swap('USDT_TRON');
        $invoice = $this->lightning('the invoice the customer switched to');
        $html = $this->paymentPage();

        $this->assertSame([
            ['refund-only' => '', 'reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resumable' => 'true'],
            ['reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $invoice, 'resume-payment-rail' => 'lightning', 'resumable' => 'true', 'data-paid-page' => self::PAID_PAGE],
        ], self::checkouts($html));
        $this->assertSame(1, substr_count($html, 'openreceive-checkout.js'));
        $this->assertStringContainsString('if (event.target.hasAttribute("refund-only")) { return; }', $html, 'a refund screen never sends the browser to the paid page');
    }

    public function testAnOrderThatNoLongerWaitsShowsAnEarlierSwapsRefundScreenAndNothingElse(): void
    {
        $swap = $this->swap('USDT_TRON');
        $html = $this->closedPaymentPage();

        $this->assertSame([['refund-only' => '', 'reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resumable' => 'true']], self::checkouts($html));
        $this->assertStringContainsString('/shop/ext/openreceive/assets/openreceive-checkout.css', $html);
        $this->assertStringContainsString('/shop/ext/openreceive/assets/openreceive-checkout.js', $html);
        $this->assertStringNotContainsString('openreceive-settled', $html, 'nothing on this page waits for a payment');
        $this->assertSame('', trim(strip_tags($html)), 'no words around the refund screen');
    }

    public function testAnOrderThatNoLongerWaitsAndHasNoSwapToRefundGetsNothing(): void
    {
        $this->assertSame('', $this->closedPaymentPage(), 'no attempt at all');

        $invoice = $this->lightning('paid');
        $this->repository->markPaidOnce($invoice, time(), null, static function (): void {
        });
        $this->assertSame('', $this->closedPaymentPage(), 'paid over Lightning, never a swap');
    }

    public function testASwapThatPaidTheOrderOrIsLongOverGetsNoRefundScreen(): void
    {
        $this->repository->markPaidOnce($this->swap('USDT_TRON'), time(), null, static function (): void {
        });
        $this->assertSame('', $this->closedPaymentPage(), 'a settled swap owes nothing');
    }

    public function testASwapPastTheRefundWindowGetsNoRefundScreen(): void
    {
        $this->swap('USDT_TRON', age: 40 * 86_400);
        $this->assertSame('', $this->closedPaymentPage());
    }

    public function testLiteCartsOwnOrderPageShowsTheRefundScreenOnlyWithTheOrdersKey(): void
    {
        $swap = $this->swap('USDT_TRON');
        $this->lightning('the invoice that was paid');

        $html = Runtime::orderPageRefundScreens(self::ORDER, self::KEY, self::KEY, $this->repository);
        $this->assertSame([['refund-only' => '', 'reference' => '7', 'prefix' => self::PREFIX, 'resume-payment-hash' => $swap, 'resumable' => 'true']], self::checkouts($html));
        $this->assertStringContainsString('openreceive-checkout.js', $html);

        foreach (['', 'another-orders-public-key', 'the-orders-public-ke', null, ['the-orders-public-key']] as $sent) {
            $this->assertSame('', Runtime::orderPageRefundScreens(self::ORDER, self::KEY, $sent, $this->repository), var_export($sent, true));
        }
        $this->assertSame('', Runtime::orderPageRefundScreens(self::ORDER, '', '', $this->repository), 'an order that has no key is shown to nobody');
    }

    public function testAttemptsThatCannotBeReadLeaveThePagesAsTheyWere(): void
    {
        // The engine's tables are missing.
        $unreadable = new SqlPaymentRepository(new PdoConnection(new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION])), null);

        $this->assertSame(['resume' => null, 'refunds' => []], Runtime::returnAttempts(self::ORDER, true, $unreadable));
        $this->assertSame(['resume' => null, 'refunds' => []], Runtime::returnAttempts(self::ORDER, false, $unreadable));
        $this->assertSame('', Runtime::orderPageRefundScreens(self::ORDER, self::KEY, self::KEY, $unreadable));
    }
}
