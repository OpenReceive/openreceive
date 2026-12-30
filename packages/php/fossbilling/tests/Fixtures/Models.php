<?php

declare(strict_types=1);

// FOSSBilling's invoice and transaction models do not exist in a source
// checkout; these stand in for them, only when the real ones are not loaded.
// Only the columns and constants the module reads are here.

if (!class_exists('Model_Invoice')) {
    class Model_Invoice
    {
        public const STATUS_UNPAID = 'unpaid';

        public int $id = 0;

        public string $hash = '';

        public ?int $nr = null;

        public string $serie = '';

        public string $status = '';

        public string $currency = '';

        public int $client_id = 0;

        public ?int $gateway_id = null;

        public int $approved = 1;
    }
}

if (!class_exists('Model_Transaction')) {
    class Model_Transaction
    {
        public const STATUS_PROCESSED = 'processed';
    }
}

if (!class_exists('Payment_Transaction')) {
    class Payment_Transaction
    {
        public const TXTYPE_PAYMENT = 'payment';
    }
}
