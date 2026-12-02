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
}
