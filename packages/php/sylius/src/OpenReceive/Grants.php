<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\OpenReceive;

use Sylius\Component\Core\Model\OrderInterface;
use Symfony\Component\HttpFoundation\Request;

/**
 * The orders this browser may pay. A page that shows an order's checkout (the
 * pay page, the thank-you page) or the refund screen of one of its swaps
 * (those, and the order's own page) is one Sylius already let this visitor see:
 * its URL carries the order's token or its payment request's hash, or the
 * session holds the order. That page grants the order's token in the
 * session, and the checkout's own requests (under /openreceive) are
 * authorized by it. Signed-in customers need no grant for their own orders.
 */
final class Grants
{
    public const SESSION_KEY = '_openreceive_sylius_orders';

    /** The most recent orders a session keeps. */
    public const LIMIT = 20;

    public static function grant(Request $request, OrderInterface $order): void
    {
        $token = (string) $order->getTokenValue();
        if ($token === '' || !$request->hasSession()) {
            return;
        }
        $session = $request->getSession();
        $tokens = array_values(array_filter((array) $session->get(self::SESSION_KEY, []), 'is_string'));
        if (in_array($token, $tokens, true)) {
            return;
        }
        $tokens[] = $token;
        $session->set(self::SESSION_KEY, array_slice($tokens, -self::LIMIT));
    }

    public static function allows(Request $request, OrderInterface $order): bool
    {
        $token = (string) $order->getTokenValue();
        if ($token === '' || !$request->hasSession()) {
            return false;
        }
        foreach ((array) $request->getSession()->get(self::SESSION_KEY, []) as $granted) {
            if (is_string($granted) && hash_equals($granted, $token)) {
                return true;
            }
        }
        return false;
    }
}
