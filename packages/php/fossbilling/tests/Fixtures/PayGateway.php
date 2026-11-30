<?php

declare(strict_types=1);

// FOSSBilling's gateway row does not exist in a source checkout; this stands
// in for it, only when the real one is not loaded.

if (!class_exists('Model_PayGateway')) {
    class Model_PayGateway
    {
        public int $enabled = 1;

        public ?string $config = null;

        public ?string $accepted_currencies = null;
    }
}
