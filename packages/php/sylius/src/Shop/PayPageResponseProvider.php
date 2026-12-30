<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Shop;

use Sylius\Bundle\CoreBundle\OrderPay\Provider\UrlProviderInterface;
use Sylius\Bundle\PaymentBundle\Provider\HttpResponseProviderInterface;
use Sylius\Bundle\ResourceBundle\Controller\RequestConfiguration;
use Sylius\Component\Core\Model\OrderInterface;
use Sylius\Component\Payment\Model\PaymentRequestInterface;
use Symfony\Component\HttpFoundation\RedirectResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use Twig\Environment;

/**
 * The pay page: what the customer sees for a capture. The checkout element
 * makes the Lightning invoice (or a swap) for the order through the
 * OpenReceive routes, shows it, and watches it settle; then the page goes
 * to Sylius's after-pay URL, which asks for the status and sends the
 * customer to the thank-you page.
 *
 * It answers while the request is new as well as processing, so a shop
 * that runs payment requests on an asynchronous transport shows the page
 * before the capture handler ran.
 */
final class PayPageResponseProvider implements HttpResponseProviderInterface
{
    public function __construct(
        private readonly Environment $twig,
        private readonly CheckoutView $checkout,
        private readonly ?UrlProviderInterface $afterPayUrl = null,
    ) {
    }

    // Sylius 2.2 passes a RequestConfiguration, 2.3 a Request.
    public function supports(Request|RequestConfiguration $request, PaymentRequestInterface $paymentRequest): bool
    {
        return $paymentRequest->getAction() === PaymentRequestInterface::ACTION_CAPTURE
            && in_array($paymentRequest->getState(), [PaymentRequestInterface::STATE_NEW, PaymentRequestInterface::STATE_PROCESSING], true);
    }

    public function getResponse(Request|RequestConfiguration $request, PaymentRequestInterface $paymentRequest): Response
    {
        $httpRequest = $request instanceof RequestConfiguration ? $request->getRequest() : $request;
        $order = $paymentRequest->getPayment()->getOrder();
        $afterPay = $this->afterPayUrl?->getUrl($paymentRequest);
        $view = $order instanceof OrderInterface ? $this->checkout->forOrder($httpRequest, $order) : null;
        if ($view === null || !$view['payable']) {
            // Nothing to pay here (paid already, or the payment moved on): Sylius decides where to go.
            // The page it leads to (the thank-you page, or the order's own page once
            // its payment is cancelled) shows an earlier swap's refund screen.
            return new RedirectResponse($afterPay ?? $httpRequest->getBasePath() . '/');
        }
        $response = new Response($this->twig->render('@OpenReceiveSyliusPlugin/shop/order_pay/capture.html.twig', [
            'order' => $order,
            'checkout' => $view,
            'after_pay_url' => $afterPay,
        ]));
        $response->headers->set('Cache-Control', 'no-store');
        return $response;
    }
}
