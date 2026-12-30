<?php
declare(strict_types=1);
namespace OpenReceive\WP;
defined('ABSPATH') || exit;

final class Secrets
{
    public const FIELDS = ['nwc_uri' => 'NWC_URI', 'lsc_uri_primary' => 'LSC_URI_PRIMARY', 'lsc_uri_backup' => 'LSC_URI_BACKUP'];

    private static function key(): string
    {
        return hash_hkdf('sha256', AUTH_KEY . SECURE_AUTH_KEY, SODIUM_CRYPTO_SECRETBOX_KEYBYTES, 'openreceive-settings-v1');
    }

    public static function encrypt(string $value): string
    {
        if ($value === '') { return ''; }
        $nonce = random_bytes(SODIUM_CRYPTO_SECRETBOX_NONCEBYTES);
        return base64_encode($nonce . sodium_crypto_secretbox($value, $nonce, self::key()));
    }

    public static function decrypt(string $value): string
    {
        if ($value === '') { return ''; }
        $raw = base64_decode($value, true);
        if ($raw === false || strlen($raw) < SODIUM_CRYPTO_SECRETBOX_NONCEBYTES + SODIUM_CRYPTO_SECRETBOX_MACBYTES) {
            throw new \RuntimeException('Re-enter the OpenReceive credentials.');
        }
        $plain = sodium_crypto_secretbox_open(substr($raw, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES), substr($raw, 0, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES), self::key());
        if ($plain === false) { throw new \RuntimeException('OpenReceive credentials cannot be decrypted; re-enter them after changing WordPress keys.'); }
        return $plain;
    }

    /**
     * The codes this site can use. A saved code that can no longer be
     * decrypted (the keys in wp-config.php changed since it was saved, or the
     * saved value was damaged) is no code: it reads as '', and unreadable()
     * names it, so every caller treats the site as not configured instead of
     * failing, and the owner can enter the code again.
     */
    public static function environment(?array $settings = null): array
    {
        $settings ??= get_option('woocommerce_openreceive_settings', []);
        $env = [];
        foreach (self::FIELDS as $field => $name) {
            $constant = 'OPENRECEIVE_' . $name;
            if (defined($constant)) { $env[$name] = (string) constant($constant); continue; }
            try { $env[$name] = self::decrypt((string) ($settings[$field] ?? '')); } catch (\RuntimeException) { $env[$name] = ''; }
        }
        $env['OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC'] = defined('OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC')
            ? self::spendOverride(constant('OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC')) : (($settings['allow_spend'] ?? 'no') === 'yes' ? '1' : '0');
        return $env;
    }

    /**
     * The wp-config.php constant, as the engine reads the variable of the
     * same name: true and false become 1 and 0, and text is handed over as
     * it is, because the engine takes only 1, true and yes for yes. A plain
     * truth test would read define(…, 'false') or 'no' as yes.
     */
    public static function spendOverride(mixed $constant): string
    {
        if (is_bool($constant)) { return $constant ? '1' : '0'; }
        return is_int($constant) || is_string($constant) ? trim((string) $constant) : '0';
    }

    /**
     * The saved codes that can no longer be decrypted, by variable name
     * ("NWC_URI"). A code set in wp-config.php is never one of them.
     *
     * @return list<string>
     */
    public static function unreadable(?array $settings = null): array
    {
        $settings ??= get_option('woocommerce_openreceive_settings', []);
        $names = [];
        foreach (self::FIELDS as $field => $name) {
            if (defined('OPENRECEIVE_' . $name)) { continue; }
            try { self::decrypt((string) ($settings[$field] ?? '')); } catch (\RuntimeException) { $names[] = $name; }
        }
        return $names;
    }

    /**
     * What Doctor, the log and a failed save say about unreadable(): plain
     * text, and never a code or key material.
     *
     * @param list<string> $names
     */
    public static function unreadableMessage(array $names): string
    {
        return 'The saved ' . implode(' and ', $names) . (count($names) === 1 ? ' code' : ' codes') . ' can no longer be read: this site\'s WordPress keys (the salts in wp-config.php) changed after ' . (count($names) === 1 ? 'it was' : 'they were') . ' saved. Enter ' . (count($names) === 1 ? 'the code' : 'each code') . ' again in the OpenReceive settings and save, or run wp openreceive configure.';
    }
}
