<?php

declare(strict_types=1);

/*
 * The plugin's test application: sylius/test-application's kernel with the
 * OpenReceive bundle and this plugin added, on SQLite, so the suite needs no
 * database server. These defaults stand in for the skeleton's
 * tests/TestApplication/.env (this repository commits no .env file); a real
 * environment variable wins over each of them.
 */
$plugin = dirname(__DIR__);
$defaults = [
    'DATABASE_URL' => 'sqlite:///' . $plugin . '/var/test.db',
    'SYLIUS_TEST_APP_BUNDLES_PATH' => 'tests/TestApplication/config/bundles.php',
    'SYLIUS_TEST_APP_CONFIGS_TO_IMPORT' => '@OpenReceiveSyliusPlugin/tests/TestApplication/config/config.yaml',
    'SYLIUS_TEST_APP_ROUTES_TO_IMPORT' => '@OpenReceiveSyliusPlugin/tests/TestApplication/config/routes.yaml',
    // The key Sylius encrypts gateway configurations with, made by the first test.
    'SYLIUS_PAYMENT_ENCRYPTION_KEY_PATH' => $plugin . '/var/encryption/test.key',
    'APP_SECRET' => 'openreceive-sylius-plugin-tests',
    'APP_CACHE_DIR' => $plugin . '/var/cache',
    'APP_LOG_DIR' => $plugin . '/var/log',
    'NWC_URI' => '',
];
// Payment requests (and Sylius's other messages) run in the request that makes them.
foreach (['PAYMENT_REQUEST', 'MAIN', 'CATALOG_PROMOTION_REMOVAL'] as $transport) {
    $defaults["SYLIUS_MESSENGER_TRANSPORT_{$transport}_DSN"] = 'sync://';
    $defaults["SYLIUS_MESSENGER_TRANSPORT_{$transport}_FAILED_DSN"] = 'sync://';
}
// MySQL or PostgreSQL instead of SQLite, for a run that wants one:
// OPENRECEIVE_TEST_SYLIUS_DATABASE_URL=mysql://root:secret@127.0.0.1:3306/sylius_test
$url = getenv('OPENRECEIVE_TEST_SYLIUS_DATABASE_URL');
if (is_string($url) && $url !== '') {
    $defaults['DATABASE_URL'] = $url;
    $_SERVER['DATABASE_URL'] = $_ENV['DATABASE_URL'] = $url;
}
foreach ($defaults as $name => $value) {
    if (!isset($_SERVER[$name]) && getenv($name) === false) {
        $_SERVER[$name] = $_ENV[$name] = $value;
        putenv("{$name}={$value}");
    }
}

require $plugin . '/vendor/sylius/test-application/config/bootstrap.php';

// The kernel runs without debug, so it never checks its cached container
// against the config: every run builds it afresh from this checkout.
(new Symfony\Component\Filesystem\Filesystem())->remove($plugin . '/var/cache/test');
