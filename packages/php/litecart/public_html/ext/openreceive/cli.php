<?php

/**
 * OpenReceive's command line for LiteCart, which has none of its own. Run it
 * in the shop's folder, as the web server's user:
 *
 *   php ext/openreceive/cli.php doctor
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
if (PHP_VERSION_ID < 80200) {
    fwrite(STDERR, 'OpenReceive needs PHP 8.2 or later on the command line; this is PHP ' . PHP_VERSION . ".\n");
    exit(1);
}

require_once __DIR__ . '/autoload.php';

exit((new \OpenReceiveLiteCart\Commands\Cli())->run(array_slice($argv, 1)));
