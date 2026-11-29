<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

use Symfony\Component\HttpFoundation\Request;

/**
 * The orders this browser may pay. The pay page is opened with the order's
 * deep-link code (the secret Shopware puts in the order's own links and
 * mails); showing it grants the order to the session, and the checkout's
 * own requests under /openreceive are authorized by that grant. A signed-in
 * customer needs no grant for their own orders.
 */
final class Grants
{
    public const SESSION_KEY = '_openreceive_orders';

    /**
     * The most recent orders a session keeps.
     */
    public const LIMIT = 20;

    public static function grant(Request $request, string $orderId): void
    {
        if (!$request->hasSession()) {
            return;
        }
        $session = $request->getSession();
        $orders = self::granted($session->get(self::SESSION_KEY, []));
        if (in_array($orderId, $orders, true)) {
            return;
        }
        $orders[] = $orderId;
        $session->set(self::SESSION_KEY, array_slice($orders, -self::LIMIT));
    }

    public static function allows(Request $request, string $orderId): bool
    {
        if (!$request->hasSession()) {
            return false;
        }
        foreach (self::granted($request->getSession()->get(self::SESSION_KEY, [])) as $granted) {
            if (hash_equals($granted, $orderId)) {
                return true;
            }
        }

        return false;
    }

    /**
     * @return list<string>
     */
    private static function granted(mixed $stored): array
    {
        return array_values(array_filter(is_array($stored) ? $stored : [], 'is_string'));
    }
}
