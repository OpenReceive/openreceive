<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Storefront\Controller;

use OpenReceive\Shopware\OpenReceive\Endpoint;
use OpenReceive\Shopware\OpenReceive\Grants;
use OpenReceive\Shopware\OpenReceive\Orders;
use OpenReceive\Shopware\OpenReceive\ReturnUrl;
use OpenReceive\Shopware\OpenReceive\Runtime;
use OpenReceive\Shopware\OpenReceive\Settlement;
use Shopware\Core\System\SalesChannel\SalesChannelContext;
use Shopware\Storefront\Controller\StorefrontController;
use Shopware\Storefront\Page\GenericPageLoaderInterface;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;
use Symfony\Component\Routing\Attribute\Route;

/**
 * The storefront side: the order's pay page, and the checkout's JSON
 * routes under /openreceive (on every storefront domain, after its path).
 */
#[Route(defaults: ['_routeScope' => ['storefront']])]
final class OpenReceiveController extends StorefrontController
{
    public const ASSET_DIR = 'bundles/openreceivepayment/checkout/';

    public function __construct(
        private readonly Orders $orders,
        private readonly Settlement $settlement,
        private readonly Endpoint $endpoint,
        private readonly GenericPageLoaderInterface $pageLoader,
    ) {
    }

    /**
     * The order's pay page, opened with the order's deep-link code: the
     * customer lands here from checkout, and comes back from the order's
     * page in their account. It shows the checkout while the order waits,
     * and the payment once it settled.
     */
    #[Route(
        path: '/openreceive/pay/{code}',
        name: 'frontend.openreceive.pay',
        requirements: ['code' => '[A-Za-z0-9_-]{16,64}'],
        defaults: ['_noStore' => true],
        methods: ['GET'],
    )]
    public function pay(string $code, Request $request, SalesChannelContext $context): Response
    {
        $order = $this->orders->findByDeepLinkCode($code);
        if ($order === null) {
            throw new NotFoundHttpException('No order waits for a Bitcoin Lightning payment at this address.');
        }
        // A customer who comes back after paying sees it, even when the
        // payment reaches the order's transaction only now.
        if (!Orders::paid($order) && $this->orders->settledHash($order['id']) !== null) {
            $this->settlement->completeIfSettled($order['id']);
            $order = $this->orders->find($order['id']) ?? $order;
        }
        $status = Orders::paid($order) ? 'paid' : (Orders::mintable($order) ? 'payable' : 'closed');
        if ($status === 'payable') {
            Grants::grant($request, $order['id']);
        }
        $storefront = (string) $request->attributes->get('sw-storefront-url', '');
        $return = ReturnUrl::accept($request->query->get('return'), $storefront, time());
        $response = $this->renderStorefront('@OpenReceivePayment/storefront/page/openreceive/pay.html.twig', [
            'page' => $this->pageLoader->load($request, $context),
            'openreceive' => [
                'reference' => $order['id'],
                'number' => $order['number'],
                'status' => $status,
                'prefix' => rtrim((string) parse_url($storefront, PHP_URL_PATH), '/') . Runtime::ENGINE_PREFIX,
                'continueUrl' => $return ?? $this->generateUrl('frontend.account.order.single.page', ['deepLinkCode' => $order['deep_link_code']]),
                'assetDir' => self::ASSET_DIR,
                'version' => Runtime::VERSION,
            ],
        ]);
        $response->headers->set('Cache-Control', 'no-store, private');
        // The address carries the deep-link code; no other site learns it.
        $response->headers->set('Referrer-Policy', 'no-referrer');

        return $response;
    }

    /**
     * The engine's JSON routes: POST /openreceive/checkouts,
     * POST /openreceive/payments/check, GET /openreceive/rates and the swap
     * routes. Any method reaches the engine, which answers 405 itself.
     */
    #[Route(
        path: '/openreceive/{route}',
        name: 'frontend.openreceive.api',
        requirements: ['route' => Endpoint::ROUTES . '/?'],
        defaults: ['XmlHttpRequest' => true, '_noStore' => true],
    )]
    public function api(string $route, Request $request): Response
    {
        return $this->endpoint->handle($request, '/' . $route);
    }
}
