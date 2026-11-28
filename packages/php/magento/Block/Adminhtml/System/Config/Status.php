<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Block\Adminhtml\System\Config;

use Magento\Backend\Block\Template\Context;
use Magento\Config\Block\System\Config\Form\Field;
use Magento\Framework\Data\Form\Element\AbstractElement;
use OpenReceive\Payment\Model\CronStatus;
use OpenReceive\Payment\Model\Requirements;
use OpenReceive\Payment\Model\Runtime;

/**
 * The settings page's status line: each code as set or unset (never its
 * value), whether Magento's cron runs the reconcile job, and the command
 * that checks everything.
 */
class Status extends Field
{
    /** @var Runtime */
    private Runtime $runtime;

    /**
     * @param Context $context
     * @param Runtime $runtime
     * @param array<string, mixed> $data
     */
    public function __construct(Context $context, Runtime $runtime, array $data = [])
    {
        parent::__construct($context, $data);
        $this->runtime = $runtime;
    }

    /**
     * The status, as escaped text lines.
     *
     * @param AbstractElement $element
     * @return string
     */
    protected function _getElementHtml(AbstractElement $element)
    {
        $lines = [];
        $missing = Requirements::missing();
        if ($missing !== []) {
            $lines[] = __('PHP is missing %1. The web server\'s PHP and the command-line PHP both need them.', implode(', ', $missing));
        }
        try {
            $codes = $this->runtime->codes();
            $set = static fn (string $code) => $code === '' ? __('not set') : __('set');
            $lines[] = __('Receive-only NWC code: %1. Swap provider code: %2.', $set($codes['nwc_uri']), $set($codes['lsc_uri_primary']));
            if ($codes['nwc_uri'] !== '') {
                $cron = CronStatus::warning($this->runtime->lastCronRun(), time());
                if ($cron !== null) {
                    $lines[] = $cron;
                }
            }
        } catch (\Throwable $error) {
            $lines[] = $this->runtime->errorMessage($error);
        }
        $lines[] = __('Check everything with: bin/magento openreceive:doctor');
        return implode('<br>', array_map(fn ($line): string => $this->escapeHtml((string) $line), $lines));
    }

    /**
     * The status has no scope of its own.
     *
     * @param AbstractElement $element
     * @return string
     */
    protected function _renderScopeLabel(AbstractElement $element)
    {
        return '';
    }
}
