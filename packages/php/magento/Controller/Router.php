<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Controller;

use Magento\Framework\App\ActionFactory;
use Magento\Framework\App\ActionInterface;
use Magento\Framework\App\RequestInterface;
use Magento\Framework\App\RouterInterface;
use OpenReceive\Payment\Controller\Api\Index as Api;
use OpenReceive\Payment\Model\Endpoint;

/**
 * Sends the checkout's JSON routes to one controller: /openreceive/checkouts,
 * /openreceive/checkouts/prepare, /openreceive/payments/check, the swap
 * routes and /openreceive/rates, under the store's base URL. Magento's
 * standard router would want one controller class per route; the engine
 * owns the route table, so every path below these names reaches it and it
 * answers an unknown one with its own 404 or 405.
 */
class Router implements RouterInterface
{
    /** @var ActionFactory */
    private ActionFactory $actionFactory;

    /**
     * @param ActionFactory $actionFactory
     */
    public function __construct(ActionFactory $actionFactory)
    {
        $this->actionFactory = $actionFactory;
    }

    /**
     * The API controller for an engine route; null for anything else.
     *
     * @param RequestInterface $request
     * @return ActionInterface|null
     */
    public function match(RequestInterface $request): ?ActionInterface
    {
        if (Endpoint::enginePath((string) $request->getPathInfo()) === null) {
            return null;
        }
        $request->setModuleName('openreceive')->setControllerName('api')->setActionName('index');
        return $this->actionFactory->create(Api::class);
    }
}
