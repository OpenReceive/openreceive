<?php

declare(strict_types=1);

namespace OpenReceive\Http;

use Psr\Http\Client\ClientExceptionInterface;
use Psr\Http\Client\ClientInterface;
use Psr\Http\Client\NetworkExceptionInterface;
use Psr\Http\Message\RequestFactoryInterface;
use Psr\Http\Message\RequestInterface;
use Psr\Http\Message\ResponseInterface;
use Psr\Http\Message\StreamFactoryInterface;

/**
 * HttpTransport over any PSR-18 client plus PSR-17 factories (Guzzle, Symfony HttpClient, …).
 *
 * PSR-18 has no per-request options, so the request's timeout (or
 * StreamTransport's 10 s default) reaches the two clients the framework
 * bindings use through their own APIs: Guzzle's `send()` options and Symfony
 * HttpClient's `withOptions()`. Any other client must carry its own timeouts,
 * or a slow price feed or swap provider holds the worker for as long as the
 * peer does.
 *
 * Both of those clients follow redirects by default, and a followed 307
 * repeats a signed swap provider call, key and signature included, to whatever
 * address the answer names. Both are told not to, so a 3xx is the answer, as
 * it is for StreamTransport. Any other client must not follow them either.
 */
final class Psr18Transport implements HttpTransport
{
    public function __construct(
        private readonly ClientInterface $client,
        private readonly RequestFactoryInterface $requests,
        private readonly StreamFactoryInterface $streams,
    ) {
    }

    public function request(string $method, string $url, array $headers = [], ?string $body = null, ?int $timeoutMs = null): array
    {
        $request = $this->requests->createRequest(strtoupper($method), $url);
        foreach ($headers as $name => $value) {
            $request = $request->withHeader($name, $value);
        }
        if ($body !== null) {
            $request = $request->withBody($this->streams->createStream($body));
        }
        try {
            $response = $this->send($request, ($timeoutMs ?? StreamTransport::DEFAULT_TIMEOUT_MS) / 1000);
        } catch (NetworkExceptionInterface $e) {
            $timedOut = str_contains(strtolower($e->getMessage()), 'timed out') || str_contains(strtolower($e->getMessage()), 'timeout');
            throw new TransportException($e->getMessage(), $timedOut, $e);
        } catch (ClientExceptionInterface $e) {
            $timedOut = str_contains(strtolower($e->getMessage()), 'timed out') || str_contains(strtolower($e->getMessage()), 'timeout');
            throw new TransportException($e->getMessage(), $timedOut, $e);
        }
        $responseHeaders = [];
        foreach (array_keys($response->getHeaders()) as $name) {
            $responseHeaders[strtolower((string) $name)] = $response->getHeaderLine((string) $name);
        }
        return ['status' => $response->getStatusCode(), 'body' => (string) $response->getBody(), 'headers' => $responseHeaders];
    }

    /** The request through the client, bounded by `$seconds` in total wherever the client takes a per-request timeout. */
    private function send(RequestInterface $request, float $seconds): ResponseInterface
    {
        $client = $this->client;
        if ($client instanceof \GuzzleHttp\ClientInterface) {
            // A non-2xx status is an answer here, never an exception.
            return $client->send($request, ['timeout' => $seconds, 'connect_timeout' => $seconds, 'http_errors' => false, 'allow_redirects' => false]);
        }
        // Symfony HttpClient is no dependency of this package: matched by name (the class is final).
        if ($client::class === 'Symfony\Component\HttpClient\Psr18Client' && method_exists($client, 'withOptions')) {
            // `timeout` is Symfony's idle timeout; `max_duration` bounds the whole exchange.
            $bounded = $client->withOptions(['timeout' => $seconds, 'max_duration' => $seconds, 'max_redirects' => 0]);
            if ($bounded instanceof ClientInterface) {
                $client = $bounded;
            }
        }
        return $client->sendRequest($request);
    }
}
