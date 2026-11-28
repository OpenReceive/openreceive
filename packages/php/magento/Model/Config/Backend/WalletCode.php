<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model\Config\Backend;

use Magento\Config\Model\Config\Backend\Encrypted;
use Magento\Framework\App\Cache\TypeListInterface;
use Magento\Framework\App\Config\ScopeConfigInterface;
use Magento\Framework\Data\Collection\AbstractDb;
use Magento\Framework\Encryption\EncryptorInterface;
use Magento\Framework\Exception\LocalizedException;
use Magento\Framework\Model\Context;
use Magento\Framework\Model\ResourceModel\AbstractResource;
use Magento\Framework\Registry;
use OpenReceive\Magento\Vendor\OpenReceive\Nwc\Errors;
use OpenReceive\Payment\Model\Runtime;

/**
 * The receive-only NWC code, stored encrypted like any of Magento's secrets,
 * and only after the wallet behind it answered as receive-only. A code that
 * fails the check is not saved, and the settings page says why.
 */
class WalletCode extends Encrypted
{
    /** @var Runtime */
    private Runtime $runtime;

    /**
     * @param Context $context
     * @param Registry $registry
     * @param ScopeConfigInterface $config
     * @param TypeListInterface $cacheTypeList
     * @param EncryptorInterface $encryptor
     * @param Runtime $runtime
     * @param AbstractResource|null $resource
     * @param AbstractDb|null $resourceCollection
     * @param array<string, mixed> $data
     */
    public function __construct(
        Context $context,
        Registry $registry,
        ScopeConfigInterface $config,
        TypeListInterface $cacheTypeList,
        EncryptorInterface $encryptor,
        Runtime $runtime,
        ?AbstractResource $resource = null,
        ?AbstractDb $resourceCollection = null,
        array $data = []
    ) {
        parent::__construct($context, $registry, $config, $cacheTypeList, $encryptor, $resource, $resourceCollection, $data);
        $this->runtime = $runtime;
    }

    /**
     * Checks a new code against its wallet, then encrypts it.
     *
     * @return void
     * @throws LocalizedException
     */
    public function beforeSave()
    {
        $value = trim((string) $this->getValue());
        if ($value !== '' && !preg_match('/^\*+$/', $value)) {
            try {
                $this->runtime->proveReceiveOnly($value);
            } catch (\Throwable $error) {
                $message = Errors::redactErrorText(str_replace($value, '[REDACTED]', $error->getMessage()));
                throw new LocalizedException(__('The receive-only NWC code was not saved: %1', $message));
            }
            $this->setValue($value);
        }
        parent::beforeSave();
    }
}
