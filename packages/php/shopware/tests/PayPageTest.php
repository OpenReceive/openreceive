<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Tests;

use OpenReceive\Shopware\OpenReceive\Grants;
use OpenReceive\Shopware\OpenReceive\Runtime;
use OpenReceive\Shopware\Storefront\Controller\OpenReceiveController;
use OpenReceive\Shopware\Tests\Fixtures\Plugin;
use OpenReceive\Shopware\Tests\Fixtures\Shop;
use PHPUnit\Framework\TestCase;
use Shopware\Core\Test\Generator;
use Shopware\Storefront\Page\GenericPageLoaderInterface;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Session\Session;
use Symfony\Component\HttpFoundation\Session\Storage\MockArraySessionStorage;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;
use Twig\Environment;
use Twig\Loader\ArrayLoader;
use Twig\TwigFilter;
use Twig\TwigFunction;

/**
 * The pay page for a customer who comes back to an order: what the
 * controller decides for the order its deep-link code opened, and the page
 * the plugin's own template makes of it.
 *
 * An order that can still be paid opens its checkout on the attempt the
 * customer left. An earlier swap of the order may still owe them a refund,
 * so its refund screen is on the page too, also once the order is paid,
 * cancelled or its transaction failed. That screen sends money to an address
 * the visitor types: it, the session's grant and the checkout's files are
 * there only behind the deep-link code, and only when such a swap exists.
 *
 * The template is rendered by Twig itself, over a bare base template in
 * place of the Storefront's and plain stand-ins for its asset, trans and
 * sw_sanitize.
 */
final class PayPageTest extends TestCase
{
    private Plugin $plugin;
    private OpenReceiveController $controller;

    protected function setUp(): void
    {
        $this->plugin = new Plugin(Shop::open('sqlite'));
        $this->controller = new OpenReceiveController(
            $this->plugin->orders,
            $this->plugin->settlement,
            $this->plugin->endpoint,
            $this->createStub(GenericPageLoaderInterface::class),
            $this->plugin->runtime,
        );
    }

    private static function request(): Request
    {
        $request = new Request();
        $request->setSession(new Session(new MockArraySessionStorage()));

        return $request;
    }

    /** A swap the customer started: its row never says whether a deposit reached the provider. */
    private function swap(string $order, string $asset, int $age = 300): string
    {
        $hash = hash('sha256', $order . ':' . $asset);
        $this->plugin->runtime->repository()->commitAttempt($order, $hash, [
            'reference' => $order, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 30_000_000, 'created_at' => time() - $age, 'expires_at' => time() - $age + 600, 'fiat_quote' => null,
        ], ['version' => 1, 'provider_order' => [
            'provider' => 'fixedfloat', 'provider_order_id' => 'o-' . $asset, 'provider_token' => 't', 'pay_in_asset' => $asset,
            'deposit_address' => 'addr', 'deposit_amount' => '24.05', 'expires_at' => time() - $age + 900, 'state' => 'awaiting_deposit',
        ]]);

        return $hash;
    }

    /**
     * The pay page for the order: what the controller decided, the page's
     * HTML, and whether the browser's session may now use the checkout's routes.
     *
     * @return array{view: array<string, mixed>, html: string, granted: bool}
     */
    private function open(string $order): array
    {
        $found = $this->plugin->orders->find($order);
        self::assertNotNull($found);
        $request = self::request();
        $view = $this->controller->payView($found, $request);

        return ['view' => $view, 'html' => self::render($view), 'granted' => Grants::allows($request, $order)];
    }

    /** @param array<string, mixed> $view */
    private static function render(array $view): string
    {
        $template = (string) file_get_contents(\dirname(__DIR__) . '/src/Resources/views/storefront/page/openreceive/pay.html.twig');
        $template = str_replace("{% sw_extends '@Storefront/storefront/base.html.twig' %}", "{% extends 'base.html.twig' %}", $template, $extended);
        self::assertSame(1, $extended);
        $twig = new Environment(new ArrayLoader([
            'base.html.twig' => '<head>{% block base_head %}{% endblock %}</head><body>{% block base_content %}{% endblock %}{% block base_body_script %}{% endblock %}</body>',
            'pay.html.twig' => $template,
        ]), ['strict_variables' => true, 'autoescape' => 'html']);
        $twig->addFunction(new TwigFunction('asset', static fn (string $path, ?string $package = null): string => '/' . $path));
        $twig->addFilter(new TwigFilter('trans', static fn (string $key, array $arguments = []): string => $key));
        $twig->addFilter(new TwigFilter('sw_sanitize', static fn (string $text): string => $text));

        return $twig->render('pay.html.twig', ['openreceive' => [
            'reference' => $view['order']['id'],
            'number' => $view['order']['number'],
            'status' => $view['status'],
            'resume' => $view['resume'],
            'refunds' => $view['refunds'],
            'prefix' => Runtime::ENGINE_PREFIX,
            'continueUrl' => '/account/order/' . $view['order']['deep_link_code'],
            'assetDir' => OpenReceiveController::ASSET_DIR,
            'version' => Runtime::VERSION,
        ]]);
    }

    /**
     * The checkout elements on the page, each as its attributes.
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

    public function testAnOrderThatWaitsOpensOnTheAttemptTheCustomerLeft(): void
    {
        [$fresh] = $this->plugin->shop->order();
        $page = $this->open($fresh);
        self::assertSame([['reference' => $fresh, 'prefix' => '/openreceive', 'resumable' => 'true']], self::checkouts($page['html']));
        self::assertTrue($page['granted']);

        [$invoiced] = $this->plugin->shop->order();
        $invoice = $this->plugin->invoice($invoiced);
        self::assertSame(
            [['reference' => $invoiced, 'prefix' => '/openreceive', 'resume-payment-hash' => $invoice, 'resume-payment-rail' => 'lightning', 'resumable' => 'true']],
            self::checkouts($this->open($invoiced)['html']),
        );

        [$swapped] = $this->plugin->shop->order();
        $swap = $this->swap($swapped, 'USDT_TRON');
        self::assertSame(
            [['reference' => $swapped, 'prefix' => '/openreceive', 'resume-payment-hash' => $swap, 'resume-payment-rail' => 'swap', 'resumable' => 'true']],
            self::checkouts($this->open($swapped)['html']),
            'the newest attempt is the swap: the checkout resumes it, and no second element shows it',
        );
    }

    public function testAnEarlierSwapOfAnOrderThatWaitsGetsItsRefundScreenAboveTheCheckout(): void
    {
        [$order] = $this->plugin->shop->order();
        $swap = $this->swap($order, 'USDT_TRON');
        $invoice = $this->plugin->invoice($order);
        $page = $this->open($order);

        self::assertSame([
            ['refund-only' => '', 'reference' => $order, 'prefix' => '/openreceive', 'resume-payment-hash' => $swap],
            ['reference' => $order, 'prefix' => '/openreceive', 'resume-payment-hash' => $invoice, 'resume-payment-rail' => 'lightning', 'resumable' => 'true'],
        ], self::checkouts($page['html']));
        self::assertSame(1, substr_count($page['html'], 'openreceive-checkout.js'));
    }

    public function testAPaidOrderWhoseEarlierSwapMayOweARefundShowsThatRefundScreen(): void
    {
        [$order, $transaction] = $this->plugin->shop->order();
        $swap = $this->swap($order, 'USDT_TRON');
        $this->plugin->payAndReconcile($this->plugin->invoice($order));
        self::assertSame('paid', $this->plugin->shop->transactionState($transaction));
        $page = $this->open($order);

        self::assertSame('paid', $page['view']['status']);
        self::assertSame([['refund-only' => '', 'reference' => $order, 'prefix' => '/openreceive', 'resume-payment-hash' => $swap]], self::checkouts($page['html']));
        self::assertStringContainsString('openreceive-checkout.css', $page['html']);
        self::assertStringContainsString('openreceive-checkout.js', $page['html']);
        self::assertStringNotContainsString('openreceive-settled', $page['html'], 'nothing on this page waits for a payment');
        self::assertStringContainsString('openreceive.pay.paid', $page['html']);
        self::assertTrue($page['granted'], 'the refund screen asks the checkout\'s routes');
    }

    public function testACancelledOrderAndAFailedTransactionShowAnEarlierSwapsRefundScreen(): void
    {
        [$cancelled] = $this->plugin->shop->order(orderState: 'cancelled');
        [$failed] = $this->plugin->shop->order(transactionState: 'failed');
        foreach (['cancelled' => $cancelled, 'failed' => $failed] as $why => $order) {
            $swap = $this->swap($order, 'USDT_TRON');
            $page = $this->open($order);
            self::assertSame('closed', $page['view']['status'], $why);
            self::assertSame([['refund-only' => '', 'reference' => $order, 'prefix' => '/openreceive', 'resume-payment-hash' => $swap]], self::checkouts($page['html']), $why);
            self::assertStringContainsString('openreceive.pay.closed', $page['html'], $why);
            self::assertTrue($page['granted'], $why);
        }
    }

    public function testAClosedOrderWithNoSwapToRefundGetsNoElementNoGrantAndNoCheckoutFiles(): void
    {
        // Paid over Lightning, never a swap.
        [$paid] = $this->plugin->shop->order();
        $this->plugin->payAndReconcile($this->plugin->invoice($paid));
        // Paid by its swap: a settled swap owes nothing.
        [$swapped] = $this->plugin->shop->order();
        $this->plugin->runtime->repository()->markPaidOnce($this->swap($swapped, 'USDT_TRON'), time(), null, static function (): void {
        });
        // Cancelled, its swap long past the window a refund screen is offered in.
        [$old] = $this->plugin->shop->order(orderState: 'cancelled');
        $this->swap($old, 'USDT_TRON', age: 40 * 86_400);
        // Cancelled before any attempt.
        [$untouched] = $this->plugin->shop->order(orderState: 'cancelled');

        foreach (['paid' => $paid, 'paid by its swap' => $swapped, 'an old swap' => $old, 'no attempt' => $untouched] as $why => $order) {
            $page = $this->open($order);
            self::assertNotSame('payable', $page['view']['status'], $why);
            self::assertStringNotContainsString('<openreceive-checkout', $page['html'], $why);
            self::assertStringNotContainsString('openreceive-checkout.', $page['html'], $why);
            self::assertFalse($page['granted'], $why);
        }
    }

    public function testWithoutTheOrdersDeepLinkCodeThereIsNoPageAndNoGrant(): void
    {
        [$order, , $code] = $this->plugin->shop->order(orderState: 'cancelled');
        $this->swap($order, 'USDT_TRON');
        $request = self::request();
        foreach ([strrev($code), $order, str_repeat('0', 32)] as $guess) {
            try {
                $this->controller->pay($guess, $request, Generator::generateSalesChannelContext());
                self::fail('a page was shown for ' . $guess);
            } catch (NotFoundHttpException) {
                self::assertFalse(Grants::allows($request, $order));
            }
        }
    }
}
