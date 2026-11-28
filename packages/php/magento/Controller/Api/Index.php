<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Controller\Api;

use Magento\Framework\App\Action\HttpGetActionInterface;
use Magento\Framework\App\Action\HttpPostActionInterface;
use Magento\Framework\App\CsrfAwareActionInterface;
use Magento\Framework\App\Request\Http as HttpRequest;
use Magento\Framework\App\Request\InvalidRequestException;
use Magento\Framework\App\RequestInterface;
use Magento\Framework\Controller\Result\Raw;
use Magento\Framework\Controller\Result\RawFactory;
use Magento\Framework\Data\Form\FormKey;
use OpenReceive\Payment\Model\Endpoint;

/**
 * The checkout's JSON routes, answered by the engine (see Router). Every
 * answer is the engine's JSON with no-store caching, so neither Magento's
 * page cache nor Varnish keeps one.
 */
class Index implements HttpGetActionInterface, HttpPostActionInterface, CsrfAwareActionInterface
{
    /** @var HttpRequest */
    private HttpRequest $request;

    /** @var RawFactory */
    private RawFactory $rawFactory;

    /** @var FormKey */
    private FormKey $formKey;

    /** @var Endpoint */
    private Endpoint $endpoint;

    /**
     * @param HttpRequest $request
     * @param RawFactory $rawFactory
     * @param FormKey $formKey
     * @param Endpoint $endpoint
     */
    public function __construct(HttpRequest $request, RawFactory $rawFactory, FormKey $formKey, Endpoint $endpoint)
    {
        $this->request = $request;
        $this->rawFactory = $rawFactory;
        $this->formKey = $formKey;
        $this->endpoint = $endpoint;
    }

    /**
     * Hands the request to the engine and returns its answer.
     *
     * @return Raw
     */
    public function execute(): Raw
    {
        $headers = [];
        foreach ($this->request->getHeaders() as $header) {
            $headers[$header->getFieldName()] = $header->getFieldValue();
        }
        $answer = $this->endpoint->handle(
            strtoupper((string) $this->request->getMethod()),
            (string) Endpoint::enginePath((string) $this->request->getPathInfo()),
            $headers,
            (string) $this->request->getContent(),
            $this->request->getServer()->toArray(),
            (string) $this->formKey->getFormKey(),
        );
        $result = $this->rawFactory->create();
        $result->setHttpResponseCode($answer['status']);
        foreach ($answer['headers'] as $name => $values) {
            $result->setHeader((string) $name, implode(', ', $values), true);
        }
        $result->setHeader('Pragma', 'no-cache', true);
        $result->setContents($answer['body']);
        return $result;
    }

    /**
     * Endpoint checks the form key itself, so a refusal is the engine's JSON error rather than a redirect.
     *
     * @param RequestInterface $request
     * @return InvalidRequestException|null
     */
    public function createCsrfValidationException(RequestInterface $request): ?InvalidRequestException
    {
        return null;
    }

    /**
     * See createCsrfValidationException: Endpoint requires the form key on every write.
     *
     * @param RequestInterface $request
     * @return bool|null
     */
    public function validateForCsrf(RequestInterface $request): ?bool
    {
        return true;
    }
}
