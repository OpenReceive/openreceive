<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model\Config\Backend;

use Magento\Config\Model\Config\Backend\Encrypted;
use Magento\Framework\Exception\LocalizedException;
use OpenReceive\Payment\Model\Runtime;

/**
 * The swap provider code, stored encrypted like any of Magento's secrets,
 * and only when it is a lightning+swapconnect:// code. The engine does not
 * start on a swap code it cannot read, so one that is not a swap provider
 * code is not saved, and the settings page says why.
 */
class SwapCode extends Encrypted
{
    /**
     * Checks a new code's shape, then encrypts it.
     *
     * @return void
     * @throws LocalizedException
     */
    public function beforeSave()
    {
        $value = trim((string) $this->getValue());
        if ($value !== '' && !preg_match('/^\*+$/', $value)) {
            try {
                $value = Runtime::swapCode($value);
            } catch (\InvalidArgumentException $error) {
                throw new LocalizedException(__('The swap provider code was not saved: %1', $error->getMessage()));
            }
            $this->setValue($value);
        }
        parent::beforeSave();
    }
}
