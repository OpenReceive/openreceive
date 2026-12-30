<?php

declare(strict_types=1);

namespace Paymenter\Extensions\Gateways\OpenReceive\Support;

use Illuminate\Contracts\Validation\ValidationRule;
use OpenReceive\Swap\LscUri;

/**
 * The admin area's check on the swap provider code field, before Paymenter
 * saves the gateway (see WalletCodeRule for why it is a field rule). A code
 * that does not read as a swap provider code is not saved: with it the
 * engine could not be built, and every checkout would fail, Lightning too.
 * Reading the code asks nobody, so the saved code is read again on each save.
 */
final class SwapCodeRule implements ValidationRule
{
    public function validate(string $attribute, mixed $value, \Closure $fail): void
    {
        $code = is_string($value) ? trim($value) : '';
        if ($code === '') {
            // The field is optional.
            return;
        }
        try {
            LscUri::parse($code);
        } catch (\Throwable $error) {
            $fail('Nothing was saved: ' . Runtime::errorMessage(new \RuntimeException(str_replace($code, '[REDACTED]', $error->getMessage()))));
        }
    }
}
