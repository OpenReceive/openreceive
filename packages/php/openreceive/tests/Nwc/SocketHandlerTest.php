<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Nwc;

use GuzzleHttp\Psr7\Request;
use OpenReceive\Nwc\Transport\SocketHandler;
use PHPUnit\Framework\TestCase;

/**
 * The handshake on a plain socket, against a peer that misbehaves. The peer
 * is a listening socket of this test's own; the answer is written before the
 * handler reads it, so one process plays both sides. RelayWebsocketTest runs
 * the handler against a whole relay.
 */
final class SocketHandlerTest extends TestCase
{
    /** @var resource|null */
    private $server = null;

    protected function tearDown(): void
    {
        if (is_resource($this->server)) fclose($this->server);
    }

    private function listen(): string
    {
        $server = stream_socket_server('tcp://127.0.0.1:0');
        self::assertIsResource($server);
        $this->server = $server;
        return 'http://' . stream_socket_get_name($server, false) . '/v1?a=b';
    }

    public function testAPeerThatNeverAnswersFailsWithinTheTimeout(): void
    {
        $request = new Request('GET', $this->listen());
        $started = microtime(true);
        try {
            (new SocketHandler())($request, ['timeout' => 0.3]);
            self::fail('a silent peer must fail');
        } catch (\RuntimeException $error) {
            self::assertStringContainsString('did not answer', $error->getMessage());
        }
        self::assertLessThan(1.5, microtime(true) - $started);
    }

    public function testAClosedPortFailsWithoutItsAddressInTheMessage(): void
    {
        $url = $this->listen();
        fclose($this->server);
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage('The relay refused the connection.');
        (new SocketHandler())(new Request('GET', $url), ['timeout' => 1.0]);
    }
}
