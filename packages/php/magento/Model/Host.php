<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model;

use Magento\Checkout\Model\Session as CheckoutSession;
use Magento\Customer\Model\Session as CustomerSession;
use Magento\Framework\App\ResourceConnection;
use Magento\Framework\DB\TransactionFactory;
use Magento\Sales\Model\Order;
use Magento\Sales\Model\Order\Email\Sender\InvoiceSender;
use Magento\Sales\Model\Order\Email\Sender\OrderSender;
use Magento\Sales\Model\Order\Invoice;
use Magento\Sales\Model\OrderFactory;
use Magento\Sales\Model\ResourceModel\Order as OrderResource;
use Magento\Sales\Model\Service\InvoiceService;
use OpenReceive\Magento\Vendor\OpenReceive\Host as OpenReceiveHost;
use OpenReceive\Magento\Vendor\OpenReceive\Hosts\AfterPaid;
use OpenReceive\Magento\Vendor\OpenReceive\PaymentSettlement;
use OpenReceive\Magento\Vendor\OpenReceive\Server\AuthorizeContext;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\PaymentsSchema;

/**
 * The bridge between the engine and Magento's orders. The reference is the
 * order's entity id; Magento owns the order, its customer and its total.
 *
 * A settled payment invoices the order inside the settlement transaction,
 * the way Magento records an offline capture: an invoice whose transaction
 * id is the payment hash, paid, and the order in Processing. Both commit
 * with the payment row or roll back with it. The order and invoice emails,
 * held back while the order waited for its payment, go out after the
 * commit (afterPaid), and the cron job sends any that did not (Completion).
 *
 * An invoice stays payable in the wallet whatever happens to its order. So
 * in that same transaction, what the paid Lightning invoice was made for is
 * compared, amount and currency, with what the order comes to then. When
 * they differ the order is not invoiced: it is put on hold with a comment
 * that says both amounts, for the merchant to settle.
 */
class Host implements OpenReceiveHost, AfterPaid
{
    /** The payment's additional information key holding the payment hash. */
    public const PAYMENT_HASH_KEY = 'openreceive_payment_hash';

    /** @var ResourceConnection */
    private ResourceConnection $resource;

    /** @var OrderFactory */
    private OrderFactory $orderFactory;

    /** @var OrderResource */
    private OrderResource $orderResource;

    /** @var CustomerSession */
    private CustomerSession $customerSession;

    /** @var CheckoutSession */
    private CheckoutSession $checkoutSession;

    /** @var InvoiceService */
    private InvoiceService $invoiceService;

    /** @var TransactionFactory */
    private TransactionFactory $transactionFactory;

    /** @var OrderSender */
    private OrderSender $orderSender;

    /** @var InvoiceSender */
    private InvoiceSender $invoiceSender;

    /** @var Logger */
    private Logger $logger;

    /**
     * @param ResourceConnection $resource
     * @param OrderFactory $orderFactory
     * @param OrderResource $orderResource
     * @param CustomerSession $customerSession
     * @param CheckoutSession $checkoutSession
     * @param InvoiceService $invoiceService
     * @param TransactionFactory $transactionFactory
     * @param OrderSender $orderSender
     * @param InvoiceSender $invoiceSender
     * @param Logger $logger
     */
    public function __construct(
        ResourceConnection $resource,
        OrderFactory $orderFactory,
        OrderResource $orderResource,
        CustomerSession $customerSession,
        CheckoutSession $checkoutSession,
        InvoiceService $invoiceService,
        TransactionFactory $transactionFactory,
        OrderSender $orderSender,
        InvoiceSender $invoiceSender,
        Logger $logger
    ) {
        $this->resource = $resource;
        $this->orderFactory = $orderFactory;
        $this->orderResource = $orderResource;
        $this->customerSession = $customerSession;
        $this->checkoutSession = $checkoutSession;
        $this->invoiceService = $invoiceService;
        $this->transactionFactory = $transactionFactory;
        $this->orderSender = $orderSender;
        $this->invoiceSender = $invoiceSender;
        $this->logger = $logger;
    }

    /**
     * An order paid with this method, by its entity id, freshly loaded.
     *
     * @param string $reference
     * @return Order|null
     */
    public function order(string $reference): ?Order
    {
        if (!preg_match('/\A[1-9][0-9]{0,9}\z/', $reference)) {
            return null;
        }
        $order = $this->orderFactory->create();
        $this->orderResource->load($order, (int) $reference);
        if (!$order->getEntityId() || $order->getPayment() === null) {
            return null;
        }
        return $order->getPayment()->getMethod() === Runtime::METHOD ? $order : null;
    }

    /**
     * Lets this browser pay the order: its pay page or the order's own page showed it to them.
     *
     * @param Order $order
     * @return void
     */
    public function grant(Order $order): void
    {
        $this->checkoutSession->setData(
            Grants::SESSION_KEY,
            Grants::add($this->checkoutSession->getData(Grants::SESSION_KEY), (int) $order->getEntityId())
        );
    }

    /**
     * The customer the order belongs to, signed in, or a browser the pay page was opened in. The console is the merchant.
     *
     * @param AuthorizeContext $context
     * @return bool
     */
    public function authorize(AuthorizeContext $context): bool
    {
        $order = $this->order($context->reference());
        if ($order === null) {
            return false;
        }
        if (PHP_SAPI === 'cli') {
            return true;
        }
        $customerId = (int) $order->getCustomerId();
        if ($customerId > 0 && $this->customerSession->isLoggedIn() && (int) $this->customerSession->getCustomerId() === $customerId) {
            return true;
        }
        return Grants::allows($this->checkoutSession->getData(Grants::SESSION_KEY), (int) $order->getEntityId());
    }

    /**
     * What an order still waiting for its payment comes to, with tax and shipping, in the currency the customer saw.
     *
     * @param string $reference
     * @return array<string, string>|null
     */
    public function amountFor(string $reference): ?array
    {
        $order = $this->order($reference);
        if ($order === null || $order->getState() !== Order::STATE_PENDING_PAYMENT) {
            return null;
        }
        $price = self::priceOf($order);
        if ($price === null) {
            return null;
        }
        return $price + ['description' => 'Order #' . $order->getIncrementId()];
    }

    /**
     * What an order comes to now, and in which currency (see price()).
     *
     * @param Order $order
     * @return array{currency: string, value: string}|null
     */
    private static function priceOf(Order $order): ?array
    {
        return self::price(
            (string) $order->getOrderCurrencyCode(),
            self::decimal($order->getGrandTotal()),
            (string) $order->getBaseCurrencyCode(),
            self::decimal($order->getBaseGrandTotal())
        );
    }

    /**
     * The total in the currency the customer saw, or in the store's base
     * currency when the price feeds do not quote that one. Magento offers
     * the method by the base currency, so a display currency the feeds never
     * quote is charged as the base total the store books.
     *
     * @param string $orderCurrency
     * @param string $grandTotal
     * @param string $baseCurrency
     * @param string $baseGrandTotal
     * @return array{currency: string, value: string}|null
     */
    public static function price(string $orderCurrency, string $grandTotal, string $baseCurrency, string $baseGrandTotal): ?array
    {
        [$currency, $total] = Runtime::quoted($orderCurrency) || !Runtime::quoted($baseCurrency)
            ? [$orderCurrency, $grandTotal]
            : [$baseCurrency, $baseGrandTotal];
        $total = Amounts::total($total);
        if (!Amounts::isPositive($total)) {
            return null;
        }
        return ['currency' => strtoupper($currency), 'value' => $total];
    }

    /**
     * Invoices the order inside the settlement transaction, so the two commit together.
     *
     * An order that is no longer waiting for its payment (canceled, put on
     * hold, or invoiced by hand) is the merchant's decision: it is never
     * moved. The payment is recorded on it as a comment, and the settled
     * payment row is the record that the money is in the wallet.
     *
     * An order whose Lightning invoice was made for another amount or
     * currency than the order comes to now is not invoiced: it is put on
     * hold, with the payment and both amounts in a comment.
     *
     * @param PaymentSettlement $settlement
     * @return void
     */
    public function onPaid(PaymentSettlement $settlement): void
    {
        $order = $this->order($settlement->reference);
        if ($order === null) {
            throw new \RuntimeException(
                "Order {$settlement->reference} is missing; its payment {$settlement->paymentHash} is settled in the wallet."
            );
        }
        $sats = $this->sats($settlement);
        $payment = $order->getPayment();
        $payment->setAdditionalInformation(self::PAYMENT_HASH_KEY, $settlement->paymentHash);
        if ($order->getState() !== Order::STATE_PENDING_PAYMENT || !$order->canInvoice()) {
            $order->addCommentToStatusHistory(sprintf(
                'OpenReceive: a payment of %s sats settled in your wallet while the order was %s, payment hash %s.'
                . ' The order was left as it is: refund the customer, or fulfil the order another way.',
                $sats,
                (string) $order->getState(),
                $settlement->paymentHash
            ));
            $this->orderResource->save($order);
            $this->logger->warning(
                "Order {$order->getIncrementId()} was paid (payment {$settlement->paymentHash}) while it was {$order->getState()}; it was left as it is."
            );
            return;
        }

        $paid = $this->paidPrice($settlement);
        $price = self::priceOf($order);
        if (!PaidPrice::is($paid, $price)) {
            $now = $price === null ? 'an unknown amount' : $price['value'] . ' ' . $price['currency'];
            $order->addCommentToStatusHistory(sprintf(
                'OpenReceive: a payment of %s sats settled in your wallet, payment hash %s, but its Lightning invoice was made for %s'
                . ' and the order now comes to %s. The order was put on hold, not invoiced: settle the difference with the customer'
                . ' and invoice the order, or refund the payment.',
                $sats,
                $settlement->paymentHash,
                PaidPrice::label($paid),
                $now
            ));
            if ($order->canHold()) {
                $order->hold();
            }
            $this->orderResource->save($order);
            $this->logger->warning(
                "Order {$order->getIncrementId()} was paid (payment {$settlement->paymentHash}), but its invoice was made for "
                . PaidPrice::label($paid) . " and the order now comes to {$now}; it was put on hold, not invoiced."
            );
            return;
        }

        $invoice = $this->invoiceService->prepareInvoice($order);
        $invoice->setRequestedCaptureCase(Invoice::CAPTURE_OFFLINE);
        $invoice->setTransactionId($settlement->paymentHash);
        $invoice->register();
        $payment->setTransactionId($settlement->paymentHash);
        $payment->setLastTransId($settlement->paymentHash);
        $order->setState(Order::STATE_PROCESSING);
        $order->setStatus($order->getConfig()->getStateDefaultStatus(Order::STATE_PROCESSING));
        $order->addCommentToStatusHistory(sprintf(
            'OpenReceive: paid over Lightning, %s sats, payment hash %s.',
            $sats,
            $settlement->paymentHash
        ));
        $this->transactionFactory->create()->addObject($invoice)->addObject($order)->save();
    }

    /**
     * Sends the order and invoice emails held back while the order waited, once the payment has committed.
     *
     * @param PaymentSettlement $settlement
     * @return void
     */
    public function afterPaid(PaymentSettlement $settlement): void
    {
        $order = $this->order($settlement->reference);
        if ($order !== null) {
            $this->sendEmails($order);
        }
    }

    /**
     * The order email, then the invoice email, for a paid order that has not had them.
     *
     * @param Order $order
     * @return void
     */
    public function sendEmails(Order $order): void
    {
        $hash = (string) $order->getPayment()->getLastTransId();
        $ours = [];
        foreach ($order->getInvoiceCollection() as $invoice) {
            if ($invoice instanceof Invoice && $hash !== '' && $invoice->getTransactionId() === $hash) {
                $ours[] = $invoice;
            }
        }
        if (!self::emailsDue((string) $order->getState(), $ours !== [])) {
            return;
        }
        if (!$order->getEmailSent()) {
            $this->orderSender->send($order);
        }
        foreach ($ours as $invoice) {
            if (!$invoice->getEmailSent()) {
                $this->invoiceSender->send($invoice);
            }
        }
    }

    /**
     * Whether an order in this state is paid, so its held-back emails go out.
     *
     * Processing is where a settled payment puts an order. An order with
     * nothing to ship (virtual or downloadable products only) is moved on to
     * Complete by Magento in the same save, so Complete counts too, but only
     * when this module's invoice is on the order: a Complete order has
     * otherwise been through the merchant's hands.
     *
     * @param string $state
     * @param bool $hasOurInvoice an invoice whose transaction id is the payment hash
     * @return bool
     */
    public static function emailsDue(string $state, bool $hasOurInvoice): bool
    {
        // Order::STATE_PROCESSING and Order::STATE_COMPLETE, as plain strings: this is tested without Magento.
        return $state === 'processing' || ($state === 'complete' && $hasOurInvoice);
    }

    /**
     * What the payment's Lightning invoice was made for (PaidPrice), from its attempt row.
     *
     * @param PaymentSettlement $settlement
     * @return string
     */
    private function paidPrice(PaymentSettlement $settlement): string
    {
        $table = $this->resource->getTableName(PaymentsSchema::DEFAULT_TABLE);
        $rows = $settlement->connection?->query('SELECT checkout_data FROM ' . $table . ' WHERE payment_hash = ?', [$settlement->paymentHash]) ?? [];
        return PaidPrice::ofCheckout((string) ($rows[0]['checkout_data'] ?? ''));
    }

    /**
     * The payment's amount in sats, from its attempt row.
     *
     * @param PaymentSettlement $settlement
     * @return string
     */
    private function sats(PaymentSettlement $settlement): string
    {
        $table = $this->resource->getTableName(PaymentsSchema::DEFAULT_TABLE);
        $rows = $settlement->connection?->query('SELECT checkout_data FROM ' . $table . ' WHERE payment_hash = ?', [$settlement->paymentHash]) ?? [];
        $checkout = json_decode((string) ($rows[0]['checkout_data'] ?? ''), true);
        $msats = is_array($checkout) ? ($checkout['amount_msats'] ?? null) : null;
        return is_int($msats) || (is_string($msats) && ctype_digit($msats)) ? number_format(intdiv((int) $msats, 1000)) : 'an unknown number of';
    }

    /**
     * A Magento money value as a decimal string: the database hands over strings; a value set in this request may be a float.
     *
     * @param mixed $value
     * @return string
     */
    private static function decimal(mixed $value): string
    {
        if (is_string($value)) {
            return trim($value);
        }
        return number_format((float) $value, 4, '.', '');
    }
}
