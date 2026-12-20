<?php

// Fills the stock LiteCart with a small widget shop: five widgets at the
// trial's five prices, with no tax, in one category. Buyers check out as
// guests. The harness runs it once, after the installer and before the agent
// sees the shop; the agent does not.

declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    exit;
}

// LiteCart expects a web request; CLI is its own mark for a command line.
$_SERVER = [
    'REMOTE_ADDR' => '127.0.0.1',
    'HTTP_HOST' => '127.0.0.1',
    'SERVER_SOFTWARE' => 'CLI',
    'HTTP_USER_AGENT' => 'seed',
    'REQUEST_METHOD' => 'GET',
    'REQUEST_URI' => '/',
] + $_SERVER;
chdir('/var/www/html');
require 'includes/app_header.inc.php';
while (ob_get_level() > 0) {
    ob_end_clean();
}

database::query('update ' . DB_TABLE_PREFIX . "settings set value = 'Widget Shop' where `key` = 'store_name'");
database::query('update ' . DB_TABLE_PREFIX . "settings set value = 'shop@example.test' where `key` = 'store_email'");

$category = new ent_category();
$category->data['status'] = 1;
$category->data['name']['en'] = 'Widgets';
$category->save();

foreach ([
    ['Widget Nano', 'widget-nano', '7.00'],
    ['Widget Micro', 'widget-micro', '12.50'],
    ['Widget Small', 'widget-small', '20.00'],
    ['Widget Medium', 'widget-medium', '35.00'],
    ['Widget Large', 'widget-large', '50.00'],
] as [$name, $code, $price]) {
    $product = new ent_product();
    $product->data['status'] = 1;
    $product->data['name']['en'] = $name;
    $product->data['code'] = $product->data['sku'] = $code;
    $product->data['categories'] = [$category->data['id']];
    $product->data['default_category_id'] = $category->data['id'];
    $product->data['quantity'] = 1000;
    $product->data['tax_class_id'] = null;
    $product->data['prices'] = ['USD' => $price];
    $product->save();
}

echo "Seeded the shop\n";
