<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Gateway\Validator;

use Magento\Payment\Gateway\Validator\AbstractValidator;
use Magento\Payment\Gateway\Validator\ResultInterface;
use Magento\Payment\Gateway\Validator\ResultInterfaceFactory;
use OpenReceive\Payment\Model\Runtime;

/**
 * Checkout offers the method only once a receive-only wallet code is saved.
 */
class WalletConfigured extends AbstractValidator
{
    /** @var Runtime */
    private Runtime $runtime;

    /**
     * @param ResultInterfaceFactory $resultFactory
     * @param Runtime $runtime
     */
    public function __construct(ResultInterfaceFactory $resultFactory, Runtime $runtime)
    {
        parent::__construct($resultFactory);
        $this->runtime = $runtime;
    }

    /**
     * Valid while a wallet code is saved and readable.
     *
     * @param array<string, mixed> $validationSubject
     * @return ResultInterface
     */
    public function validate(array $validationSubject): ResultInterface
    {
        return $this->createResult($this->runtime->ready());
    }
}
