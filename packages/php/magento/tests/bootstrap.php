<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

// The module's pure classes and the prefixed engine (composer install writes
// it to vendor-prefixed/ with Strauss), without Magento. The classes that
// implement Magento's interfaces run in the Docker end-to-end run
// (tests/e2e/run.sh).
require dirname(__DIR__) . '/vendor/autoload.php';
require dirname(__DIR__) . '/vendor-prefixed/autoload.php';
