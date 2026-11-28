<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model;

/**
 * The token in an order's pay page link (/openreceive/pay?order=<id>&token=…).
 * It is an HMAC of the order's entity id and its protect code, Magento's own
 * random per-order secret (the one guest order lookup relies on), keyed with
 * the install's crypt key. Anyone holding the link may pay the order, as with
 * a guest's order lookup; nobody can make a link for another order.
 */
class PayToken
{
    /**
     * The token for an order.
     *
     * @param int $orderId
     * @param string $protectCode
     * @param string $key
     * @return string
     */
    public static function make(int $orderId, string $protectCode, string $key): string
    {
        if ($orderId <= 0 || $protectCode === '' || $key === '') {
            throw new \InvalidArgumentException('A pay token needs an order id, its protect code and the crypt key.');
        }
        return hash_hmac('sha256', 'openreceive-pay|' . $orderId . '|' . $protectCode, $key);
    }

    /**
     * Whether a token a browser sent is the order's, in constant time.
     *
     * @param int $orderId
     * @param string $protectCode
     * @param string $key
     * @param mixed $sent
     * @return bool
     */
    public static function matches(int $orderId, string $protectCode, string $key, mixed $sent): bool
    {
        if (!is_string($sent) || !preg_match('/\A[0-9a-f]{64}\z/', $sent) || $orderId <= 0 || $protectCode === '' || $key === '') {
            return false;
        }
        return hash_equals(self::make($orderId, $protectCode, $key), $sent);
    }

    /**
     * The newest of Magento's crypt keys (app/etc/env.php crypt/key holds one per line after a key rotation).
     *
     * @param string $cryptKey
     * @return string
     */
    public static function newestKey(string $cryptKey): string
    {
        $keys = preg_split('/\s+/', trim($cryptKey)) ?: [];
        return (string) end($keys);
    }
}
