<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

use Nyholm\Psr7\ServerRequest;

/**
 * The checkout's routes. The engine's own handler answers every route: it
 * owns the body cap, the JSON content-type gate, the cross-site refusal and
 * the 404 or 405 for an unknown route. What lets a request in is the order's
 * secret public key, which another site cannot know (Host::authorize), so it
 * needs no token from the visitor's session.
 */
final class Endpoint
{
    /**
     * @param array<string, string|list<string>> $headers
     * @param array<string, mixed> $server
     * @return array{status: int, headers: array<string, list<string>>, body: string}
     */
    public static function handle(string $method, string $path, string $orderKey, array $headers, string $body, array $server): array
    {
        $requestId = 'req_' . bin2hex(random_bytes(12));
        try {
            $url = self::engineUrl($path);
            if ($url === null) {
                return self::json(404, ['code' => 'NOT_FOUND', 'message' => 'Not found.', 'request_id' => $requestId]);
            }
            Runtime::$orderKey = $orderKey;
            $request = new ServerRequest($method, $url, $headers, $body, '1.1', $server);
            // A payment that settled while its order missed the news is finished here too.
            Completion::repair();
            $answer = Runtime::engine()->psr15Handler()->handle($request);
            Completion::repair();
            return ['status' => $answer->getStatusCode(), 'headers' => $answer->getHeaders() + ['Cache-Control' => ['no-store']], 'body' => (string) $answer->getBody()];
        } catch (\Throwable $error) {
            // The buyer sees a generic 503; the reason goes to the shop's logs, without any code.
            (new Logger())->error($requestId . ' ' . $path . ' unavailable: ' . (new \ReflectionClass($error))->getShortName() . ': ' . Runtime::errorMessage($error));
            return self::json(503, ['code' => 'UNAVAILABLE', 'message' => 'Payment service is unavailable. Ask the merchant to run php ext/openreceive/cli.php doctor.', 'request_id' => $requestId]);
        }
    }

    /**
     * The address the engine sees for a `path` value, or null for one that
     * names no route. The routes are reached as …&path=/rates, so a query a
     * client adds to a route (/rates?currencies=USD) arrives inside the
     * value: it is handed on as the engine's query.
     */
    public static function engineUrl(string $path): ?string
    {
        [$route, $query] = explode('?', $path, 2) + [1 => ''];
        if (!preg_match('#\A(/[a-z]+){1,3}\z#', $route) || !preg_match('/\A[A-Za-z0-9_=&,.%+\-]{0,200}\z/', $query)) {
            return null;
        }
        return 'http://localhost' . Runtime::ENGINE_PREFIX . $route . ($query === '' ? '' : '?' . $query);
    }

    /**
     * @param array<string, string> $body
     * @return array{status: int, headers: array<string, list<string>>, body: string}
     */
    private static function json(int $status, array $body): array
    {
        return ['status' => $status, 'headers' => ['Content-Type' => ['application/json'], 'Cache-Control' => ['no-store']], 'body' => (string) json_encode($body)];
    }
}
