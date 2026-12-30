<?php

declare(strict_types=1);

use PrestaShop\Module\OpenReceive\CronStatus;
use PrestaShop\Module\OpenReceive\Host;
use PrestaShop\Module\OpenReceive\Requirements;
use PrestaShop\Module\OpenReceive\Runtime;
use PrestaShop\PrestaShop\Core\Payment\PaymentOption;

if (!defined('_PS_VERSION_')) {
    exit;
}

require_once __DIR__ . '/autoload.php';

/**
 * OpenReceive's payment module. The customer picks it at checkout;
 * PrestaShop creates the order in the module's "Awaiting Bitcoin payment"
 * state and shows the checkout on its order confirmation page, and on the
 * order's page in the customer's account or guest order tracking. A settled
 * payment is recorded on the order and moves it to "Payment accepted". The
 * order confirmation and the account's order page also bring back the
 * attempt the customer left, and the refund screen of an earlier swap.
 */
class OpenReceive extends PaymentModule
{
    public function __construct()
    {
        $this->name = 'openreceive';
        $this->tab = 'payments_gateways';
        $this->version = '0.6.19';
        $this->author = 'OpenReceive';
        $this->need_instance = 0;
        $this->ps_versions_compliancy = ['min' => '9.0.0', 'max' => _PS_VERSION_];
        $this->controllers = ['validation', 'api'];
        $this->currencies = true;
        $this->currencies_mode = 'checkbox';
        $this->bootstrap = true;

        parent::__construct();

        $this->displayName = 'OpenReceive';
        $this->description = 'Accept Bitcoin over Lightning straight into your own wallet. Optional USDT, USDC, SOL and ETH swaps settle as BTC over Lightning.';
        $this->confirmUninstall = 'Uninstalling removes the saved wallet and swap codes. Payment records stay in the database. Keep the module installed while a swap payment may still need a refund.';
    }

    /**
     * Creates the engine's two tables in PrestaShop's database and the order
     * state an unpaid order waits in. The payment option stays hidden until a
     * wallet code is saved.
     */
    public function install(): bool
    {
        $missing = Requirements::missing();
        if ($missing !== []) {
            $this->_errors[] = 'OpenReceive needs ' . implode(', ', $missing) . '. The web server\'s PHP and the command-line PHP both need them.';
            return false;
        }
        if (!parent::install() || !$this->registerHook(['paymentOptions', 'displayPaymentReturn', 'displayOrderDetail'])) {
            return false;
        }
        try {
            Runtime::migrate();
            Runtime::ensureAwaitingState();
        } catch (\Throwable $error) {
            $this->_errors[] = Runtime::errorMessage($error);
            return false;
        }
        return true;
    }

    /**
     * Forgets the codes. The payment tables stay, a record of payments
     * received, and so does the order state, which orders refer to.
     */
    public function uninstall(): bool
    {
        Runtime::forgetCodes();
        \Configuration::deleteByName(Runtime::NAME_SETTING);
        \Configuration::deleteByName(CronStatus::SETTING);
        return parent::uninstall();
    }

    /** @param array{cart: Cart} $params */
    public function hookPaymentOptions(array $params): array
    {
        if (!$this->offeredFor($params['cart'] ?? null)) {
            return [];
        }
        $option = new PaymentOption();
        $option->setModuleName($this->name)
            ->setCallToActionText(Runtime::paymentName())
            ->setAction($this->context->link->getModuleLink($this->name, 'validation', [], true))
            ->setAdditionalInformation('<p>' . htmlspecialchars(self::methods(), ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8') . ' You pay on the next page, after placing the order.</p>');
        return [$option];
    }

    /**
     * Whether this module takes the payment for a cart: a wallet code is
     * saved, and the cart's currency is ticked for the module and quoted by
     * the price feeds. No network call. Checkout asks before it shows the
     * option, and again before it places the order.
     */
    public function offeredFor(mixed $cart): bool
    {
        return $this->active
            && $cart instanceof Cart
            && Runtime::ready()
            && Runtime::awaitingState() > 0
            && $this->offersCurrency((int) $cart->id_currency);
    }

    /**
     * The order confirmation page: the checkout, for an order this module
     * made. PrestaShop shows it for the order's secure key, so a customer
     * who comes back gets their earlier attempts too.
     */
    public function hookDisplayPaymentReturn(array $params): string
    {
        return $this->checkoutFor($params['order'] ?? null, true);
    }

    /**
     * The order's page in the customer's account, and guest order tracking.
     * Only the first brings earlier attempts back: an order reference and an
     * email open guest order tracking, and a swap's refund goes to an address
     * the visitor types.
     */
    public function hookDisplayOrderDetail(array $params): string
    {
        $order = $params['order'] ?? null;
        return $this->checkoutFor($order, $order instanceof Order && self::signedInOwner($order));
    }

    /** Whether the order's customer is signed in with their account; a guest's session is not that. */
    private static function signedInOwner(Order $order): bool
    {
        $customer = Context::getContext()->customer;
        return $customer instanceof Customer && $customer->isLogged() && (int) $customer->id === (int) $order->id_customer;
    }

    public function getContent(): string
    {
        $html = '';
        if (Tools::isSubmit('submitOpenreceive')) {
            // The name field comes back filled in; only a changed name is the merchant's own.
            $name = trim((string) Tools::getValue('OPENRECEIVE_NAME'));
            try {
                Runtime::saveCodes([
                    'nwc_uri' => (string) Tools::getValue('OPENRECEIVE_NWC_URI'),
                    'lsc_uri_primary' => (string) Tools::getValue('OPENRECEIVE_LSC_URI_PRIMARY'),
                ], $name === Runtime::paymentName() ? null : $name);
                $html .= $this->displayConfirmation('Saved. A wallet code is saved only after the wallet answered as receive-only.');
            } catch (\Throwable $error) {
                // displayError prints its text as HTML, and an error can carry a wallet's or a database's own words.
                $html .= $this->displayError('Nothing was saved: ' . self::escape(Runtime::errorMessage($error)));
            }
        }
        try {
            $codes = Runtime::codes();
        } catch (\Throwable $error) {
            $codes = ['nwc_uri' => '', 'lsc_uri_primary' => ''];
            $html .= $this->displayError(self::escape(Runtime::errorMessage($error)));
        }
        $status = static fn (string $code): string => $code === '' ? 'not set' : 'set';
        $html .= $this->displayInformation(sprintf(
            'Receive-only NWC code: %s. Swap provider code: %s. The codes are stored encrypted and never shown again; paste a new one to replace it. Check everything with: php bin/console openreceive:doctor',
            $status($codes['nwc_uri']),
            $status($codes['lsc_uri_primary']),
        ));
        // Only once checkout offers the option: before that there is nothing to settle.
        $cron = $codes['nwc_uri'] === '' ? null : CronStatus::warning(Runtime::lastCronRun(), time(), _PS_ROOT_DIR_ . '/bin/console');
        if ($cron !== null) {
            $html .= $this->displayWarning(self::escape($cron));
        }
        return $html . $this->settingsForm();
    }

    private function settingsForm(): string
    {
        $form = [
            'form' => [
                'legend' => ['title' => 'OpenReceive', 'icon' => 'icon-cogs'],
                'input' => [
                    [
                        'type' => 'password',
                        'label' => 'Receive-only NWC code',
                        'name' => 'OPENRECEIVE_NWC_URI',
                        'desc' => 'nostr+walletconnect://… from your wallet, receive-only. Leave empty to keep the saved code.',
                    ],
                    [
                        'type' => 'password',
                        'label' => 'Swap provider code',
                        'name' => 'OPENRECEIVE_LSC_URI_PRIMARY',
                        'desc' => 'Optional: lightning+swapconnect://… to also accept USDT, USDC, SOL and ETH. Leave empty to keep the saved code.',
                    ],
                    [
                        'type' => 'text',
                        'label' => 'Payment option name',
                        'name' => 'OPENRECEIVE_NAME',
                        'desc' => 'What checkout and the order call this payment method.',
                    ],
                ],
                'submit' => ['title' => 'Save'],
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
            'OPENRECEIVE_NAME' => Runtime::paymentName(),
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
    private function checkoutFor(mixed $order, bool $returning = false): string
    {
        if (!$order instanceof Order || $order->module !== $this->name || !$this->active) {
            return '';
        }
        $payable = in_array((int) $order->current_state, Runtime::payableStates(), true);
        if (!$payable && !$returning) {
            return $order->hasBeenPaid() ? '<p class="openreceive-paid">Payment received. Thank you.</p>' : '';
        }
        // The first order of the cart carries its payment, and so its attempts.
        $primary = Host::primaryId($order);
        $paying = $primary === (int) $order->id ? $order : new Order($primary);
        if ($payable) {
            return $returning
                ? Runtime::checkoutHtml($paying, $this->_path, Runtime::returnAttempts($primary, true))
                : Runtime::checkoutHtml($paying, $this->_path);
        }
        return Runtime::refundScreensHtml($paying, $this->_path, Runtime::returnAttempts($primary, false)['refunds'])
            . ($order->hasBeenPaid() ? '<p class="openreceive-paid">Payment received. Thank you.</p>' : '');
    }

    /** A currency ticked for the module that the price feeds quote. No network call, no engine. */
    private function offersCurrency(int $currencyId): bool
    {
        if (!Runtime::quoted((string) (new Currency($currencyId))->iso_code)) {
            return false;
        }
        $currencies = $this->getCurrency($currencyId);
        foreach (is_array($currencies) ? $currencies : [] as $currency) {
            if ((int) $currency['id_currency'] === $currencyId) {
                return true;
            }
        }
        return false;
    }

    private static function escape(string $text): string
    {
        return htmlspecialchars($text, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
    }

    private static function methods(): string
    {
        try {
            return Runtime::codes()['lsc_uri_primary'] === ''
                ? 'Pay with Bitcoin over Lightning.'
                : 'Pay with Bitcoin over Lightning, or with USDT, USDC, SOL or ETH.';
        } catch (\Throwable) {
            return 'Pay with Bitcoin over Lightning.';
        }
    }
}
