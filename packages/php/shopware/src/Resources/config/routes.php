<?php

declare(strict_types=1);

use Symfony\Component\Routing\Loader\Configurator\RoutingConfigurator;

// The pay page and the checkout's JSON routes under /openreceive.
return static function (RoutingConfigurator $routes): void {
    $routes->import('../../Storefront/Controller/*Controller.php', 'attribute');
};
