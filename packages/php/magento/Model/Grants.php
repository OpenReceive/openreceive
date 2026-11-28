<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model;

/**
 * The orders a browser may pay, as its Magento session keeps them once it
 * opened their pay page: order entity ids, newest last, at most MAX. The
 * session lives on the server, so a visitor cannot add an order to it.
 */
class Grants
{
    public const MAX = 20;

    /** The checkout session's key for the list. */
    public const SESSION_KEY = 'openreceive_orders';

    /**
     * The order ids in a stored list; anything else is dropped.
     *
     * @param mixed $value
     * @return list<int>
     */
    public static function parse(mixed $value): array
    {
        $ids = [];
        foreach (is_array($value) ? $value : [] as $id) {
            if (is_int($id) && $id > 0) {
                $ids[] = $id;
            }
        }
        return array_values(array_unique($ids));
    }

    /**
     * The list with an order added, newest last.
     *
     * @param mixed $value
     * @param int $orderId
     * @return list<int>
     */
    public static function add(mixed $value, int $orderId): array
    {
        $ids = array_values(array_filter(self::parse($value), static fn (int $id): bool => $id !== $orderId));
        $ids[] = $orderId;
        return array_slice($ids, -self::MAX);
    }

    /**
     * Whether the list lets this browser pay the order.
     *
     * @param mixed $value
     * @param int $orderId
     * @return bool
     */
    public static function allows(mixed $value, int $orderId): bool
    {
        return $orderId > 0 && in_array($orderId, self::parse($value), true);
    }

    /**
     * The checkout's X-CSRF-Token against the session's form key, in constant time.
     *
     * @param string $expected
     * @param mixed $sent
     * @return bool
     */
    public static function tokenMatches(string $expected, mixed $sent): bool
    {
        return strlen($expected) >= 16 && is_string($sent) && hash_equals($expected, $sent);
    }
}
