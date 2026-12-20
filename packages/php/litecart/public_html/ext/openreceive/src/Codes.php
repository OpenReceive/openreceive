<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

/**
 * The wallet and swap codes at rest: sealed with sodium's secretbox under
 * the shop's own key (ShopFile), so the database alone never reveals them.
 * LiteCart keeps a module's settings as plain text, which is why the codes
 * are not among them. Pure, so it is tested without a shop.
 */
final class Codes
{
    private const VERSION = 'v1:';

    public static function seal(string $plain, string $shopKey): string
    {
        $nonce = random_bytes(SODIUM_CRYPTO_SECRETBOX_NONCEBYTES);
        return self::VERSION . base64_encode($nonce . sodium_crypto_secretbox($plain, $nonce, self::key($shopKey)));
    }

    /**
     * The code, or null when this key does not open it or it is not a sealed
     * value.
     */
    public static function open(string $sealed, string $shopKey): ?string
    {
        $raw = str_starts_with($sealed, self::VERSION) ? base64_decode(substr($sealed, strlen(self::VERSION)), true) : false;
        if ($shopKey === '' || !is_string($raw) || strlen($raw) <= SODIUM_CRYPTO_SECRETBOX_NONCEBYTES) {
            return null;
        }
        $plain = sodium_crypto_secretbox_open(
            substr($raw, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES),
            substr($raw, 0, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES),
            self::key($shopKey),
        );
        return is_string($plain) ? $plain : null;
    }

    private static function key(string $shopKey): string
    {
        if ($shopKey === '') {
            throw new \InvalidArgumentException('A code cannot be sealed without a key.');
        }
        return hash_hmac('sha256', 'OpenReceive LiteCart codes', $shopKey, true);
    }
}
