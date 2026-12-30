<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Block;

use Magento\Framework\Data\Form\FormKey;
use Magento\Framework\View\Element\Template;
use Magento\Framework\View\Element\Template\Context;
use Magento\Sales\Model\Order;
use OpenReceive\Payment\Model\Runtime;

/**
 * The pay page: the checkout for an order waiting for its payment, or what became of the order.
 */
class Pay extends Template
{
    /** @var Order|null */
    private ?Order $order = null;

    /** @var FormKey */
    private FormKey $formKey;

    /** @var array{payment_hash: string, rail: string}|null */
    private ?array $resume = null;

    /** @var list<string> */
    private array $refundHashes = [];

    /**
     * @param Context $context
     * @param FormKey $formKey
     * @param array<string, mixed> $data
     */
    public function __construct(Context $context, FormKey $formKey, array $data = [])
    {
        parent::__construct($context, $data);
        $this->formKey = $formKey;
    }

    /**
     * The session's form key: the checkout sends it back with every write (Endpoint checks it).
     *
     * @return string
     */
    public function getFormKey(): string
    {
        return (string) $this->formKey->getFormKey();
    }

    /**
     * The order this page is for; the controller sets it.
     *
     * @param Order $order
     * @return $this
     */
    public function setOrder(Order $order): self
    {
        $this->order = $order;
        return $this;
    }

    /**
     * The order this page is for.
     *
     * @return Order|null
     */
    public function getOrder(): ?Order
    {
        return $this->order;
    }

    /**
     * What the page brings back of the order's earlier attempts; the controller sets it (Runtime::returnAttempts).
     *
     * @param array{payment_hash: string, rail: string}|null $resume
     * @param list<string> $refundHashes
     * @return $this
     */
    public function setReturnAttempts(?array $resume, array $refundHashes): self
    {
        $this->resume = $resume;
        $this->refundHashes = $refundHashes;
        return $this;
    }

    /**
     * The attempt the checkout opens on again, for a customer who comes back to an order still waiting.
     *
     * @return array{payment_hash: string, rail: string}|null
     */
    public function getResume(): ?array
    {
        return $this->resume;
    }

    /**
     * The payment hashes of the order's earlier swaps that may still owe the customer a refund.
     *
     * @return list<string>
     */
    public function getRefundHashes(): array
    {
        return $this->refundHashes;
    }

    /**
     * Whether the order still waits for its payment.
     *
     * @return bool
     */
    public function isPending(): bool
    {
        return $this->order !== null && $this->order->getState() === Order::STATE_PENDING_PAYMENT;
    }

    /**
     * Whether the order has been paid in full.
     *
     * @return bool
     */
    public function isPaid(): bool
    {
        return $this->order !== null
            && in_array($this->order->getState(), [Order::STATE_PROCESSING, Order::STATE_COMPLETE], true)
            && $this->order->hasInvoices();
    }

    /**
     * The path the checkout's routes hang off, on this store's own address: '/openreceive', or '/default/openreceive' with store codes in URLs.
     *
     * @return string
     */
    public function getEnginePrefix(): string
    {
        $url = $this->getUrl('', ['_direct' => ltrim(Runtime::ENGINE_PREFIX, '/'), '_nosid' => true]);
        $path = parse_url($url, PHP_URL_PATH);
        return rtrim(is_string($path) && $path !== '' ? $path : Runtime::ENGINE_PREFIX, '/');
    }

    /**
     * A checkout file's URL in the theme's static files.
     *
     * @param string $file
     * @return string
     */
    public function getCheckoutFileUrl(string $file): string
    {
        return $this->getViewFileUrl('OpenReceive_Payment::checkout/' . $file);
    }

    /**
     * The customer's account page for a signed-in customer's order; the store's home page otherwise.
     *
     * @return string
     */
    public function getContinueUrl(): string
    {
        if ($this->order !== null && (int) $this->order->getCustomerId() > 0) {
            return $this->getUrl('sales/order/view', ['order_id' => (int) $this->order->getEntityId()]);
        }
        return $this->getUrl('');
    }
}
