<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests\Fixtures;

use OpenReceive\Host;
use OpenReceive\Hosts\AfterPaid;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;
use Symfony\Component\HttpFoundation\Request;

/**
 * A host with a real ownership policy: `order-1` belongs to the browser whose
 * `shopper` cookie is `u1`. It records what `authorize` received so the tests
 * can prove the Symfony request is what reaches the hook.
 */
final class ShopHost implements Host, AfterPaid
{
    /** @var list<AuthorizeContext> */
    public static array $authorized = [];
    /** @var list<PaymentSettlement> */
    public static array $paid = [];
    /** @var list<PaymentSettlement> */
    public static array $afterPaid = [];

    public static function reset(): void
    {
        self::$authorized = [];
        self::$paid = [];
        self::$afterPaid = [];
    }

    public function authorize(AuthorizeContext $context): bool
    {
        self::$authorized[] = $context;
        if (!$context->request instanceof Request) {
            return false;
        }
        return $context->reference() === 'order-1' && $context->request->cookies->get('shopper') === 'u1';
    }

    public function amountFor(string $reference): ?array
    {
        return $reference === 'order-1'
            ? ['currency' => 'USD', 'value' => '1.00', 'description' => 'One button']
            : null;
    }

    public function onPaid(PaymentSettlement $settlement): void
    {
        self::$paid[] = $settlement;
    }

    public function afterPaid(PaymentSettlement $settlement): void
    {
        self::$afterPaid[] = $settlement;
    }
}
