<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Http;

use Nyholm\Psr7\Factory\Psr17Factory;
use OpenReceive\Server\EagerPreflight;
use OpenReceive\Server\RequestHandler;
use OpenReceive\Symfony\EngineFactory;
use Symfony\Bridge\PsrHttpMessage\Factory\HttpFoundationFactory;
use Symfony\Bridge\PsrHttpMessage\Factory\PsrHttpFactory;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * The one action behind every OpenReceive route: bridge the HttpFoundation
 * request to PSR-7, hand it to the engine's PSR-15 handler, bridge the
 * response back.
 *
 * It never reads the body itself: the handler owns the body cap, the JSON
 * content-type gate, the cross-site refusal and the 404/405 decision inside
 * the prefix. The Symfony request rides along as a PSR-7 attribute, which is
 * what the host's `authorize` receives (session, cookies, the logged-in user
 * through your own services).
 *
 * While the wallet preflight cannot reach the wallet the engine cannot be
 * built: the route then answers a retryable 503 and logs why.
 */
final class OpenReceiveController
{
    public function __construct(private readonly EngineFactory $factory)
    {
    }

    public function __invoke(Request $request): Response
    {
        $psr17 = new Psr17Factory();
        try {
            $engine = $this->factory->engine();
        } catch (\Throwable $e) {
            if (!EagerPreflight::isTransient($e)) {
                throw $e;
            }
            EagerPreflight::logTransient($e, $this->factory->logger());
            return (new HttpFoundationFactory())->createResponse(EagerPreflight::unavailableResponse($psr17));
        }
        $psrRequest = (new PsrHttpFactory($psr17, $psr17, $psr17, $psr17))
            ->createRequest($request)
            ->withAttribute(RequestHandler::HOST_REQUEST_ATTRIBUTE, $request);
        $psrResponse = $engine->psr15Handler()->handle($psrRequest);
        return (new HttpFoundationFactory())->createResponse($psrResponse);
    }
}
