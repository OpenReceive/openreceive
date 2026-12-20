<?php

// Loads the module's classes, if this server's PHP can read them. Like every
// file LiteCart loads itself, this one keeps to syntax any PHP version reads.

  if (!function_exists('openreceive_missing')) {

    if (PHP_VERSION_ID >= 80200) {
      require_once __DIR__ . '/autoload.php';
    }

  // What the module needs that this server does not have; empty when it can run
    function openreceive_missing() {
      if (PHP_VERSION_ID < 80200) return ['PHP 8.2 or later'];
      return \OpenReceiveLiteCart\Requirements::missing();
    }
  }
