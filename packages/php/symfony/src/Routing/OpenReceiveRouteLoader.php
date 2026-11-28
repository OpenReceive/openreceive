<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Routing;

use OpenReceive\Symfony\Http\OpenReceiveController;
use Symfony\Component\Config\Loader\Loader;
use Symfony\Component\Routing\Route;
use Symfony\Component\Routing\RouteCollection;

/**
 * `type: openreceive` in config/routes: one catch-all route under the
 * configured prefix. The engine's PSR-15 handler decides 404 and 405 inside
 * it, and reads the same prefix, so the two can never disagree.
 */
final class OpenReceiveRouteLoader extends Loader
{
    public const ROUTE_NAME = 'openreceive.mount';

    public function __construct(private readonly string $prefix, ?string $env = null)
    {
        parent::__construct($env);
    }

    public function load(mixed $resource, ?string $type = null): RouteCollection
    {
        $routes = new RouteCollection();
        $routes->add(self::ROUTE_NAME, new Route(
            $this->prefix . '/{openreceivePath}',
            ['_controller' => OpenReceiveController::class, 'openreceivePath' => ''],
            ['openreceivePath' => '.*'],
        ));
        return $routes;
    }

    public function supports(mixed $resource, ?string $type = null): bool
    {
        return $type === 'openreceive';
    }
}
