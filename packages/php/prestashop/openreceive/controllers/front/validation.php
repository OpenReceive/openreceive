<?php

declare(strict_types=1);

use PrestaShop\Module\OpenReceive\Runtime;

if (!defined('_PS_VERSION_')) {
    exit;
}

/**
 * Checkout's "Place order" with OpenReceive picked: PrestaShop creates the
 * order, unpaid, in the module's "Awaiting Bitcoin payment" state, and the
 * customer lands on its order confirmation page, where the checkout is.
 */
class OpenReceiveValidationModuleFrontController extends ModuleFrontController
{
    /** @var OpenReceive */
    public $module;

    public function postProcess(): void
    {
        $cart = $this->context->cart;
        // Only checkout's own POST places an order: a link can be opened by a prefetching browser, or twice.
        if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST' || !Validate::isLoadedObject($cart)) {
            $this->backToCheckout();
        }
        $customer = new Customer((int) $cart->id_customer);
        if (!Validate::isLoadedObject($customer) || (int) $customer->id !== (int) $this->context->customer->id) {
            $this->backToCheckout();
        }

        // A second click waits here for the first one's order, then finds it.
        $db = Db::getInstance();
        $lock = "'" . pSQL(substr('or-ps-cart-' . hash('sha256', _DB_NAME_ . ':' . _DB_PREFIX_ . ':' . (int) $cart->id), 0, 64)) . "'";
        if ((int) $db->getValue('SELECT GET_LOCK(' . $lock . ', 30)', false) !== 1) {
            $this->backToCheckout();
        }
        try {
            $placed = (int) Order::getIdByCartId((int) $cart->id);
            if ($placed === 0 && !$this->mayPlace($cart)) {
                $this->backToCheckout();
            }
            if ($placed === 0) {
                $this->module->validateOrder(
                    (int) $cart->id,
                    Runtime::awaitingState(),
                    (float) $cart->getOrderTotal(true, Cart::BOTH),
                    Runtime::paymentName(),
                    null,
                    [],
                    (int) $cart->id_currency,
                    false,
                    $customer->secure_key,
                );
                $placed = (int) $this->module->currentOrder;
            }
        } finally {
            $db->getValue('SELECT RELEASE_LOCK(' . $lock . ')', false);
        }
        $order = new Order($placed);
        if ($order->module !== $this->module->name) {
            Tools::redirect('index.php?controller=history');
        }
        Tools::redirect('index.php?controller=order-confirmation&id_cart=' . (int) $cart->id . '&id_module=' . (int) $this->module->id . '&id_order=' . (int) $order->id . '&key=' . $order->secure_key);
    }

    /** The cart is complete, and PrestaShop still offers this module for its country, carrier, group and currency. */
    private function mayPlace(Cart $cart): bool
    {
        if (!$cart->id_address_delivery || !$cart->id_address_invoice || !$cart->nbProducts() || !$this->module->offeredFor($cart) || $cart->getOrderTotal(true, Cart::BOTH) <= 0) {
            return false;
        }
        return in_array($this->module->name, array_column(Module::getPaymentModules(), 'name'), true);
    }

    private function backToCheckout(): never
    {
        Tools::redirect('index.php?controller=order&step=1');
        exit;
    }
}
