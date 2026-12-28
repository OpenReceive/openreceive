<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests;

use OpenReceive\Http\Psr18Transport;
use OpenReceive\Http\StreamTransport;
use OpenReceive\Http\TransportException;
use OpenReceive\Symfony\EngineFactory;
use PHPUnit\Framework\TestCase as PHPUnitTestCase;

/** The price feeds and swap provider calls never wait on a silent peer forever. */
final class HttpTransportTest extends PHPUnitTestCase
{
    public function testTheBundledHttpClientBoundsTheWholeExchange(): void
    {
        $transport = EngineFactory::httpTransport();
        self::assertInstanceOf(Psr18Transport::class, $transport);
        $psr18 = (new \ReflectionProperty(Psr18Transport::class, 'client'))->getValue($transport);
        self::assertInstanceOf(\Symfony\Component\HttpClient\Psr18Client::class, $psr18);
        $client = (new \ReflectionProperty($psr18, 'client'))->getValue($psr18);
        $defaults = (new \ReflectionProperty($client, 'defaultOptions'))->getValue($client);
        // `timeout` alone is an idle timeout: `max_duration` is what bounds a slow drip.
        self::assertEquals(StreamTransport::DEFAULT_TIMEOUT_MS / 1000, $defaults['max_duration']);
        self::assertEquals(StreamTransport::DEFAULT_TIMEOUT_MS / 1000, $defaults['timeout']);
    }

    public function testARequestStopsAtItsOwnTimeout(): void
    {
        // A listening socket nobody accepts from: the handshake completes in the backlog, no reply ever comes.
        $server = stream_socket_server('tcp://127.0.0.1:0');
        self::assertIsResource($server);
        $address = stream_socket_get_name($server, false);
        $transport = EngineFactory::httpTransport();
        self::assertNotNull($transport);
        $started = microtime(true);
        try {
            $transport->request('GET', "http://{$address}/price", [], null, 300);
            self::fail('a silent peer must time out');
        } catch (TransportException $e) {
            self::assertTrue($e->timedOut, $e->getMessage());
        } finally {
            fclose($server);
        }
        self::assertLessThan(3.0, microtime(true) - $started);
    }

    /**
     * A signed swap provider call stays with the provider: a followed 307
     * repeats the POST with X-API-KEY and X-API-SIGN to whatever address the
     * answer names. Following is the client's own work, so the server is real:
     * a PHP of its own that sends every path but /elsewhere there.
     */
    public function testARedirectIsAnAnswerAndIsNotFollowed(): void
    {
        $code = <<<'PHP'
            $server = stream_socket_server('tcp://127.0.0.1:0');
            echo stream_socket_get_name($server, false), "\n";
            while ($client = @stream_socket_accept($server, 10)) {
                $line = (string) fgets($client);
                $length = 0;
                while (trim($header = (string) fgets($client)) !== '') {
                    if (stripos($header, 'content-length:') === 0) $length = (int) substr($header, 15);
                }
                if ($length > 0) fread($client, $length);
                $status = str_contains($line, '/elsewhere') ? '403 Forbidden' : '307 Temporary Redirect';
                fwrite($client, "HTTP/1.1 {$status}\r\nLocation: /elsewhere\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                fclose($client);
            }
            PHP;
        $pipes = [];
        $server = proc_open([PHP_BINARY, '-r', $code], [1 => ['pipe', 'w']], $pipes);
        self::assertIsResource($server);
        try {
            $url = 'http://' . trim((string) fgets($pipes[1]));
            $transport = EngineFactory::httpTransport();
            self::assertNotNull($transport);
            $headers = ['Content-Type' => 'application/json', 'X-API-KEY' => 'k', 'X-API-SIGN' => 's'];
            $answer = $transport->request('POST', "{$url}/api/v2/ccies", $headers, '{}', 5000);
            self::assertSame([307, '/elsewhere'], [$answer['status'], $answer['headers']['location'] ?? null]);
            self::assertSame(307, $transport->request('GET', "{$url}/rates/fixed.xml", [], null, 5000)['status']);
        } finally {
            proc_terminate($server);
            proc_close($server);
        }
    }
}
