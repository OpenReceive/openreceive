<?php

// The checkout's routes, as JSON:
// /ajax/openreceive_callback?order_id=…&public_key=…&path=/checkouts
//
// The order's secret public key lets a request in, not the visitor's session.
// LiteCart leaves addresses named "callback" out of its session token check
// for that reason, so a customer whose session ended while they were paying
// still sees their payment arrive.

  require_once FS_DIR_APP . 'ext/openreceive/boot.inc.php';

  header('X-Robots-Tag: noindex');

  if (openreceive_missing()) {
    http_response_code(503);
    exit;
  }

// A wallet check must not hold up this customer's other pages
  session::close();

  $answer = \OpenReceiveLiteCart\Endpoint::handle(
    isset($_SERVER['REQUEST_METHOD']) ? strtoupper($_SERVER['REQUEST_METHOD']) : 'GET',
    isset($_GET['path']) && is_string($_GET['path']) ? $_GET['path'] : '',
    isset($_GET['public_key']) && is_string($_GET['public_key']) ? $_GET['public_key'] : '',
    function_exists('getallheaders') ? getallheaders() : [],
    (string)file_get_contents('php://input'),
    $_SERVER
  );

  ob_clean();
  http_response_code($answer['status']);

  foreach ($answer['headers'] as $name => $values) {
    header($name .': '. implode(', ', $values));
  }

  echo $answer['body'];
  exit;
