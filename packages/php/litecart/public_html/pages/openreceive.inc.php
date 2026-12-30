<?php

// The page where an order placed with OpenReceive is paid. Its link carries
// the order's public key, like LiteCart's own order links, so it also works
// later and on another device. A customer who comes back finds the attempt
// they left, and the refund screen of an earlier swap that may still owe one.

  require_once FS_DIR_APP . 'ext/openreceive/boot.inc.php';

  header('X-Robots-Tag: noindex');
  header('Referrer-Policy: same-origin');
  document::$snippets['head_tags']['noindex'] = '<meta name="robots" content="noindex">';

  $openreceive_order = null;

  if (!openreceive_missing() && isset($_GET['order_id'], $_GET['public_key']) && is_string($_GET['order_id']) && is_string($_GET['public_key'])) {
    $openreceive_order = \OpenReceiveLiteCart\Host::order($_GET['order_id']);
    if ($openreceive_order && ($openreceive_order['key'] === '' || !hash_equals($openreceive_order['key'], $_GET['public_key']))) {
      $openreceive_order = null;
    }
  }

  if (!$openreceive_order) {
    http_response_code(404);
    include vmod::check(FS_DIR_APP . 'pages/error_document.inc.php');
    return;
  }

// Once paid, LiteCart's own order page is the right one; receipt() shows a refund screen there
  if (\OpenReceiveLiteCart\Runtime::settled($openreceive_order['id'])) {
    \OpenReceiveLiteCart\Completion::repair();
    header('Location: '. document::ilink('order_success', ['order_id' => $openreceive_order['id'], 'public_key' => $openreceive_order['key']]));
    exit;
  }

  document::$snippets['title'][] = language::translate('title_payment', 'Payment');

  $openreceive_waiting = $openreceive_order['status'] === \OpenReceiveLiteCart\Runtime::awaitingStatus();
  $openreceive_attempts = \OpenReceiveLiteCart\Runtime::returnAttempts($openreceive_order['id'], $openreceive_waiting);

?>
<main id="content">
  {snippet:notices}

  <section id="box-openreceive" class="card">
    <div class="card-header">
      <h1 class="card-title"><?php echo language::translate('title_payment', 'Payment'); ?></h1>
    </div>

    <div class="card-body">
      <?php if ($openreceive_waiting) { ?>
      <?php echo \OpenReceiveLiteCart\Runtime::checkoutHtml($openreceive_order['id'], $openreceive_order['key'], $openreceive_attempts); ?>
      <?php } else { ?>
      <?php echo \OpenReceiveLiteCart\Runtime::refundScreensHtml($openreceive_order['id'], $openreceive_order['key'], $openreceive_attempts['refunds']); ?>
      <p><?php echo functions::escape_html(language::translate('pm_openreceive:text_not_waiting', 'This order is no longer waiting for a payment.')); ?></p>
      <?php } ?>
    </div>
  </section>
</main>
