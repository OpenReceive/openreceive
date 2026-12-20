<?php

declare(strict_types=1);

// A release archive carries its dependencies prefixed (OpenReceive\LiteCart\
// Vendor\…) inside vendor.phar, so none of them can collide with LiteCart's
// own packages or another module's. A source checkout after `composer install`
// loads the package's plain tree instead. The module's own classes
// (OpenReceiveLiteCart\…) live in src/.
//
// LiteCart loads the payment module on every checkout page, so the dependencies
// wait until one of the module's classes, or one of theirs, is first used.
spl_autoload_register(static function (string $class): void {
    static $dependencies = false;
    $own = 'OpenReceiveLiteCart\\';
    if (!str_starts_with($class, $own) && !str_starts_with($class, 'OpenReceive\\LiteCart\\Vendor\\')) {
        return;
    }
    if (!$dependencies) {
        $dependencies = true;
        $loader = require_once is_file(__DIR__ . '/vendor.phar')
            ? 'phar://' . __DIR__ . '/vendor.phar/autoload.php'
            : dirname(__DIR__, 3) . '/vendor/autoload.php';
        // PHP asks only the loaders registered before this call for the class.
        if (!str_starts_with($class, $own) && is_object($loader)) {
            $loader->loadClass($class);
        }
    }
    if (str_starts_with($class, $own)) {
        $file = __DIR__ . '/src/' . str_replace('\\', '/', substr($class, strlen($own))) . '.php';
        if (is_file($file)) {
            require_once $file;
        }
    }
});
