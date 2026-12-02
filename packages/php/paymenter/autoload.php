<?php

declare(strict_types=1);

// A release archive carries its dependencies prefixed (OpenReceive\Paymenter\
// Vendor\…) inside vendor.phar, so none of them can collide with Paymenter's
// own packages or another extension's, and Paymenter's Composer never scans
// them. A source checkout after `composer install` loads the plain tree
// instead. Paymenter's Composer autoloader already maps this extension's own
// classes (Paymenter\Extensions\Gateways\OpenReceive\…) to this directory.
if (!is_file(__DIR__ . '/vendor.phar')) {
    require_once __DIR__ . '/vendor/autoload.php';
    return;
}

// The archive is opened when an OpenReceive class is first needed, not now.
// Admin → Extensions → Upload Extension includes this file from a temporary
// unzip folder, deletes that folder after copying the extension to
// extensions/Gateways/OpenReceive, and then installs it in the same request,
// so an archive opened here would point into a folder that no longer exists.
(static function (): void {
    $loader = null;
    $loader = static function (string $class) use (&$loader): void {
        if (!str_starts_with($class, 'OpenReceive\\')) {
            return;
        }
        spl_autoload_unregister($loader);
        $directory = __DIR__;
        if (!is_file($directory . '/vendor.phar') && function_exists('base_path')) {
            $directory = base_path('extensions/Gateways/OpenReceive');
        }
        $before = spl_autoload_functions();
        require_once 'phar://' . $directory . '/vendor.phar/autoload.php';
        // The class that brought us here: PHP does not run loaders that were
        // registered during this lookup, so ask them directly.
        foreach (spl_autoload_functions() as $registered) {
            if (in_array($registered, $before, true)) {
                continue;
            }
            $registered($class);
            if (class_exists($class, false) || interface_exists($class, false) || trait_exists($class, false) || enum_exists($class, false)) {
                return;
            }
        }
    };
    spl_autoload_register($loader);
})();
