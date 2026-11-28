<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

use Shopware\Core\Framework\HttpException;
use Symfony\Component\HttpFoundation\Response;

/**
 * A code setting that was not saved, with the reason (never the code). The
 * admin shows the message; the error that caused it is not chained, so
 * Shopware's log never receives a message that might quote the code.
 */
final class CodeRejected extends HttpException
{
    public function __construct(string $message)
    {
        // Placeholders in Shopware's message format are {{ name }}; a reason never has one.
        parent::__construct(Response::HTTP_BAD_REQUEST, 'OPENRECEIVE__CODE_REJECTED', str_replace(['{{', '}}'], ['{ {', '} }'], $message));
    }
}
