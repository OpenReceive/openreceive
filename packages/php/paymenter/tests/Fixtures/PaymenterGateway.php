<?php

declare(strict_types=1);

// A stand-in for the class every Paymenter gateway extends, so the tests can
// load the extension's own class and read its settings form.

namespace App\Classes\Extension;

if (!class_exists(Gateway::class, false)) {
    class Gateway
    {
        /** @param array<string, mixed> $config */
        public function __construct(public array $config = [])
        {
        }

        public function config(string $key): mixed
        {
            return $this->config[$key] ?? null;
        }
    }
}
