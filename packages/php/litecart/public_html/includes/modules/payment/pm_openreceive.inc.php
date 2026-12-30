<?php

/*
 * OpenReceive for LiteCart: Bitcoin over Lightning, paid straight to the
 * shop's own wallet. https://openreceive.org
 *
 * LiteCart loads this file on whatever PHP the shop runs, so it keeps to
 * syntax every version reads; the module's own code in ext/openreceive needs
 * PHP 8.2, and is loaded only when the server has it.
 */

  #[AllowDynamicProperties]
  class pm_openreceive {
    public $id = __CLASS__;
    public $name = 'OpenReceive: Bitcoin Lightning';
    public $description = 'Accept Bitcoin over Lightning into your own wallet, with no middleman holding the money. Add a swap provider code, and customers can also pay with USDT, USDC, SOL or ETH.';
    public $author = 'OpenReceive';
    public $version = '0.6.20';
    public $support_link = 'https://openreceive.org/guides/quickstart-litecart';
    public $website = 'https://openreceive.org';
    public $priority = 0;

    public function __construct() {
      require_once FS_DIR_APP . 'ext/openreceive/boot.inc.php';
    }

    public function options($items, $subtotal, $tax, $currency_code, $customer) {

      if (empty($this->settings['status']) || openreceive_missing()) return;

    // Hidden until a wallet code is saved, and in a currency the price feeds do not quote
      if (!\OpenReceiveLiteCart\Runtime::quoted($currency_code) || !\OpenReceiveLiteCart\Runtime::ready() || !\OpenReceiveLiteCart\Runtime::awaitingStatus()) return;

      $country_code = !empty($customer['shipping_address']['country_code']) ? $customer['shipping_address']['country_code'] : $customer['country_code'];

      if (!empty($this->settings['geo_zones'])) {
        if (!reference::country($country_code)->in_geo_zone($this->settings['geo_zones'], $customer)) return;
      }

      return [
        'title' => \OpenReceiveLiteCart\Runtime::paymentName(),
        'description' => language::translate(__CLASS__.':description', ''),
        'options' => [
          [
            'id' => 'lightning',
            'icon' => 'images/payment/openreceive.png',
            'name' => '', // Checkout shows the title above it; verify() puts the name on the order
            'description' => '',
            'fields' => '',
            'cost' => 0,
            'tax_class_id' => 0,
            'confirm' => language::translate('title_confirm_order', 'Confirm Order'),
          ],
        ],
      ];
    }

    public function transfer($order, $success_url, $cancel_url) {
      return [
        'action' => '',
        'method' => '', // The order is placed first, and paid on a page of its own
        'fields' => [],
      ];
    }

  // Places the order as unpaid. LiteCart saves it, empties the cart and opens
  // its order page, where receipt() sends the customer on to pay.
    public function verify($order) {

      $confirmed = isset($_SERVER['REQUEST_METHOD']) && strtoupper($_SERVER['REQUEST_METHOD']) === 'POST' && !empty($_POST['confirm_order']);
      if (!$confirmed) {
        return ['error' => language::translate('error_payment_confirmation_required', 'The order confirmation is missing or invalid. Please place the order again.')];
      }

    // LiteCart leaves this route out of its own token check
      if (settings::get('csrf_protection') && !session::is_valid_csrf_token(isset($_POST['csrf_token']) ? $_POST['csrf_token'] : (isset($_SERVER['HTTP_X_CSRF_TOKEN']) ? $_SERVER['HTTP_X_CSRF_TOKEN'] : ''))) {
        return ['error' => language::translate('error_invalid_csrf_token', 'The security token is missing or invalid. Please reload the page and try again.')];
      }

      if (!$order_status_id = \OpenReceiveLiteCart\Runtime::awaitingStatus()) {
        return ['error' => language::translate(__CLASS__.':error_unavailable', 'This payment method is not available right now. Please choose another one.')];
      }

      $order->data['payment_option']['name'] = \OpenReceiveLiteCart\Runtime::paymentName();

      return [
        'order_status_id' => $order_status_id,
        'transaction_id' => '',
      ];
    }

  // A customer who closes the page finds the way back to it on their order
    public function after_process($order) {

      $order->data['comments'][] = [
        'author' => 'system',
        'text' => strtr(language::translate(__CLASS__.':text_pay_link', 'Pay for this order here: %url', $order->data['language_code']), [
          '%url' => \OpenReceiveLiteCart\Runtime::payUrl($order->data['id'], $order->data['public_key']),
        ]),
        'hidden' => false,
      ];

      $order->save();
    }

  // LiteCart calls this on its order success page, which says the order is
  // complete: an order still waiting for its payment goes to its payment page.
  // Any other order gets the refund screen of an earlier swap that may still
  // owe the customer a refund, when the page was opened with the order's key.
    public function receipt($order) {

      if (openreceive_missing()) return;

      $paid = \OpenReceiveLiteCart\Runtime::settled($order->data['id']);

      if (!$paid && $order->data['order_status_id'] == \OpenReceiveLiteCart\Runtime::awaitingStatus()) {
        header('Location: '. \OpenReceiveLiteCart\Runtime::payUrl($order->data['id'], $order->data['public_key']));
        exit;
      }

      $refunds = \OpenReceiveLiteCart\Runtime::orderPageRefundScreens((int)$order->data['id'], (string)$order->data['public_key'], isset($_GET['public_key']) ? $_GET['public_key'] : '');

      if (!$paid) return $refunds !== '' ? $refunds : null;

      return $refunds . '<section id="box-openreceive-paid" class="card"><div class="card-body"><strong>'
           . functions::escape_html(language::translate(__CLASS__.':text_payment_received', 'Payment received'))
           . '</strong></div></section>';
    }

    public function settings() {

      $missing = openreceive_missing();

      if (!$missing && defined('FS_DIR_ADMIN') && isset($_GET['doc']) && $_GET['doc'] == 'edit_payment') {
        \OpenReceiveLiteCart\SettingsPage::takePostedCodes(__CLASS__);
        $notes = \OpenReceiveLiteCart\SettingsPage::notes();
      } else {
        $notes = ['nwc_uri' => '', 'lsc_uri_primary' => '', 'status' => ''];
      }

      if ($missing) {
        $notes['status'] = '<div class="alert alert-danger">This server\'s PHP is missing '. implode(', ', $missing) .', so OpenReceive stays hidden at checkout. Ask your host to turn it on.</div>';
      }

      return [
        [
          'key' => 'status',
          'default_value' => '1',
          'title' => language::translate(__CLASS__.':title_status', 'Status'),
          'description' => language::translate(__CLASS__.':description_status', 'Enables or disables the module.') . $notes['status'],
          'function' => 'toggle("e/d")',
        ],
        [
          'key' => 'nwc_uri',
          'default_value' => '',
          'title' => language::translate(__CLASS__.':title_nwc_uri', 'Wallet code (NWC)'),
          'description' => language::translate(__CLASS__.':description_nwc_uri', 'A receive-only code from your wallet. It starts with nostr+walletconnect://. A code that can send money is refused.') . $notes['nwc_uri'],
          'function' => 'password()',
        ],
        [
          'key' => 'lsc_uri_primary',
          'default_value' => '',
          'title' => language::translate(__CLASS__.':title_lsc_uri_primary', 'Swap provider code (optional)'),
          'description' => language::translate(__CLASS__.':description_lsc_uri_primary', 'Lets customers pay with USDT, USDC, SOL or ETH. You still receive Bitcoin over Lightning.') . $notes['lsc_uri_primary'],
          'function' => 'password()',
        ],
        [
          'key' => 'name',
          'default_value' => '',
          'title' => language::translate(__CLASS__.':title_name', 'Name at checkout'),
          'description' => language::translate(__CLASS__.':description_name', 'Leave blank for "Bitcoin Lightning", or "Bitcoin & stablecoins" once a swap provider code is saved.'),
          'function' => 'text()',
        ],
        [
          'key' => 'order_status_id',
          'default_value' => '',
          'title' => language::translate(__CLASS__.':title_order_status', 'Order status once paid'),
          'description' => language::translate(__CLASS__.':description_order_status', 'Leave blank for "Processing". Until then an order waits as "Awaiting Bitcoin payment".'),
          'function' => 'order_status()',
        ],
        [
          'key' => 'geo_zones',
          'default_value' => '',
          'title' => language::translate('title_geo_zone_limitation', 'Geo Zone Limitation'),
          'description' => language::translate('modules:description_geo_zone', 'Limit this module to the selected geo zone. Otherwise, leave it blank.'),
          'function' => 'geo_zone()',
        ],
        [
          'key' => 'priority',
          'default_value' => '0',
          'title' => language::translate('title_priority', 'Priority'),
          'description' => language::translate('modules:description_priority', 'Process this module in the given priority order.'),
          'function' => 'number()',
        ],
      ];
    }

    public function install() {
      if ($missing = openreceive_missing()) {
        throw new Exception('OpenReceive needs '. implode(', ', $missing) .' on this server.');
      }
      \OpenReceiveLiteCart\Runtime::setUp();
    }

    public function uninstall() {
      if (!openreceive_missing()) {
        \OpenReceiveLiteCart\Runtime::tearDown();
      }
    }
  }
