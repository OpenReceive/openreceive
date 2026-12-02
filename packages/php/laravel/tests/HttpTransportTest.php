<?php

declare(strict_types=1);

namespace OpenReceive\Laravel\Tests;

use OpenReceive\Http\Psr18Transport;
use OpenReceive\Http\StreamTransport;
use OpenReceive\Http\TransportException;
use OpenReceive\Laravel\OpenReceiveServiceProvider;
use PHPUnit\Framework\TestCase as PHPUnitTestCase;

/** The price feeds and swap provider calls never wait on a silent peer forever. */
final class HttpTransportTest extends PHPUnitTestCase
{
    public function testTheBundledGuzzleClientHasRealTimeouts(): void
    {
        $transport = OpenReceiveServiceProvider::httpTransport();
        self::assertInstanceOf(Psr18Transport::class, $transport);
        $client = (new \ReflectionProperty(Psr18Transport::class, 'client'))->getValue($transport);
        self::assertInstanceOf(\GuzzleHttp\Client::class, $client);
        self::assertEquals(StreamTransport::DEFAULT_TIMEOUT_MS / 1000, $client->getConfig('timeout'));
        self::assertEquals(StreamTransport::DEFAULT_TIMEOUT_MS / 1000, $client->getConfig('connect_timeout'));
    }

    public function testARequestStopsAtItsOwnTimeout(): void
    {
        // A listening socket nobody accepts from: the handshake completes in the backlog, no reply ever comes.
        $server = stream_socket_server('tcp://127.0.0.1:0');
        self::assertIsResource($server);
        $address = stream_socket_get_name($server, false);
        $transport = OpenReceiveServiceProvider::httpTransport();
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
