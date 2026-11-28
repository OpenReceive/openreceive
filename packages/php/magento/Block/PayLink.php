<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Block;

use Magento\Checkout\Model\Session as CheckoutSession;
use Magento\Framework\Registry;
use Magento\Framework\View\Element\Template;
use Magento\Framework\View\Element\Template\Context;
use Magento\Sales\Model\Order;
use OpenReceive\Payment\Model\Runtime;

/**
 * A "Pay now" link to the pay page, for an order of this method still
 * waiting for its payment: on the checkout success page (the order just
 * placed) and on the order's page in the customer's account or guest order
 * lookup, where Magento already checked who may see it.
 */
class PayLink extends Template
{
    /** @var Registry */
    private Registry $registry;

    /** @var CheckoutSession */
    private CheckoutSession $checkoutSession;

    /** @var Runtime */
    private Runtime $runtime;

    /**
     * @param Context $context
     * @param Registry $registry
     * @param CheckoutSession $checkoutSession
     * @param Runtime $runtime
     * @param array<string, mixed> $data
     */
    public function __construct(
        Context $context,
        Registry $registry,
        CheckoutSession $checkoutSession,
        Runtime $runtime,
        array $data = []
    ) {
        parent::__construct($context, $data);
        $this->registry = $registry;
        $this->checkoutSession = $checkoutSession;
        $this->runtime = $runtime;
    }

    /**
     * The order on this page, when it is this method's and still waits for its payment.
     *
     * @return Order|null
     */
    public function getPendingOrder(): ?Order
    {
        $order = $this->registry->registry('current_order');
        if (!$order instanceof Order && $this->getData('source') === 'checkout') {
            $order = $this->checkoutSession->getLastRealOrder();
        }
        if (!$order instanceof Order || !$order->getEntityId() || $order->getPayment() === null) {
            return null;
        }
        if ($order->getPayment()->getMethod() !== Runtime::METHOD || $order->getState() !== Order::STATE_PENDING_PAYMENT) {
            return null;
        }
        return $order;
    }

    /**
     * The order's pay page.
     *
     * @param Order $order
     * @return string
     */
    public function getPayUrl(Order $order): string
    {
        return $this->runtime->payUrl($order);
    }
}
