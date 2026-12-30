<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests\Fixtures;

use OpenReceive\Symfony\RuntimeSettings;

/** Codes and currencies from "the shop's own data", as a plugin keeps them in its admin settings. */
final class ShopSettings implements RuntimeSettings
{
    /** @var list<string> what the shop's own data adds; a test changes it to stand for a save made since */
    public static array $currencies = ['eur'];

    /** A well-formed code that names no wallet: the tests never reach a relay with it. */
    public static function code(): string
    {
        return 'nostr+walletconnect://' . str_repeat('c', 64) . '?relay=wss://relay.example&secret=' . str_repeat('d', 64);
    }

    public function environment(array $env): array
    {
        return ['NWC_URI' => self::code()] + $env;
    }

    public function priceCurrencies(array $configured): array
    {
        return [...$configured, ...self::$currencies];
    }
}
