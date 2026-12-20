<?php

declare(strict_types=1);

namespace OpenReceive\Nwc\Transport;

use GuzzleHttp\Promise\Create;
use GuzzleHttp\Promise\PromiseInterface;
use GuzzleHttp\Psr7\Message;
use GuzzleHttp\Psr7\Utils;
use Psr\Http\Message\RequestInterface;
use RuntimeException;

/**
 * The relay's websocket handshake on a plain socket, for hosts that turn
 * `allow_url_fopen` off, as much shared hosting does. Guzzle's StreamHandler
 * opens PHP's HTTP stream wrapper, which that setting refuses; sockets stay
 * allowed. It takes the handler's place under the websocket middleware, which
 * checks the 101 and the accept key the same way for both.
 */
final class SocketHandler
{
    /** More than any relay's handshake answer; a peer that sends more is not a websocket server. */
    private const MAX_HEADER_BYTES = 16_384;

    /** Whether PHP lets its HTTP stream wrapper open a URL. The setting is the host's, fixed for the process. */
    public static function urlWrapperAllowed(): bool
    {
        return (bool) ini_get('allow_url_fopen');
    }

    /** @param array<string, mixed> $options */
    public function __invoke(RequestInterface $request, array $options): PromiseInterface
    {
        $timeout = (float) ($options['timeout'] ?? RelayConnector::HANDSHAKE_SECONDS);
        $deadline = microtime(true) + $timeout;
        $uri = $request->getUri();
        $secure = $uri->getScheme() === 'https';
        $address = ($secure ? 'tls://' : 'tcp://') . $uri->getHost() . ':' . ($uri->getPort() ?? ($secure ? 443 : 80));
        // PHP verifies the certificate and its name for tls:// by default.
        $socket = @stream_socket_client($address, $code, $message, $timeout);
        if ($socket === false) {
            throw new RuntimeException('The relay refused the connection.');
        }
        try {
            $head = Message::toString($request);
            if (@fwrite($socket, $head) !== strlen($head)) {
                throw new RuntimeException('The relay hung up during the handshake.');
            }
            $response = Message::parseResponse(self::headerBlock($socket, $deadline));
        } catch (\Throwable $error) {
            fclose($socket);
            throw $error;
        }
        return Create::promiseFor($response->withBody(Utils::streamFor($socket)));
    }

    /**
     * The answer's status and header lines, up to the empty line and not a
     * byte further: what follows is the relay's first frame.
     *
     * @param resource $socket
     */
    private static function headerBlock($socket, float $deadline): string
    {
        $block = '';
        do {
            $left = $deadline - microtime(true);
            if ($left <= 0) {
                throw new RuntimeException('The relay did not answer the handshake in time.');
            }
            stream_set_timeout($socket, (int) $left, (int) (($left - (int) $left) * 1_000_000));
            $line = fgets($socket, self::MAX_HEADER_BYTES);
            if ($line === false || strlen($block .= $line) > self::MAX_HEADER_BYTES) {
                throw new RuntimeException('The relay did not answer the handshake.');
            }
        } while (!str_ends_with($block, "\r\n\r\n"));
        return $block;
    }
}
