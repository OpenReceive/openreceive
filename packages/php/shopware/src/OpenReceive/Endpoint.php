<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

use Nyholm\Psr7\ServerRequest;
use OpenReceive\Server\RequestHandler;
use Psr\Log\LoggerInterface;
use Psr\Log\NullLogger;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * The checkout's JSON routes. The engine's own PSR-15 handler answers every
 * one: it owns the body cap, the JSON content-type gate, the cross-site
 * refusal (Sec-Fetch-Site: cross-site) and the 404 or 405 for an unknown
 * route. Shopware's storefront has no CSRF token since 6.5 (its session
 * cookie is SameSite=Lax); a write must be JSON, which a cross-site form
 * cannot send, and the engine refuses cross-site fetches.
 *
 * The engine sees its routes under /openreceive whatever the sales
 * channel's domain path is (Shopware strips it before routing), and the
 * Symfony request rides along for the host's authorize.
 */
final class Endpoint
{
    /**
     * The engine's routes below /openreceive: their first segment, then any lowercase segments.
     */
    public const ROUTES = '(?:checkouts|payments|swaps|rates)(?:/[a-z]+)*';

    public function __construct(
        private readonly Runtime $runtime,
        private readonly LoggerInterface $logger = new NullLogger(),
    ) {
    }

    /**
     * One storefront request to the engine; $route is the path below /openreceive, such as /checkouts.
     */
    public function handle(Request $request, string $route): Response
    {
        $headers = [];
        foreach ($request->headers->all() as $name => $values) {
            $headers[(string) $name] = array_map('strval', $values);
        }
        $query = $request->getQueryString();
        $answer = $this->dispatch(
            $request->getMethod(),
            $route . ($query === null || $query === '' ? '' : '?' . $query),
            $headers,
            (string) $request->getContent(),
            $request->server->all(),
            $request,
        );

        return new Response($answer['body'], $answer['status'], $answer['headers']);
    }

    /**
     * One request to the engine from the console, which is the merchant.
     *
     * @param array<string, mixed> $body
     *
     * @return array{status: int, body: array<string, mixed>}
     */
    public function console(string $method, string $route, array $body): array
    {
        $answer = $this->dispatch(
            $method,
            $route,
            ['Content-Type' => ['application/json']],
            (string) json_encode($body, JSON_THROW_ON_ERROR),
            ['REMOTE_ADDR' => '127.0.0.1'],
            null,
        );
        $decoded = json_decode($answer['body'], true);

        return ['status' => $answer['status'], 'body' => is_array($decoded) ? $decoded : []];
    }

    /**
     * @param array<string, list<string>> $headers
     * @param array<string, mixed> $server
     *
     * @return array{status: int, headers: array<string, list<string>>, body: string}
     */
    private function dispatch(string $method, string $route, array $headers, string $body, array $server, ?Request $hostRequest): array
    {
        $requestId = 'req_' . bin2hex(random_bytes(12));
        $path = (string) parse_url($route, PHP_URL_PATH);
        if (preg_match('#\A/' . self::ROUTES . '/?\z#', $path) !== 1) {
            return self::json(404, ['code' => 'NOT_FOUND', 'message' => 'Not found.', 'request_id' => $requestId]);
        }
        try {
            $request = new ServerRequest($method, 'http://localhost' . Runtime::ENGINE_PREFIX . $route, $headers, $body, '1.1', $server);
            if ($hostRequest !== null) {
                $request = $request->withAttribute(RequestHandler::HOST_REQUEST_ATTRIBUTE, $hostRequest);
            }
            $answer = $this->runtime->engine()->psr15Handler()->handle($request);

            return [
                'status' => $answer->getStatusCode(),
                'headers' => $answer->getHeaders() + ['Cache-Control' => ['no-store']],
                'body' => (string) $answer->getBody(),
            ];
        } catch (\Throwable $error) {
            // The payer sees a generic 503; the reason goes to Shopware's log, without any code.
            $this->logger->error(
                'OpenReceive ' . $requestId . ' ' . $path . ' unavailable: ' . (new \ReflectionClass($error))->getShortName() . ': ' . $this->runtime->errorMessage($error)
            );

            return self::json(503, [
                'code' => 'UNAVAILABLE',
                'message' => 'Payment service is unavailable. Ask the merchant to run bin/console openreceive:doctor.',
                'request_id' => $requestId,
            ]);
        }
    }

    /**
     * @param array<string, string> $body
     *
     * @return array{status: int, headers: array<string, list<string>>, body: string}
     */
    private static function json(int $status, array $body): array
    {
        return [
            'status' => $status,
            'headers' => ['Content-Type' => ['application/json'], 'Cache-Control' => ['no-store']],
            'body' => (string) json_encode($body),
        ];
    }
}
