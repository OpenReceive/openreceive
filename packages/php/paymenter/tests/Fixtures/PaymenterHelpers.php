<?php

declare(strict_types=1);

// A stand-in for Paymenter's helper that records a payment on an invoice,
// with Paymenter 1.5's parameter names. It keeps what it was asked to record.

namespace App\Helpers;

if (!class_exists(ExtensionHelper::class, false)) {
    final class ExtensionHelper
    {
        /** @var list<array{invoice: mixed, gateway: mixed, amount: mixed, transactionId: mixed}> */
        public static array $payments = [];

        public static function addPayment(mixed $invoice, mixed $gateway, mixed $amount, mixed $fee = null, mixed $transactionId = null): void
        {
            self::$payments[] = ['invoice' => $invoice, 'gateway' => $gateway, 'amount' => $amount, 'transactionId' => $transactionId];
        }
    }
}
