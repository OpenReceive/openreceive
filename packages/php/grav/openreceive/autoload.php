<?php

declare(strict_types=1);

// A release carries its dependencies prefixed (OpenReceive\Grav\Vendor\…) as
// plain files in vendor/, so none of them can collide with Grav's own packages
// or another plugin's. A source checkout after `composer install` loads the
// package's plain tree instead. The plugin's own classes (OpenReceiveGrav\…)
// live in src/.
//
// Grav loads this file for every page, so the dependencies wait until one of
// the plugin's classes, or one of theirs, is first used.
spl_autoload_register(static function (string $class): void {
    static $dependencies = false;
    $own = 'OpenReceiveGrav\\';
    if (!str_starts_with($class, $own) && !str_starts_with($class, 'OpenReceive\\Grav\\Vendor\\')) {
        return;
    }
    if (!$dependencies) {
        $dependencies = true;
        $loader = require_once is_file(__DIR__ . '/vendor/autoload.php') ? __DIR__ . '/vendor/autoload.php' : dirname(__DIR__) . '/vendor/autoload.php';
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
