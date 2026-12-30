<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\OpenReceive;

use OpenReceive\Host as OpenReceiveHost;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;
use Sylius\Component\Core\Model\ShopUserInterface;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Security\Core\Authentication\Token\Storage\TokenStorageInterface;

/**
 * The bridge between the engine and Sylius's orders. The reference is the
 * order's id: it exists before the checkout, survives every retry and
 * every change of payment method, and is never reused, so one order can be
 * paid once. Sylius owns the order, its customer and its total.
 */
final class Host implements OpenReceiveHost
{
    public function __construct(
        private readonly Completion $completion,
        private readonly ?TokenStorageInterface $tokens = null,
    ) {
    }

    /**
     * The signed-in customer who placed the order, or a browser Sylius
     * already showed the order's checkout to (Grants). The console is the
     * shop owner.
     */
    public function authorize(AuthorizeContext $context): bool
    {
        $order = $this->completion->order($context->reference());
        if ($order === null) {
            return false;
        }
        if (PHP_SAPI === 'cli' && !$context->request instanceof Request) {
            return true;
        }
        if ($context->request instanceof Request && Grants::allows($context->request, $order)) {
            return true;
        }
        $user = $this->tokens?->getToken()?->getUser();
        $owner = $order->getCustomer()?->getUser();
        return $user instanceof ShopUserInterface && $owner !== null && $owner->getId() === $user->getId();
    }

    /**
     * What the order's payment comes to, in the order's currency, while the
     * payment waits to be paid by this plugin's method. Sylius's total, never
     * anything the browser sent.
     */
    public function amountFor(string $reference): ?array
    {
        $order = $this->completion->order($reference);
        $payment = $order === null ? null : Completion::payable($order);
        $amount = $payment?->getAmount() ?? 0;
        if ($order === null || $payment === null || $amount <= 0) {
            return null;
        }
        // A payment made for another price is noted on it (Completion): the customer has paid, and the rest is the merchant's to settle.
        if (isset($payment->getDetails()['openreceive']['other_total'])) {
            return null;
        }
        return [
            'currency' => strtoupper((string) $payment->getCurrencyCode()),
            'value' => Amounts::decimal($amount),
            'description' => 'Order #' . $order->getNumber(),
        ];
    }

    public function onPaid(PaymentSettlement $settlement): void
    {
        $this->completion->onPaid($settlement);
    }
}
