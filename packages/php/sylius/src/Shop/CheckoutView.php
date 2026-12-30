<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Shop;

use OpenReceive\Server\ReturnAttempts;
use OpenReceive\Storage\SqlPaymentRepository;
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
 * stylesheet the plugin ships, whether the order is paid already, and which
 * of its earlier attempts the page brings back (ReturnAttempts).
 * Building it grants this browser the order (Grants) when the order can be
 * paid here or a swap of it has a refund screen: the page that asks (the pay
 * page, the thank-you page, the order's own page) is one Sylius already let
 * it see.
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
     * `payable`: the page shows the checkout, which resumes `resume`.
     * `paid`: this plugin's method paid the order. `refunds`: the order's
     * earlier swaps, one refund screen each, also on an order that is paid,
     * cancelled or moved to another method.
     *
     * @return array{reference: string, prefix: string, script: string, stylesheet: string, paid: bool, payable: bool, resume: array{payment_hash: string, rail: 'swap'|'lightning'}|null, refunds: list<string>}|null
     *         null when the page shows nothing of this plugin's
     */
    public function forOrder(Request $request, OrderInterface $order): ?array
    {
        $reference = (string) $order->getId();
        $paid = $order->getPaymentState() === OrderPaymentStates::STATE_PAID;
        $ours = $paid ? Completion::isOpenReceive($order->getLastPayment()?->getMethod()) : Completion::payable($order) !== null;
        // A payer who comes back after paying sees it, even when the
        // settlement reached the order's payment only now.
        if ($ours && !$paid && $this->completion->settledHash($reference) !== null) {
            $paid = $this->completion->completeIfSettled($order);
        }
        $payable = $ours && !$paid;
        $resume = null;
        $refunds = [];
        try {
            $repository = new SqlPaymentRepository($this->engine->connection());
            if ($payable) {
                $resume = ReturnAttempts::resumableAttempt($repository, $reference);
            }
            $refunds = ReturnAttempts::refundableSwapAttempts($repository, $reference, $resume['payment_hash'] ?? null);
        } catch (\Throwable) {
            // The attempts cannot be read: the checkout starts on its first screen and says what is wrong.
        }
        if (!$ours && $refunds === []) {
            return null;
        }
        // An order that can no longer be paid is granted only for a refund screen.
        if ($payable || $refunds !== []) {
            Grants::grant($request, $order);
        }
        return [
            'reference' => $reference,
            'prefix' => $request->getBasePath() . $this->engine->prefix(),
            'script' => $this->asset('openreceive-checkout.js'),
            'stylesheet' => $this->asset('openreceive-checkout.css'),
            'paid' => $ours && $paid,
            'payable' => $payable,
            'resume' => $resume,
            'refunds' => $refunds,
        ];
    }

    private function asset(string $file): string
    {
        $path = self::ASSET_DIR . $file;
        $url = $this->assets?->getUrl($path) ?? '/' . $path;
        return $url . (str_contains($url, '?') ? '&' : '?') . 'v=' . OpenReceiveSyliusPlugin::VERSION;
    }
}
