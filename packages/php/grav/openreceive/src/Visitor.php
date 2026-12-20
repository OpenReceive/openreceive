<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

use Grav\Common\Grav;

/**
 * Who is asking. A buyer needs no account: the first order puts a random
 * value in a cookie of the plugin's own, because Grav's session ends after
 * half an hour by default and a purchase (or a swap's refund) must not.
 * Somebody signed in to the site also has their orders on every device.
 */
final class Visitor
{
    private const COOKIE = 'openreceive_browser';

    /** Browsers keep no cookie longer than this. */
    private const SECONDS = 400 * 86400;

    private static ?string $new = null;

    /** The cookie's hash, as the orders table keeps it; '' for a browser that has none. */
    public static function browser(): string
    {
        $value = self::$new ?? ($_COOKIE[self::COOKIE] ?? '');
        return is_string($value) && preg_match('/\A[0-9a-f]{64}\z/', $value) === 1 ? hash('sha256', $value) : '';
    }

    /** The same, giving a browser that has no cookie one, and renewing the one it has. */
    public static function remembered(): string
    {
        $browser = self::browser();
        if ($browser === '') {
            self::$new = bin2hex(random_bytes(32));
        }
        $uri = Grav::instance()['uri'];
        setcookie(self::COOKIE, self::$new ?? (string) $_COOKIE[self::COOKIE], [
            'expires' => time() + self::SECONDS,
            'path' => rtrim($uri->rootUrl(false), '/') . '/',
            'secure' => $uri->scheme(true) === 'https',
            'httponly' => true,
            'samesite' => 'Lax',
        ]);
        return self::browser();
    }

    /** The account signed in to the site, or null. */
    public static function username(): ?string
    {
        $user = Grav::instance()['user'] ?? null;
        return $user !== null && ($user->authenticated ?? false) === true && (string) $user->username !== '' ? (string) $user->username : null;
    }
}
