<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model\Ui;

use Magento\Checkout\Model\ConfigProviderInterface;
use Magento\Framework\UrlInterface;
use OpenReceive\Payment\Model\Runtime;

/**
 * What checkout's payment step needs: where to go after placing the order, and one line about the method.
 */
class ConfigProvider implements ConfigProviderInterface
{
    /** @var UrlInterface */
    private UrlInterface $url;

    /** @var Runtime */
    private Runtime $runtime;

    /**
     * @param UrlInterface $url
     * @param Runtime $runtime
     */
    public function __construct(UrlInterface $url, Runtime $runtime)
    {
        $this->url = $url;
        $this->runtime = $runtime;
    }

    /**
     * The method's checkout configuration.
     *
     * @return array<string, mixed>
     */
    public function getConfig(): array
    {
        return [
            'payment' => [
                Runtime::METHOD => [
                    // Without parameters the pay page finds the order this session just placed.
                    'payUrl' => $this->url->getUrl('openreceive/pay', ['_secure' => true]),
                    'instructions' => (string) ($this->runtime->swapsConfigured()
                        ? __('Pay with Bitcoin over Lightning, or with USDT, USDC, SOL or ETH, on the next page.')
                        : __('Pay with Bitcoin over Lightning on the next page.')),
                ],
            ],
        ];
    }
}
