<?php

declare(strict_types=1);

namespace OpenReceive\Laravel\Http;

use Illuminate\Contracts\Foundation\Application;
use Illuminate\Http\Request;
use Nyholm\Psr7\Factory\Psr17Factory;
use OpenReceive\Server\EagerPreflight;
use OpenReceive\Server\Engine;
use OpenReceive\Server\RequestHandler;
use Psr\Log\LoggerInterface;
use Symfony\Bridge\PsrHttpMessage\Factory\HttpFoundationFactory;
use Symfony\Bridge\PsrHttpMessage\Factory\PsrHttpFactory;
use Symfony\Component\HttpFoundation\Response;

/**
 * The one action behind every OpenReceive route: bridge the Illuminate request
 * to PSR-7, hand it to the engine's PSR-15 handler, bridge the response back.
 *
 * It never reads the body itself — the handler owns the body cap, the JSON
 * content-type gate, the cross-site refusal and the 404/405 decision inside
 * the prefix. The Illuminate request rides along as a PSR-7 attribute, which
 * is what the host's `authorize` receives (session, cookies, `ip()`), exactly
 * as Rails hands its hooks ActionDispatch::Request.
 *
 * While the wallet preflight cannot reach the wallet the engine cannot be
 * built: the route then answers a retryable 503 and logs why.
 */
final class OpenReceiveController
{
    public function __invoke(Request $request, Application $app): Response
    {
        $factory = new Psr17Factory();
        try {
            $engine = $app->make(Engine::class);
        } catch (\Throwable $e) {
            if (!EagerPreflight::isTransient($e)) {
                throw $e;
            }
            EagerPreflight::logTransient($e, $app->make(LoggerInterface::class));
            return (new HttpFoundationFactory())->createResponse(EagerPreflight::unavailableResponse($factory));
        }
        $psrRequest = (new PsrHttpFactory($factory, $factory, $factory, $factory))
            ->createRequest($request)
            ->withAttribute(RequestHandler::HOST_REQUEST_ATTRIBUTE, $request);
        $psrResponse = $engine->psr15Handler()->handle($psrRequest);
        return (new HttpFoundationFactory())->createResponse($psrResponse);
    }
}
