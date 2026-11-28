<?php

namespace App\OpenReceive;

use App\Controller\ShopController;
use Doctrine\DBAL\Connection;
use OpenReceive\Host as OpenReceiveHost;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;
use Symfony\Component\HttpFoundation\Request;

/** The three hooks: the only bridge between OpenReceive and this shop's orders. */
final class Host implements OpenReceiveHost
{
    public function __construct(private readonly Connection $db)
    {
    }

    /** Only the browser that placed the order may pay for it. */
    public function authorize(AuthorizeContext $context): bool
    {
        if (!$context->request instanceof Request) {
            return false;
        }
        $visitor = $this->db->fetchOne('SELECT visitor FROM orders WHERE id = ?', [$context->reference()]);
        return is_string($visitor) && $visitor === $context->request->cookies->get(ShopController::VISITOR_COOKIE);
    }

    /** The price comes from the order row, never from the request. */
    public function amountFor(string $reference): ?array
    {
        $order = $this->db->fetchAssociative("SELECT amount, currency, product_name FROM orders WHERE id = ? AND state = 'awaiting_payment'", [$reference]);
        return $order === false ? null : [
            'currency' => $order['currency'],
            'value' => $order['amount'],
            'description' => $order['product_name'],
        ];
    }

    /** Runs once, inside the settlement transaction: a guarded transition on the order row. */
    public function onPaid(PaymentSettlement $settlement): void
    {
        $settlement->connection?->execute(
            "UPDATE orders SET state = 'paid', paid_at = ? WHERE id = ? AND state = 'awaiting_payment'",
            [$settlement->paidAt, $settlement->reference],
        );
    }
}
