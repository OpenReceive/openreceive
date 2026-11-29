<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

use OpenReceive\Host as OpenReceiveHost;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;
use Shopware\Core\PlatformRequest;
use Shopware\Core\System\SalesChannel\SalesChannelContext;
use Symfony\Component\HttpFoundation\Request;

/**
 * The bridge between the engine and Shopware's orders. The reference is the
 * order's id; Shopware owns the order, its customer and its total.
 */
final class Host implements OpenReceiveHost
{
    public function __construct(
        private readonly Orders $orders,
        private readonly Settlement $settlement,
    ) {
    }

    /**
     * The signed-in customer who placed the order (a guest checkout signs
     * the guest in for the session), or a browser the order's pay page was
     * opened in with the order's deep-link code (Grants). The console is the
     * merchant.
     */
    public function authorize(AuthorizeContext $context): bool
    {
        $order = $this->orders->find($context->reference());
        if ($order === null) {
            return false;
        }
        $request = $context->request;
        if (!$request instanceof Request) {
            return PHP_SAPI === 'cli' || PHP_SAPI === 'phpdbg';
        }
        if (Grants::allows($request, $order['id'])) {
            return true;
        }
        $salesChannelContext = $request->attributes->get(PlatformRequest::ATTRIBUTE_SALES_CHANNEL_CONTEXT_OBJECT);
        $customer = $salesChannelContext instanceof SalesChannelContext ? $salesChannelContext->getCustomer() : null;

        return $customer !== null && $order['customer_id'] !== null && hash_equals($order['customer_id'], $customer->getId());
    }

    /**
     * What the order's current transaction comes to, in the order's
     * currency, while it waits for this method's payment. Shopware's total,
     * never anything the browser sent.
     */
    public function amountFor(string $reference): ?array
    {
        $order = $this->orders->find($reference);
        if ($order === null || !Orders::mintable($order)) {
            return null;
        }
        $value = Amounts::totalPrice($order['transaction']['amount'], $order['decimals']);
        if ($value === null || !Amounts::isPositive($value)) {
            return null;
        }

        return [
            'currency' => $order['currency'],
            'value' => $value,
            'description' => 'Order ' . $order['number'],
        ];
    }

    public function onPaid(PaymentSettlement $settlement): void
    {
        $this->settlement->onPaid($settlement);
    }
}
