<?php

declare(strict_types=1);

namespace OpenReceiveThirtyBees;

/**
 * The wallet and swap codes at rest: sealed with sodium's secretbox under a
 * key derived from the shop's own secret (_COOKIE_KEY_ in
 * config/settings.inc.php), so the configuration table alone never reveals
 * them. thirty bees' own cipher follows a back office setting the merchant
 * can change, which would lock the codes out. Pure, so it is tested without
 * a shop.
 */
final class Codes
{
    private const VERSION = 'v1:';

    public static function seal(string $plain, string $shopSecret): string
    {
        $nonce = random_bytes(SODIUM_CRYPTO_SECRETBOX_NONCEBYTES);
        return self::VERSION . base64_encode($nonce . sodium_crypto_secretbox($plain, $nonce, self::key($shopSecret)));
    }

    /** The code, or null when the value was sealed under another secret or is not a sealed value. */
    public static function open(string $sealed, string $shopSecret): ?string
    {
        if (!str_starts_with($sealed, self::VERSION)) {
            return null;
        }
        $raw = base64_decode(substr($sealed, strlen(self::VERSION)), true);
        if (!is_string($raw) || strlen($raw) <= SODIUM_CRYPTO_SECRETBOX_NONCEBYTES) {
            return null;
        }
        $plain = sodium_crypto_secretbox_open(
            substr($raw, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES),
            substr($raw, 0, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES),
            self::key($shopSecret),
        );
        return is_string($plain) ? $plain : null;
    }

    private static function key(string $shopSecret): string
    {
        if ($shopSecret === '') {
            throw new \RuntimeException('This shop has no _COOKIE_KEY_ in config/settings.inc.php, so OpenReceive cannot keep its codes encrypted.');
        }
        return hash_hmac('sha256', 'OpenReceive thirty bees codes', $shopSecret, true);
    }
}
