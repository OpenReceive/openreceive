<?php

/**
 * The read-only swap service check, PHP engine: the twin of swap-service.mjs.
 * Asks the provider in LSC_URI_PRIMARY (and LSC_URI_BACKUP) for its signed coin
 * list and one price, through the production FixedFloatProvider. It never
 * creates an order. Skips clearly when no LSC code is set;
 * OPENRECEIVE_LIVE_REQUIRED=1 turns the skip into a failure (the release gate).
 * The codes are never printed.
 */

declare(strict_types=1);

$root = dirname(__DIR__, 2);
$autoload = "{$root}/packages/php/openreceive/vendor/autoload.php";
$required = getenv('OPENRECEIVE_LIVE_REQUIRED') === '1';
if (!is_file($autoload)) {
    if ($required) {
        fwrite(STDERR, "PHP engine dependencies are not installed (composer install in packages/php/openreceive), and OPENRECEIVE_LIVE_REQUIRED=1: the PHP swap service check did not run.\n");
        exit(1);
    }
    echo "PHP engine dependencies are not installed (composer install in packages/php/openreceive); skipping the PHP swap service check.\n";
    exit(0);
}
require $autoload;

use OpenReceive\Swap\LscUri;
use OpenReceive\Swap\Swap;

const LSC_NAMES = ['LSC_URI_PRIMARY', 'LSC_URI_BACKUP'];
// 100,000 sats: above every listed coin's minimum when this was written.
const PRICE_FOR_MSATS = 100_000_000;
// A price the provider declined for the amount or the pair is still an answer.
const ANSWERED_WITHOUT_A_PRICE = ['amount_too_small', 'amount_too_large', 'pair_temporarily_unavailable'];

// The same .env reading as php-smoke.php: `export NAME=value` and quoted values.
$env = [];
foreach (LSC_NAMES as $name) {
    if (getenv($name) !== false) {
        $env[$name] = (string) getenv($name);
    }
}
$dotenv = "{$root}/.env";
if (is_file($dotenv)) {
    foreach (file($dotenv, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: [] as $line) {
        $entry = preg_replace('/^export\s+/', '', trim($line)) ?? '';
        [$name, $value] = array_pad(explode('=', $entry, 2), 2, '');
        if (!in_array($name, LSC_NAMES, true) || isset($env[$name])) {
            continue;
        }
        $value = trim($value);
        if (strlen($value) >= 2 && (($value[0] === '"' && str_ends_with($value, '"')) || ($value[0] === "'" && str_ends_with($value, "'")))) {
            $value = substr($value, 1, -1);
        }
        $env[$name] = $value;
    }
}

$connections = [];
$redact = static function (string $text) use (&$connections): string {
    foreach ($connections as $connection) {
        $text = str_replace([$connection['secret'], $connection['key']], '[REDACTED]', $text);
    }
    return preg_replace('/lightning\+swapconnect:\/\/[^\s"\'`<>]+/', '[REDACTED]', $text) ?? '[REDACTED]';
};

try {
    $connections = LscUri::readEnvironment($env);
    if ($connections === []) {
        if ($required) {
            fwrite(STDERR, "LSC_URI_PRIMARY is not set, and OPENRECEIVE_LIVE_REQUIRED=1: the PHP swap service check did not run.\n");
            exit(1);
        }
        echo "LSC_URI_PRIMARY is not set; skipping the PHP swap service check.\n";
        exit(0);
    }

    $providers = Swap::providersFromConnections($connections);
    $count = count($providers);
    echo "PHP swap service check (read-only: the coin list and one price; no order is made).\n";
    foreach ($providers as $index => $provider) {
        $number = $index + 1;
        $assets = $provider->supportedPayInAssets();
        sort($assets);
        if ($assets === []) {
            throw new \RuntimeException("Swap provider {$number} listed no coins.");
        }
        $asset = in_array('USDT_TRON', $assets, true) ? 'USDT_TRON' : $assets[0];
        $quote = $provider->quote($asset, PRICE_FOR_MSATS);
        $reason = (string) ($quote['unavailable_reason'] ?? '');
        if (($quote['available'] ?? false) !== true && !in_array($reason, ANSWERED_WITHOUT_A_PRICE, true)) {
            throw new \RuntimeException("Swap provider {$number} gave no price for {$asset}: {$reason}.");
        }
        $price = ($quote['available'] ?? false) === true ? 'available' : "not available ({$reason})";
        echo "Swap provider {$number} of {$count}: " . count($assets) . " coins listed; price read for {$asset}: {$price}.\n";
    }
    echo "Swap service answered the PHP engine: {$count} provider(s), no order made.\n";
    exit(0);
} catch (\Throwable $e) {
    fwrite(STDERR, $redact($e->getMessage()) . "\n");
    exit(1);
}
