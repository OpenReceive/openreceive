<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin;

use Sylius\Bundle\CoreBundle\Application\SyliusPluginTrait;
use Symfony\Component\HttpKernel\Bundle\Bundle;

/**
 * Bitcoin Lightning (OpenReceive) for Sylius: a payment method whose customer
 * pays on the shop's own pay page, and whose order is paid when the Lightning
 * invoice settles in the merchant's own wallet. It runs on the OpenReceive
 * Symfony bundle (routes, engine, commands) over Sylius's own database.
 */
final class OpenReceiveSyliusPlugin extends Bundle
{
    use SyliusPluginTrait;

    /** The gateway factory name: sylius_gateway_config.factory_name. */
    public const GATEWAY = 'openreceive';

    public const GATEWAY_LABEL = 'Bitcoin Lightning (OpenReceive)';

    public const VERSION = '0.6.3';

    public function getPath(): string
    {
        return \dirname(__DIR__);
    }
}
