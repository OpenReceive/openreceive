<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Shop;

use OpenReceive\Symfony\EngineFactory;
use OpenReceive\SyliusPlugin\OpenReceive\Completion;
use OpenReceive\SyliusPlugin\OpenReceive\Grants;
use OpenReceive\SyliusPlugin\OpenReceiveSyliusPlugin;
use Sylius\Component\Core\Model\OrderInterface;
use Sylius\Component\Core\OrderPaymentStates;
use Symfony\Component\Asset\Packages;
use Symfony\Component\HttpFoundation\Request;

/**
 * What a shop page needs to show an order's checkout: the element's
 * reference (the order id) and route prefix, the standalone script and
 * stylesheet the plugin ships, and whether the order is paid already.
 * Building it grants this browser the order (Grants): the page that asks is
 * one Sylius already let it see.
 */
final class CheckoutView
{
    public const ASSET_DIR = 'bundles/openreceivesyliusplugin/';

    public function __construct(
        private readonly EngineFactory $engine,
        private readonly Completion $completion,
        private readonly ?Packages $assets = null,
    ) {
    }

    /**
     * @return array{reference: string, prefix: string, script: string, stylesheet: string, paid: bool}|null
     *         null when the order is not paid by this plugin's method
     */
    public function forOrder(Request $request, OrderInterface $order): ?array
    {
        $paid = $order->getPaymentState() === OrderPaymentStates::STATE_PAID;
        if ($paid ? !Completion::isOpenReceive($order->getLastPayment()?->getMethod()) : Completion::payable($order) === null) {
            return null;
        }
        // A payer who comes back after paying sees it, even when the
        // settlement reached the order's payment only now.
        if (!$paid && $this->completion->settledHash((string) $order->getId()) !== null) {
            $paid = $this->completion->completeIfSettled($order);
        }
        if (!$paid) {
            Grants::grant($request, $order);
        }
        return [
            'reference' => (string) $order->getId(),
            'prefix' => $request->getBasePath() . $this->engine->prefix(),
            'script' => $this->asset('openreceive-checkout.js'),
            'stylesheet' => $this->asset('openreceive-checkout.css'),
            'paid' => $paid,
        ];
    }

    private function asset(string $file): string
    {
        $path = self::ASSET_DIR . $file;
        $url = $this->assets?->getUrl($path) ?? '/' . $path;
        return $url . (str_contains($url, '?') ? '&' : '?') . 'v=' . OpenReceiveSyliusPlugin::VERSION;
    }
}
