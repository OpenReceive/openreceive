<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Gateway\Validator;

use Magento\Payment\Gateway\Validator\AbstractValidator;
use Magento\Payment\Gateway\Validator\ResultInterface;
use OpenReceive\Payment\Model\Runtime;

/**
 * Checkout offers the method only in a currency the price feeds quote: in
 * any other, OpenReceive could not price the order. Magento's payment
 * adapter asks this validator from canUseForCurrency(). No network call.
 */
class QuotedCurrency extends AbstractValidator
{
    /**
     * Valid for a currency the price feeds quote.
     *
     * @param array<string, mixed> $validationSubject
     * @return ResultInterface
     */
    public function validate(array $validationSubject): ResultInterface
    {
        return $this->createResult(Runtime::quoted((string) ($validationSubject['currency'] ?? '')));
    }
}
