<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Tests;

use Magento\Checkout\Model\Session as CheckoutSession;
use Magento\Customer\Model\Session as CustomerSession;
use Magento\Framework\App\PageCache\FormKey as CookieFormKey;
use Magento\Framework\App\RequestInterface;
use Magento\Framework\App\ResourceConnection;
use Magento\Framework\Controller\Result\Forward;
use Magento\Framework\Controller\Result\ForwardFactory;
use Magento\Framework\Controller\Result\RedirectFactory;
use Magento\Framework\Data\Form\FormKey;
use Magento\Framework\DB\TransactionFactory;
use Magento\Framework\Escaper;
use Magento\Framework\Session\Config\ConfigInterface as SessionConfig;
use Magento\Framework\Stdlib\Cookie\CookieMetadataFactory;
use Magento\Framework\View\Element\Template\Context;
use Magento\Framework\View\Helper\SecureHtmlRenderer;
use Magento\Framework\View\Result\Page;
use Magento\Framework\View\Result\PageFactory;
use Magento\Sales\Api\Data\OrderInterface;
use Magento\Sales\Model\Order;
use Magento\Sales\Model\Order\Email\Sender\InvoiceSender;
use Magento\Sales\Model\Order\Email\Sender\OrderSender;
use Magento\Sales\Model\Order\Invoice;
use Magento\Sales\Model\Order\Payment;
use Magento\Sales\Model\OrderFactory;
use Magento\Sales\Model\ResourceModel\Order as OrderResource;
use Magento\Sales\Model\Service\InvoiceService;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\PdoConnection;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Payment\Block\Pay as PayBlock;
use OpenReceive\Payment\Controller\Pay\Index;
use OpenReceive\Payment\Model\Grants;
use OpenReceive\Payment\Model\Host;
use OpenReceive\Payment\Model\Logger;
use OpenReceive\Payment\Model\PayToken;
use OpenReceive\Payment\Model\Runtime;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/magento.php';
require_once __DIR__ . '/Fixtures/pay-page.php';

/**
 * The pay page for a customer who comes back to an order: through the
 * module's own controller, block and template, over stand-ins for Magento's
 * classes (Fixtures/) and the engine's real payment table on SQLite.
 *
 * An order still waiting opens its checkout on the attempt the customer left.
 * An earlier swap of the order may still owe them a refund, so its refund
 * screen is on the page too, also once the order can no longer be paid. That
 * screen sends money to an address the visitor types: it, the session's grant
 * and the checkout's files are there only for the holder of the order's pay
 * link or its signed-in customer, and only when such a swap exists.
 */
class PayPageTest extends TestCase
{
    private const CRYPT_KEY = 'the-installs-crypt-key';

    private SqlPaymentRepository $repository;

    private Host $host;

    private Runtime $runtime;

    private CheckoutSession $checkoutSession;

    private CustomerSession $customerSession;

    private CookieFormKey $formKeyCookie;

    protected function setUp(): void
    {
        OrderResource::$rows = [];
        $engine = new PdoConnection(new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]));
        PaymentsSchema::migrate($engine);
        $this->repository = new SqlPaymentRepository($engine, null);
        $this->checkoutSession = new CheckoutSession();
        $this->customerSession = new CustomerSession();
        $this->formKeyCookie = new CookieFormKey();
        $this->host = new Host(
            new ResourceConnection(),
            new OrderFactory(),
            new OrderResource(),
            $this->customerSession,
            $this->checkoutSession,
            new InvoiceService(),
            new TransactionFactory(),
            new OrderSender(),
            new InvoiceSender(),
            new Logger(new \Psr\Log\NullLogger()),
        );
        // The module's Runtime over this test's payment table; the pay token is made as Magento's install makes it.
        $this->runtime = new class ($this->repository, self::CRYPT_KEY) extends Runtime {
            public bool $tablesMissing = false;

            public function __construct(private readonly SqlPaymentRepository $payments, private readonly string $key)
            {
            }

            public function repository(): SqlPaymentRepository
            {
                if ($this->tablesMissing) {
                    throw new \RuntimeException('The OpenReceive tables are missing. Run bin/magento setup:upgrade.');
                }
                return $this->payments;
            }

            public function payTokenMatches(OrderInterface $order, mixed $sent): bool
            {
                return PayToken::matches((int) $order->getEntityId(), (string) $order->getProtectCode(), $this->key, $sent);
            }
        };
    }

    /** A placed order waiting for its payment, with its own protect code. */
    private function order(int $id, int $customer = 0): void
    {
        $order = new Order();
        $order->entityId = $id;
        $order->incrementId = sprintf('%09d', $id);
        $order->customerId = $customer;
        $order->protectCode = 'protect-code-of-' . $id;
        $order->state = $order->status = Order::STATE_PENDING_PAYMENT;
        $order->grandTotal = $order->baseGrandTotal = '50.0000';
        $order->payment = new Payment();
        OrderResource::store($order);
    }

    private function change(int $id, callable $change): void
    {
        $order = OrderResource::stored($id);
        $change($order);
        OrderResource::store($order);
    }

    private function paid(int $id): void
    {
        $this->change($id, static function (Order $order): void {
            $order->state = $order->status = Order::STATE_PROCESSING;
            $order->invoices[] = new Invoice($order->entityId);
        });
    }

    private function token(int $order): string
    {
        return PayToken::make($order, 'protect-code-of-' . $order, self::CRYPT_KEY);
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
    private function swap(int $order, string $asset, int $age = 120): string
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

    /**
     * Opens /openreceive/pay with these parameters: the page's HTML, or null
     * when the store answered with its 404.
     *
     * @param array<string, mixed> $params
     */
    private function open(array $params): ?string
    {
        $request = new class ($params) implements RequestInterface {
            /** @param array<string, mixed> $params */
            public function __construct(private readonly array $params)
            {
            }

            public function getParam(string $key, mixed $default = null): mixed
            {
                return $this->params[$key] ?? $default;
            }
        };
        $sessionConfig = new class () implements SessionConfig {
            public function getCookieDomain(): string
            {
                return 'shop.example';
            }

            public function getCookiePath(): string
            {
                return '/';
            }

            public function getCookieSecure(): bool
            {
                return true;
            }

            public function getCookieLifetime(): int
            {
                return 0;
            }
        };
        $formKey = new FormKey();
        $block = new PayBlock(new Context(), $formKey);
        $controller = new Index(
            $request,
            new PageFactory($block),
            new RedirectFactory(),
            new ForwardFactory(),
            $this->checkoutSession,
            $this->customerSession,
            $this->host,
            $this->runtime,
            $formKey,
            $this->formKeyCookie,
            new CookieMetadataFactory(),
            $sessionConfig,
        );
        $result = $controller->execute();
        if ($result instanceof Forward) {
            $this->assertSame('noroute', $result->action);
            return null;
        }
        $this->assertInstanceOf(Page::class, $result);
        $escaper = new Escaper();
        $secureRenderer = new SecureHtmlRenderer();
        ob_start();
        try {
            include dirname(__DIR__) . '/view/frontend/templates/pay.phtml';
        } finally {
            $html = (string) ob_get_clean();
        }
        return $html;
    }

    private function granted(int $order): bool
    {
        return Grants::allows($this->checkoutSession->getData(Grants::SESSION_KEY), $order);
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

    public function testAWaitingOrderWithNoAttemptOpensOnThePlainCheckout(): void
    {
        $this->order(7);
        $html = $this->open(['order' => '7', 'token' => $this->token(7)]);

        $this->assertSame([['reference' => '7', 'prefix' => '/openreceive', 'resumable' => 'true']], self::checkouts((string) $html));
        $this->assertTrue($this->granted(7));
    }

    public function testAWaitingOrderOpensOnTheAttemptTheCustomerLeft(): void
    {
        $this->order(7);
        $invoice = $this->lightning(7, 'the live invoice');
        $html = (string) $this->open(['order' => '7', 'token' => $this->token(7)]);
        $this->assertSame(
            [['reference' => '7', 'prefix' => '/openreceive', 'resume-payment-hash' => $invoice, 'resume-payment-rail' => 'lightning', 'resumable' => 'true']],
            self::checkouts($html),
        );

        $this->order(8);
        $swap = $this->swap(8, 'USDT_TRON');
        $html = (string) $this->open(['order' => '8', 'token' => $this->token(8)]);
        $this->assertSame(
            [['reference' => '8', 'prefix' => '/openreceive', 'resume-payment-hash' => $swap, 'resume-payment-rail' => 'swap', 'resumable' => 'true']],
            self::checkouts($html),
            'the newest attempt is the swap: the checkout resumes it, and no second element shows it',
        );
    }

    public function testAnEarlierSwapOfAWaitingOrderGetsItsRefundScreenAboveTheCheckout(): void
    {
        $this->order(7);
        $swap = $this->swap(7, 'USDT_TRON', age: 300);
        $invoice = $this->lightning(7, 'the invoice the customer switched to');
        $html = (string) $this->open(['order' => '7', 'token' => $this->token(7)]);

        $this->assertSame([
            ['refund-only' => '', 'reference' => '7', 'prefix' => '/openreceive', 'resume-payment-hash' => $swap],
            ['reference' => '7', 'prefix' => '/openreceive', 'resume-payment-hash' => $invoice, 'resume-payment-rail' => 'lightning', 'resumable' => 'true'],
        ], self::checkouts($html));
        $this->assertSame(1, substr_count($html, 'name="csrf-token"'));
        $this->assertSame(1, substr_count($html, 'openreceive-checkout.js'));
    }

    public function testAPaidOrderWhoseEarlierSwapMayOweARefundShowsThatRefundScreen(): void
    {
        $this->order(7);
        $swap = $this->swap(7, 'USDT_TRON', age: 300);
        $invoice = $this->lightning(7, 'the invoice that was paid');
        $this->repository->markPaidOnce($invoice, time(), null, static function (): void {
        });
        $this->paid(7);
        $html = (string) $this->open(['order' => '7', 'token' => $this->token(7)]);

        $this->assertSame([['refund-only' => '', 'reference' => '7', 'prefix' => '/openreceive', 'resume-payment-hash' => $swap]], self::checkouts($html));
        $this->assertStringContainsString('<meta name="csrf-token" content="' . FormKey::KEY . '">', $html);
        $this->assertStringContainsString('openreceive-checkout.css', $html);
        $this->assertStringContainsString('openreceive-checkout.js', $html);
        $this->assertStringNotContainsString('js/pay.js', $html, 'nothing on this page waits for a payment');
        $this->assertStringContainsString('Payment received for order #000000007', $html);
        $this->assertTrue($this->granted(7), 'the refund screen asks the checkout\'s routes');
        $this->assertSame(FormKey::KEY, $this->formKeyCookie->value);
    }

    public function testACanceledOrderWithAnEarlierSwapShowsItsRefundScreenToItsSignedInCustomer(): void
    {
        $this->order(7, customer: 21);
        $swap = $this->swap(7, 'USDT_TRON');
        $this->change(7, static function (Order $order): void {
            $order->state = $order->status = Order::STATE_CANCELED;
        });
        $this->customerSession->customerId = 21;
        $html = (string) $this->open(['order' => '7']);

        $this->assertSame([['refund-only' => '', 'reference' => '7', 'prefix' => '/openreceive', 'resume-payment-hash' => $swap]], self::checkouts($html));
        $this->assertStringContainsString('Order #000000007 is no longer waiting for a payment.', $html);
        $this->assertTrue($this->granted(7));
    }

    public function testAClosedOrderWithNoSwapToRefundGetsNoElementNoGrantAndNoCheckoutFiles(): void
    {
        // Paid over Lightning, never a swap.
        $this->order(7);
        $invoice = $this->lightning(7, 'paid');
        $this->repository->markPaidOnce($invoice, time(), null, static function (): void {
        });
        $this->paid(7);
        // Paid by its swap: a settled swap owes nothing.
        $this->order(8);
        $swap = $this->swap(8, 'USDT_TRON');
        $this->repository->markPaidOnce($swap, time(), null, static function (): void {
        });
        $this->paid(8);
        // Canceled, its swap long past the window a refund screen is offered in.
        $this->order(9);
        $this->swap(9, 'USDT_TRON', age: 40 * 86_400);
        $this->change(9, static function (Order $order): void {
            $order->state = $order->status = Order::STATE_CANCELED;
        });

        foreach ([7 => 'Payment received for order #000000007', 8 => 'Payment received for order #000000008', 9 => 'Order #000000009 is no longer waiting'] as $order => $says) {
            $html = (string) $this->open(['order' => (string) $order, 'token' => $this->token($order)]);
            $this->assertStringContainsString($says, $html);
            $this->assertStringNotContainsString('<openreceive-checkout', $html, "order {$order}");
            $this->assertStringNotContainsString('csrf-token', $html, "order {$order}");
            $this->assertStringNotContainsString('openreceive-checkout.', $html, "order {$order}");
            $this->assertFalse($this->granted($order), "order {$order}");
        }
        $this->assertNull($this->formKeyCookie->value);
    }

    public function testAVisitorWithoutTheOrdersLinkOrLoginGetsTheStores404AndNoGrant(): void
    {
        $this->order(7, customer: 21);
        $this->swap(7, 'USDT_TRON');
        $this->order(8);
        $this->change(7, static function (Order $order): void {
            $order->state = $order->status = Order::STATE_CANCELED;
        });

        $this->assertNull($this->open(['order' => '7']), 'a bare order id');
        $this->assertNull($this->open(['order' => '7', 'token' => str_repeat('0', 64)]), 'a made-up token');
        $this->assertNull($this->open(['order' => '7', 'token' => $this->token(8)]), 'another order\'s token');
        $this->customerSession->customerId = 22;
        $this->assertNull($this->open(['order' => '7']), 'another customer, signed in');
        $this->assertFalse($this->granted(7));
    }

    public function testAttemptsThatCannotBeReadLeaveAClosedOrdersPageBare(): void
    {
        $this->order(7);
        $this->swap(7, 'USDT_TRON');
        $this->paid(7);
        $this->runtime->tablesMissing = true;
        $html = (string) $this->open(['order' => '7', 'token' => $this->token(7)]);

        $this->assertStringNotContainsString('<openreceive-checkout', $html);
        $this->assertFalse($this->granted(7));
    }
}
