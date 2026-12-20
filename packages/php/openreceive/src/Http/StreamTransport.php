<?php

declare(strict_types=1);

namespace OpenReceive\Http;

/**
 * Default transport on PHP's HTTP stream wrapper: no extension beyond openssl,
 * no dependency. Where the host turns `allow_url_fopen` off, which closes that
 * wrapper, the same request goes through the curl extension.
 */
final class StreamTransport implements HttpTransport
{
    public const DEFAULT_TIMEOUT_MS = 10_000;

    public function request(string $method, string $url, array $headers = [], ?string $body = null, ?int $timeoutMs = null): array
    {
        $headerLines = [];
        foreach ($headers as $name => $value) {
            $headerLines[] = "{$name}: {$value}";
        }
        if (!ini_get('allow_url_fopen')) {
            return self::curl(strtoupper($method), $url, $headerLines, $body, $timeoutMs ?? self::DEFAULT_TIMEOUT_MS);
        }
        $timeout = ($timeoutMs ?? self::DEFAULT_TIMEOUT_MS) / 1000;
        $context = stream_context_create(['http' => [
            'method' => strtoupper($method),
            'header' => implode("\r\n", $headerLines),
            'content' => $body ?? '',
            'timeout' => $timeout,
            'ignore_errors' => true,
            'follow_location' => 0,
        ]]);
        $started = microtime(true);
        $responseBody = @file_get_contents($url, false, $context);
        /** @var list<string> $responseHeaders */
        $responseHeaders = $http_response_header ?? [];
        if ($responseBody === false || $responseHeaders === []) {
            $timedOut = (microtime(true) - $started) >= $timeout * 0.95;
            throw new TransportException($timedOut ? "request to {$url} timed out" : "request to {$url} failed", $timedOut);
        }
        $status = 0;
        if (preg_match('#\AHTTP/\S+\s+(\d{3})#', $responseHeaders[0], $match) === 1) {
            $status = (int) $match[1];
        }
        return ['status' => $status, 'body' => $responseBody, 'headers' => self::headersByName($responseHeaders)];
    }

    /**
     * The same request and answer through the curl extension.
     *
     * @param list<string> $headerLines
     * @return array{status: int, body: string, headers: array<string, string>}
     */
    public static function curl(string $method, string $url, array $headerLines, ?string $body, int $timeoutMs): array
    {
        if (!function_exists('curl_init')) {
            throw new TransportException('PHP cannot make web requests: allow_url_fopen is off and the curl extension is missing. Turn one of them on.', false);
        }
        /** @var list<string> $responseHeaders */
        $responseHeaders = [];
        $handle = curl_init($url);
        if ($handle === false) {
            throw new TransportException("request to {$url} failed", false);
        }
        curl_setopt_array($handle, [
            CURLOPT_CUSTOMREQUEST => $method ?: 'GET',
            // curl's own "Expect: 100-continue" would add a round trip, and a second header block.
            CURLOPT_HTTPHEADER => [...$headerLines, 'Expect:'],
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_TIMEOUT_MS => max(1, $timeoutMs),
            CURLOPT_CONNECTTIMEOUT_MS => max(1, $timeoutMs),
            // Without it, a timeout under a second fails at once on some builds.
            CURLOPT_NOSIGNAL => true,
            CURLOPT_HEADERFUNCTION => static function ($handle, string $line) use (&$responseHeaders): int {
                // An interim answer (1xx) is followed by the real one: keep the last.
                if (str_starts_with($line, 'HTTP/')) {
                    $responseHeaders = [];
                } elseif (trim($line) !== '') {
                    $responseHeaders[] = rtrim($line, "\r\n");
                }
                return strlen($line);
            },
        ]);
        if (($body ?? '') !== '' || !in_array($method, ['GET', 'HEAD'], true)) {
            curl_setopt($handle, CURLOPT_POSTFIELDS, $body ?? '');
        }
        if ($method === 'HEAD') {
            curl_setopt($handle, CURLOPT_NOBODY, true);
        }
        $responseBody = curl_exec($handle);
        if (!is_string($responseBody)) {
            $timedOut = curl_errno($handle) === CURLE_OPERATION_TIMEDOUT;
            throw new TransportException($timedOut ? "request to {$url} timed out" : "request to {$url} failed", $timedOut);
        }
        return ['status' => (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE), 'body' => $responseBody, 'headers' => self::headersByName($responseHeaders)];
    }

    /**
     * The wrapper's raw header lines as lower-case name → value; a repeated
     * header keeps its values comma-joined, as HTTP defines.
     *
     * @param list<string> $lines
     * @return array<string, string>
     */
    public static function headersByName(array $lines): array
    {
        $headers = [];
        foreach ($lines as $line) {
            $colon = strpos($line, ':');
            if ($colon === false || $colon === 0) {
                continue;
            }
            $name = strtolower(trim(substr($line, 0, $colon)));
            $value = trim(substr($line, $colon + 1));
            $headers[$name] = isset($headers[$name]) ? "{$headers[$name]}, {$value}" : $value;
        }
        return $headers;
    }
}
