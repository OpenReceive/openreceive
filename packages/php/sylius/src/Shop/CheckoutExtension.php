<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Shop;

use Sylius\Component\Core\Model\OrderInterface;
use Symfony\Component\HttpFoundation\RequestStack;
use Twig\Extension\AbstractExtension;
use Twig\TwigFunction;

/** `openreceive_sylius_checkout(order)` for shop templates: the CheckoutView of the current request. */
final class CheckoutExtension extends AbstractExtension
{
    public function __construct(private readonly CheckoutView $checkout, private readonly RequestStack $requests)
    {
    }

    public function getFunctions(): array
    {
        return [new TwigFunction('openreceive_sylius_checkout', $this->view(...))];
    }

    /** @return array{reference: string, prefix: string, script: string, stylesheet: string, paid: bool, payable: bool, resume: array{payment_hash: string, rail: 'swap'|'lightning'}|null, refunds: list<string>}|null */
    public function view(mixed $order): ?array
    {
        $request = $this->requests->getMainRequest();
        return $order instanceof OrderInterface && $request !== null ? $this->checkout->forOrder($request, $order) : null;
    }
}
