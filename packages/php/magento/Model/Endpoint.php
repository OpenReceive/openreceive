<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Model;

use OpenReceive\Magento\Vendor\Nyholm\Psr7\ServerRequest;

/**
 * The checkout's routes. The engine's own PSR-15 handler answers every
 * route: it owns the body cap, the JSON content-type gate, the cross-site
 * refusal and the 404 or 405 for an unknown route. On top of that a write
 * must carry the session's Magento form key, which the pay page puts in its
 * csrf-token meta tag and the checkout sends back as X-CSRF-Token.
 */
class Endpoint
{
    /** The engine's routes below the storefront's base URL: their first segment, then any lowercase segments. */
    private const ENGINE_ROUTES = '#\Aopenreceive(/(?:checkouts|payments|swaps|rates)(?:/[a-z]+)*)/?\z#';

    /** @var Runtime */
    private Runtime $runtime;

    /** @var Logger */
    private Logger $logger;

    /**
     * @param Runtime $runtime
     * @param Logger $logger
     */
    public function __construct(Runtime $runtime, Logger $logger)
    {
        $this->runtime = $runtime;
        $this->logger = $logger;
    }

    /**
     * One request to the engine.
     *
     * @param string $method
     * @param string $path the route below /openreceive, such as /checkouts
     * @param array<string, string|list<string>> $headers
     * @param string $body
     * @param array<string, mixed> $server
     * @param string|null $formKey the session's form key; null for the console, which is the merchant
     * @return array{status: int, headers: array<string, list<string>>, body: string}
     */
    public function handle(string $method, string $path, array $headers, string $body, array $server, ?string $formKey): array
    {
        $requestId = 'req_' . bin2hex(random_bytes(12));
        try {
            if (!self::routeShaped($path)) {
                return self::json(404, ['code' => 'NOT_FOUND', 'message' => 'Not found.', 'request_id' => $requestId]);
            }
            if (!in_array($method, ['GET', 'HEAD', 'OPTIONS'], true)
                && $formKey !== null
                && !Grants::tokenMatches($formKey, self::header($headers, 'x-csrf-token'))) {
                return self::json(403, [
                    'code' => 'FORBIDDEN',
                    'message' => 'The page\'s security token is missing or old. Reload the page and try again.',
                    'request_id' => $requestId,
                ]);
            }
            $uri = self::engineUri($path, (string) ($server['QUERY_STRING'] ?? ''));
            $request = new ServerRequest($method, $uri, $headers, $body, '1.1', $server);
            $answer = $this->runtime->engine()->psr15Handler()->handle($request);
            return [
                'status' => $answer->getStatusCode(),
                'headers' => $answer->getHeaders() + ['Cache-Control' => ['no-store']],
                'body' => (string) $answer->getBody(),
            ];
        } catch (\Throwable $error) {
            // The buyer sees a generic 503; the reason goes to var/log/openreceive.log, without any code.
            $this->logger->error(
                $requestId . ' ' . $path . ' unavailable: ' . (new \ReflectionClass($error))->getShortName() . ': ' . $this->runtime->errorMessage($error)
            );
            return self::json(503, [
                'code' => 'UNAVAILABLE',
                'message' => 'Payment service is unavailable. Ask the merchant to run bin/magento openreceive:doctor.',
                'request_id' => $requestId,
            ]);
        }
    }

    /**
     * The engine's route for a storefront path: '/openreceive/payments/check' is '/payments/check'.
     *
     * @param string $pathInfo
     * @return string|null
     */
    public static function enginePath(string $pathInfo): ?string
    {
        if (!preg_match(self::ENGINE_ROUTES, ltrim($pathInfo, '/'), $matches)) {
            return null;
        }
        return $matches[1];
    }

    /**
     * The address the engine sees a route at, with the query the request carried.
     *
     * GET /openreceive/rates?currencies=EUR,USD names its currencies in the
     * query, and the engine reads them there. A query of plain names and
     * values is passed on; any other is left out.
     *
     * @param string $path the route below /openreceive, such as /rates
     * @param string $query the request's query string, as sent
     * @return string
     */
    public static function engineUri(string $path, string $query): string
    {
        $plain = preg_match('/\A[A-Za-z0-9_.,=&%+~-]+\z/', $query) === 1;
        return 'http://localhost' . Runtime::ENGINE_PREFIX . $path . ($plain ? '?' . $query : '');
    }

    /**
     * Whether a path can be one of the engine's routes (/checkouts, /payments/check, …); the engine decides which.
     *
     * @param string $path
     * @return bool
     */
    public static function routeShaped(string $path): bool
    {
        return preg_match('#\A(/[a-z]+){1,3}/?\z#', $path) === 1;
    }

    /**
     * A request header's first value, by case-insensitive name.
     *
     * @param array<string, string|list<string>> $headers
     * @param string $name
     * @return string|null
     */
    public static function header(array $headers, string $name): ?string
    {
        foreach ($headers as $key => $value) {
            if (strtolower((string) $key) === $name) {
                return is_array($value) ? (string) ($value[0] ?? '') : (string) $value;
            }
        }
        return null;
    }

    /**
     * A JSON answer of the module's own.
     *
     * @param int $status
     * @param array<string, string> $body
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
