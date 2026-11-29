<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

/**
 * The wallet and swap codes at rest. Shopware's system configuration stores
 * values as plain JSON, so the plugin seals each code with sodium's
 * secretbox under a key derived from the shop's APP_SECRET: the
 * system_config row alone, a database dump or an admin API read of the
 * setting never reveals a code.
 */
final class Codes
{
    public const PREFIX = 'openreceive:v1:';

    public static function seal(string $plain, string $appSecret): string
    {
        $nonce = random_bytes(SODIUM_CRYPTO_SECRETBOX_NONCEBYTES);

        return self::PREFIX . base64_encode($nonce . sodium_crypto_secretbox($plain, $nonce, self::key($appSecret)));
    }

    public static function isSealed(string $value): bool
    {
        return str_starts_with($value, self::PREFIX);
    }

    /**
     * The code, or null when the value was sealed under another APP_SECRET or is not a sealed value.
     */
    public static function open(string $sealed, string $appSecret): ?string
    {
        if (!self::isSealed($sealed)) {
            return null;
        }
        $raw = base64_decode(substr($sealed, strlen(self::PREFIX)), true);
        if (!is_string($raw) || strlen($raw) <= SODIUM_CRYPTO_SECRETBOX_NONCEBYTES) {
            return null;
        }
        $plain = sodium_crypto_secretbox_open(
            substr($raw, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES),
            substr($raw, 0, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES),
            self::key($appSecret),
        );

        return is_string($plain) ? $plain : null;
    }

    private static function key(string $appSecret): string
    {
        if (trim($appSecret) === '') {
            throw new \RuntimeException('This shop has no APP_SECRET, so OpenReceive cannot keep its codes encrypted.');
        }

        return hash_hmac('sha256', 'OpenReceive Shopware codes', $appSecret, true);
    }
}
