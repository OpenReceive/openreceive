<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

/**
 * Where a paid customer continues. Shopware hands the payment handler a
 * return URL, its own /payment/finalize-transaction with a signed payment
 * token, which leads to the order's finish page. The pay page carries it
 * along, and follows it only while it points at this shop and the token
 * has not expired (Shopware sends an expired token to the error page, which
 * would tell a customer who paid that the payment failed). Otherwise the
 * customer continues to the order's own page.
 */
final class ReturnUrl
{
    /**
     * A token this close to its expiry is not worth following.
     */
    public const MARGIN_SECONDS = 30;

    public static function accept(mixed $url, string $storefrontUrl, int $now): ?string
    {
        if (!is_string($url) || $url === '' || strlen($url) > 4096 || $storefrontUrl === '') {
            return null;
        }
        $parts = parse_url($url);
        $shop = parse_url($storefrontUrl);
        if (!is_array($parts) || !is_array($shop)) {
            return null;
        }
        if (!in_array($parts['scheme'] ?? '', ['http', 'https'], true)
            || $parts['scheme'] !== ($shop['scheme'] ?? '')
            || strtolower($parts['host'] ?? '') !== strtolower($shop['host'] ?? '')
            || ($parts['port'] ?? null) !== ($shop['port'] ?? null)
            || isset($parts['user'])
            || !str_ends_with($parts['path'] ?? '', '/payment/finalize-transaction')) {
            return null;
        }
        parse_str($parts['query'] ?? '', $query);
        $token = $query['_sw_payment_token'] ?? null;
        if (!is_string($token)) {
            return null;
        }
        $expires = self::expiry($token);

        return $expires !== null && $expires > $now + self::MARGIN_SECONDS ? $url : null;
    }

    /**
     * The `exp` claim of Shopware's payment token (a JWT); its signature is Shopware's to check.
     */
    public static function expiry(string $jwt): ?int
    {
        $segments = explode('.', $jwt);
        if (count($segments) !== 3) {
            return null;
        }
        $payload = base64_decode(strtr($segments[1], '-_', '+/'), true);
        $claims = is_string($payload) ? json_decode($payload, true) : null;
        $exp = is_array($claims) ? ($claims['exp'] ?? null) : null;
        if (is_float($exp)) {
            $exp = (int) $exp;
        }

        return is_int($exp) ? $exp : null;
    }
}
