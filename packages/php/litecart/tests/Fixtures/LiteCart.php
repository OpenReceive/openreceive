<?php

declare(strict_types=1);

// Stand-ins for the LiteCart classes the settings page asks: the signed-in
// backend user, the form token, the security setting and the notices. The
// names and shapes are LiteCart 2.7's.

if (!class_exists('user', false)) {
    final class user
    {
        /** @var array<string, mixed>|null as LiteCart keeps it in the session */
        public static $data;
    }
}

if (!class_exists('session', false)) {
    final class session
    {
        public static string $token = 'the-session-token';

        public static function is_valid_csrf_token(mixed $submitted): bool
        {
            return is_string($submitted) && hash_equals(self::$token, $submitted);
        }
    }
}

if (!class_exists('settings', false)) {
    final class settings
    {
        /** @var array<string, string> */
        public static array $values = [];

        public static function get(string $key): string
        {
            return self::$values[$key] ?? '';
        }
    }
}

if (!class_exists('notices', false)) {
    final class notices
    {
        /** @var list<array{0: string, 1: string}> */
        public static array $added = [];

        public static function add(string $type, string $message): void
        {
            self::$added[] = [$type, $message];
        }
    }
}

if (!defined('WS_DIR_APP')) {
    // Where the shop lives on its own address, as LiteCart defines it.
    define('WS_DIR_APP', '/shop/');
}

if (!class_exists('document', false)) {
    final class document
    {
        /**
         * A page's address on the shop, as LiteCart builds it.
         *
         * @param array<string, int|string> $params
         */
        public static function ilink(string $page, array $params = []): string
        {
            return 'https://shop.example' . WS_DIR_APP . $page . ($params === [] ? '' : '?' . http_build_query($params));
        }
    }
}
