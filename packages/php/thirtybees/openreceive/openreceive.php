<?php

// No `declare`, no `use` and no namespace in this file: thirty bees reads a
// module's main file through eval() to look for parse errors.

if (!defined('_PS_VERSION_')) {
    exit;
}

require_once __DIR__ . '/autoload.php';

/**
 * OpenReceive's payment module. The customer picks it at checkout; thirty
 * bees creates the order in the module's "Awaiting Bitcoin payment" state and
 * shows the checkout on its order confirmation page, and on the order's page
 * in the customer's account or in guest tracking. A settled payment is
 * recorded on the order and moves it to "Payment accepted". The order
 * confirmation and the account's order page also bring back the attempt the
 * customer left, and the refund screen of an earlier swap.
 */
class OpenReceive extends PaymentModule
{
    /**
     * actionRegisterAutoloader makes thirty bees load this file on every
     * page, which is how its scheduler finds the module's reconcile task.
     */
    const HOOKS = ['displayPayment', 'displayPaymentEU', 'displayPaymentReturn', 'displayOrderDetail', 'actionRegisterAutoloader'];

    public function __construct()
    {
        $this->name = 'openreceive';
        $this->tab = 'payments_gateways';
        $this->version = '0.6.19';
        $this->author = 'OpenReceive';
        $this->author_uri = 'https://openreceive.org/integrations/thirtybees';
        $this->need_instance = 0;
        $this->tb_min_version = '1.7.0';
        $this->tb_versions_compliancy = '>= 1.7.0';
        // thirty bees answers as PrestaShop 1.6; a PrestaShop store refuses this module.
        $this->ps_versions_compliancy = ['min' => '1.6', 'max' => '1.6.99.99'];
        $this->controllers = ['validation', 'api'];
        $this->currencies = true;
        $this->currencies_mode = 'checkbox';
        $this->is_eu_compatible = 1;
        $this->bootstrap = true;

        parent::__construct();

        $this->displayName = 'OpenReceive';
        $this->description = $this->l('Accept Bitcoin over Lightning straight into your own wallet. Optional USDT, USDC, SOL and ETH swaps settle as BTC over Lightning.');
        $this->confirmUninstall = $this->l('Uninstalling removes the saved wallet and swap codes. Payment records stay in the database. Keep the module installed while a swap payment may still need a refund.');
    }

    /**
     * Creates the engine's two tables in thirty bees' database, the order
     * state an unpaid order waits in, and the scheduled reconcile pass. The
     * payment option stays hidden until a wallet code is saved.
     */
    public function install()
    {
        $missing = \OpenReceiveThirtyBees\Requirements::missing();
        if ($missing !== []) {
            $this->_errors[] = 'OpenReceive needs ' . implode(', ', $missing) . '. The web server\'s PHP and the command-line PHP both need them.';
            return false;
        }
        return parent::install() && $this->setUp();
    }

    /**
     * What an installed module needs, made where it is missing. Safe to
     * repeat: installing runs it, and so does `cli.php install` after the
     * files were replaced with a newer release.
     */
    public function setUp()
    {
        try {
            foreach (self::HOOKS as $hook) {
                if (!$this->isRegisteredInHook($hook) && !$this->registerHook($hook)) {
                    throw new \RuntimeException('thirty bees did not hook OpenReceive to ' . $hook . '.');
                }
            }
            \OpenReceiveThirtyBees\Runtime::migrate();
            \OpenReceiveThirtyBees\Runtime::ensureAwaitingState();
            \OpenReceiveThirtyBees\Runtime::scheduleReconcile(true);
        } catch (\Throwable $error) {
            $this->_errors[] = \OpenReceiveThirtyBees\Runtime::errorMessage($error);
            return false;
        }
        return true;
    }

    /**
     * Forgets the codes and the scheduled pass. The payment tables stay, a
     * record of payments received, and so does the order state, which orders
     * refer to.
     */
    public function uninstall()
    {
        \OpenReceiveThirtyBees\Runtime::unscheduleReconcile();
        \OpenReceiveThirtyBees\Runtime::forgetCodes();
        \Configuration::deleteByName(\OpenReceiveThirtyBees\Runtime::NAME_SETTING);
        \Configuration::deleteByName(\OpenReceiveThirtyBees\PassStatus::SETTING);
        return parent::uninstall();
    }

    public function enable($forceAll = false)
    {
        $enabled = parent::enable($forceAll);
        if ($enabled && \OpenReceiveThirtyBees\Runtime::reconcileTaskExists()) {
            \OpenReceiveThirtyBees\Runtime::scheduleReconcile(true);
        }
        return $enabled;
    }

    /** The scheduler cannot load the class of a module no shop has enabled, so its task rests too. */
    public function disable($forceAll = false)
    {
        parent::disable($forceAll);
        $enabled = \Db::getInstance()->getValue('SELECT COUNT(*) FROM `' . _DB_PREFIX_ . 'module_shop` WHERE `id_module` = ' . (int) $this->id, false);
        if (!(int) $enabled && \OpenReceiveThirtyBees\Runtime::reconcileTaskExists()) {
            \OpenReceiveThirtyBees\Runtime::scheduleReconcile(false);
        }
    }

    /** Loading this file registered the module's classes; there is nothing left to do. */
    public function hookActionRegisterAutoloader()
    {
    }

    /** The payment step, or the payment block of one-page checkout. */
    public function hookDisplayPayment($params)
    {
        if (!$this->offeredFor($params['cart'] ?? $this->context->cart)) {
            return '';
        }
        $this->context->smarty->assign([
            'openreceive_action' => $this->context->link->getModuleLink($this->name, 'validation', [], true),
            'openreceive_logo' => $this->_path . 'logo.png',
            'openreceive_name' => \OpenReceiveThirtyBees\Runtime::paymentName(),
        ]);
        return $this->display(__FILE__, 'payment.tpl');
    }

    /** The payment step of the Advanced EU Compliance module, which posts to `action`. */
    public function hookDisplayPaymentEU($params)
    {
        if (!$this->offeredFor($params['cart'] ?? $this->context->cart)) {
            return [];
        }
        return [
            'cta_text' => sprintf($this->l('Pay with %s'), \OpenReceiveThirtyBees\Runtime::paymentName()),
            'logo' => $this->_path . 'logo.png',
            'action' => $this->context->link->getModuleLink($this->name, 'validation', [], true),
        ];
    }

    /**
     * The order confirmation page: the checkout, for an order this module
     * made. thirty bees shows it to the customer who placed the order, with
     * its secure key, so a customer who comes back gets their earlier
     * attempts too.
     */
    public function hookDisplayPaymentReturn($params)
    {
        return $this->checkoutFor($params['objOrder'] ?? null, '', true);
    }

    /**
     * The order's page in the customer's account, and guest tracking. Order
     * history loads the former into itself, so once paid the browser opens
     * the order's own page. Only the former brings earlier attempts back: an
     * order reference and an email open guest tracking, and a swap's refund
     * goes to an address the visitor types.
     */
    public function hookDisplayOrderDetail($params)
    {
        $order = $params['order'] ?? null;
        if (!$order instanceof Order) {
            return '';
        }
        return $this->checkoutFor($order, $this->context->link->getPageLink('order-detail', true, null, ['id_order' => (int) $order->id]), $this->signedInOwner($order));
    }

    /** Whether the order's customer is signed in with their account; a guest's session is not that. */
    private function signedInOwner($order)
    {
        $customer = $this->context->customer;
        return $customer instanceof Customer && $customer->isLogged() && (int) $customer->id === (int) $order->id_customer;
    }

    /**
     * Whether this module takes the payment for a cart: a wallet code is
     * saved, and the cart's currency is ticked for the module and quoted by
     * the price feeds. No network call.
     */
    public function offeredFor($cart)
    {
        return $this->active
            && $cart instanceof Cart
            && \OpenReceiveThirtyBees\Runtime::ready()
            && \OpenReceiveThirtyBees\Runtime::awaitingState() > 0
            && $this->offersCurrency((int) $cart->id_currency);
    }

    public function getContent()
    {
        $html = '';
        if (Tools::isSubmit('submitOpenreceive')) {
            // The name field comes back filled in; only a changed name is the merchant's own.
            $name = trim((string) Tools::getValue('OPENRECEIVE_NAME'));
            try {
                \OpenReceiveThirtyBees\Runtime::saveCodes([
                    'nwc_uri' => (string) Tools::getValue('OPENRECEIVE_NWC_URI'),
                    'lsc_uri_primary' => (string) Tools::getValue('OPENRECEIVE_LSC_URI_PRIMARY'),
                ], $name === \OpenReceiveThirtyBees\Runtime::paymentName() ? null : $name);
                $html .= $this->displayConfirmation($this->l('Saved. A wallet code is saved only after the wallet answered as receive-only.'));
            } catch (\Throwable $error) {
                $html .= $this->displayError($this->l('Nothing was saved:') . ' ' . self::escape(\OpenReceiveThirtyBees\Runtime::errorMessage($error)));
            }
        }
        try {
            $codes = \OpenReceiveThirtyBees\Runtime::codes();
        } catch (\Throwable $error) {
            $codes = ['nwc_uri' => '', 'lsc_uri_primary' => ''];
            $html .= $this->displayError(self::escape(\OpenReceiveThirtyBees\Runtime::errorMessage($error)));
        }
        // Only once checkout offers the option: before that there is nothing to settle.
        $warning = $codes['nwc_uri'] === ''
            ? null
            : \OpenReceiveThirtyBees\PassStatus::warning(\OpenReceiveThirtyBees\Runtime::lastPass(), time(), \OpenReceiveThirtyBees\Runtime::cliPath());
        if ($warning !== null) {
            $html .= $this->displayWarning(self::escape($warning));
        }
        return $html . $this->settingsForm($codes);
    }

    private function settingsForm($codes)
    {
        $saved = fn ($code) => $code === '' ? $this->l('Not set.') : $this->l('Set. It is stored encrypted and never shown again; paste a new one to replace it.');
        $form = [
            'form' => [
                'legend' => ['title' => 'OpenReceive', 'icon' => 'icon-cogs'],
                'input' => [
                    [
                        'type' => 'password',
                        'label' => $this->l('Receive-only NWC code'),
                        'name' => 'OPENRECEIVE_NWC_URI',
                        'desc' => [
                            $saved($codes['nwc_uri']),
                            $this->l('nostr+walletconnect://… from your wallet, receive-only.'),
                        ],
                    ],
                    [
                        'type' => 'password',
                        'label' => $this->l('Swap provider code'),
                        'name' => 'OPENRECEIVE_LSC_URI_PRIMARY',
                        'desc' => [
                            $saved($codes['lsc_uri_primary']),
                            $this->l('Optional: lightning+swapconnect://… to also accept USDT, USDC, SOL and ETH.'),
                        ],
                    ],
                    [
                        'type' => 'text',
                        'label' => $this->l('Payment option name'),
                        'name' => 'OPENRECEIVE_NAME',
                        'desc' => $this->l('What checkout and the order call this payment method.'),
                    ],
                ],
                'submit' => ['title' => $this->l('Save')],
            ],
        ];
        $helper = new HelperForm();
        $helper->module = $this;
        $helper->name_controller = $this->name;
        $helper->token = Tools::getAdminTokenLite('AdminModules');
        $helper->currentIndex = AdminController::$currentIndex . '&configure=' . $this->name;
        $helper->default_form_language = (int) Configuration::get('PS_LANG_DEFAULT');
        $helper->submit_action = 'submitOpenreceive';
        $helper->fields_value = [
            'OPENRECEIVE_NWC_URI' => '',
            'OPENRECEIVE_LSC_URI_PRIMARY' => '',
            'OPENRECEIVE_NAME' => \OpenReceiveThirtyBees\Runtime::paymentName(),
        ];
        return $helper->generateForm([$form]);
    }

    /**
     * What the module prints on an order's page. $returning says the page is
     * one a refund may be asked on (see Runtime::refundScreensHtml): then the
     * checkout opens on the attempt the customer left, and an earlier swap
     * that may still owe a refund gets its refund screen, also once the order
     * can no longer be paid.
     */
    private function checkoutFor($order, $paidPage = '', $returning = false)
    {
        if (!$this->active || !$order instanceof Order || $order->module !== $this->name) {
            return '';
        }
        $paid = $order->hasBeenPaid();
        $payable = !$paid && in_array((int) $order->current_state, \OpenReceiveThirtyBees\Runtime::payableStates(), true);
        $html = '';
        if ($payable || $returning) {
            // The first order of the cart carries its payment, and so its attempts.
            $primary = \OpenReceiveThirtyBees\Runtime::engineWork(static fn () => \OpenReceiveThirtyBees\Host::primaryId($order));
            $paying = $primary === (int) $order->id ? $order : new Order($primary);
            $attempts = $returning ? \OpenReceiveThirtyBees\Runtime::returnAttempts($primary, $payable) : ['resume' => null, 'refunds' => []];
            $html = $payable
                ? \OpenReceiveThirtyBees\Runtime::checkoutHtml($paying, $this->_path, $paidPage, $attempts)
                : \OpenReceiveThirtyBees\Runtime::refundScreensHtml($paying, $this->_path, $attempts['refunds']);
        }
        return $paid ? $html . '<p class="alert alert-success openreceive-paid">' . $this->l('Payment received. Thank you.') . '</p>' : $html;
    }

    /** A currency ticked for the module that the price feeds quote. No network call, no engine. */
    private function offersCurrency($currencyId)
    {
        if (!\OpenReceiveThirtyBees\Runtime::quoted((string) (new Currency($currencyId))->iso_code)) {
            return false;
        }
        $currencies = $this->getCurrency($currencyId);
        return in_array($currencyId, array_map('intval', array_column(is_array($currencies) ? $currencies : [], 'id_currency')), true);
    }

    private static function escape($text)
    {
        return htmlspecialchars($text, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
    }
}
