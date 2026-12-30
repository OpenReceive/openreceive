<?php

declare(strict_types=1);

namespace Paymenter\Extensions\Gateways\OpenReceive\Support;

use Illuminate\Contracts\Validation\ValidationRule;

/**
 * The admin area's check on the wallet code field. Paymenter gives a gateway
 * no way to refuse a save once it has begun: its `updated` hook runs after the
 * settings are written and its failures are only reported. A field's
 * validation runs before the save, so the check is here.
 *
 * The rule is the other shop modules' rule and openreceive:configure's: a code
 * that was just entered is saved only after the wallet answered as
 * receive-only, and a wallet that could not be asked is not a reason to save
 * it unchecked. The code that is already saved is not asked about again, so
 * the gateway's other settings save while the wallet's relay is down.
 */
final class WalletCodeRule implements ValidationRule
{
    /**
     * @param (\Closure(): string)|null $saved the wallet code saved now, '' when there is none
     * @param (\Closure(string): void)|null $check throws unless the wallet answers as receive-only
     */
    public function __construct(private readonly ?\Closure $saved = null, private readonly ?\Closure $check = null)
    {
    }

    public function validate(string $attribute, mixed $value, \Closure $fail): void
    {
        $code = is_string($value) ? trim($value) : '';
        if ($code === '') {
            // The field is required: Paymenter says so itself.
            return;
        }
        try {
            $saved = $this->saved === null ? Runtime::environment()['NWC_URI'] : ($this->saved)();
            if ($code === $saved) {
                return;
            }
            $this->check === null ? Runtime::checkWalletCode($code) : ($this->check)($code);
        } catch (\Throwable $error) {
            // The typed code first, whole: it is not a saved code yet, and need not look like one.
            $fail('Nothing was saved: ' . Runtime::errorMessage(new \RuntimeException(str_replace($code, '[REDACTED]', $error->getMessage()))));
        }
    }
}
