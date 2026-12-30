<?php

declare(strict_types=1);

namespace OpenReceive\Nwc\Transport;

use dsbaars\nostr\Nip47\Event\RequestEvent;
use OpenReceive\Nwc\Info;
use OpenReceive\Nwc\NwcRequestError;
use OpenReceive\Nwc\WalletUnavailableError;
use Psr\Http\Message\StreamInterface;
use OpenReceive\Support\Records;
use swentel\nostr\Encryption\Nip04;
use swentel\nostr\Encryption\Nip44;
use swentel\nostr\Key\Key;
use swentel\nostr\Message\EventMessage;
use swentel\nostr\Sign\Sign;

/** Receive-only RPC with bounded failover, wallet-bound decryption and no ambiguous remint. */
final class RelayRpcClient
{
    /**
     * How long a read-only exchange may reuse the previous exchange's socket.
     * A reconcile pass reads several history pages back to back; without the
     * reuse every page paid its own TLS handshake.
     */
    public const KEEP_SOCKET_SECONDS = 5.0;

    private string $encryption = 'nip04';
    private readonly string $clientPubkey;
    private readonly RelayConnector $connector;
    private bool $stopped = false;
    /** @var array{socket: StreamInterface, buffer: string, used_at: float}|null */
    private ?array $kept = null;

    /** @param array{wallet_pubkey: string, relays: list<string>, client_secret: string} $connection */
    public function __construct(private readonly array $connection, ?RelayConnector $connector = null, private readonly float $timeoutSeconds = 8.0)
    {
        $this->clientPubkey = (new Key())->getPublicKey($connection['client_secret']);
        $this->connector = $connector ?? new RelayConnector($connection['relays']);
    }

    public function setEncryption(string $mode): void
    {
        if (!in_array($mode, ['nip04', 'nip44_v2'], true)) {
            throw new \InvalidArgumentException('Unsupported NWC encryption.');
        }
        $this->encryption = $mode;
    }

    public function encryption(): string
    {
        return $this->encryption;
    }

    /**
     * Dispatch host signal handlers before observing cancellation.
     * @phpstan-impure
     */
    private function isStopped(): bool
    {
        if (function_exists('pcntl_signal_dispatch')) pcntl_signal_dispatch();
        return $this->stopped;
    }

    public function stop(): void
    {
        $this->stopped = true;
    }

    public function __destruct()
    {
        if ($this->kept !== null) {
            try { $this->kept['socket']->close(); } catch (\Throwable) { }
        }
    }

    /**
     * The connection's capabilities, read the way NIP-47 separates them: the
     * kind 13194 info event advertises the wallet service at large plus its
     * encryption modes, and `get_info` lists what THIS connection may call.
     * A multi-tenant hub's service-wide event lists spend methods even for a
     * receive-only connection, so the method list (and with it receive-only)
     * comes from `get_info` alone, as in the JS engine; the event chooses the
     * encryption that `get_info` and every later request use.
     *
     * @return array<string, mixed>
     */
    public function info(): array
    {
        $deadline = microtime(true) + $this->timeoutSeconds;
        $service = $this->serviceInfo($deadline);
        $mode = isset($service['encryption']) ? Info::chooseEncryptionMode($service['encryption']) : null;
        if ($mode !== null) {
            $this->setEncryption($mode);
        }
        $info = Records::asArray($this->execute(new Nip47Command('get_info', []), $deadline));
        // Encryption is negotiated service-wide: the event's modes win over get_info's.
        foreach (['encryption', 'notifications'] as $key) {
            if (isset($service[$key])) {
                $info[$key] = $service[$key];
            }
        }
        return $info;
    }

    /**
     * The encryption and notifications tags of the wallet-signed kind 13194
     * info event, or null when the relay has none within a short budget.
     *
     * @return array{encryption?: list<string>, notifications?: list<string>}|null
     */
    private function serviceInfo(float $deadline): ?array
    {
        $socket = $this->connector->open($deadline, cancelled: $this->isStopped(...));
        $subscription = bin2hex(random_bytes(8));
        $buffer = '';
        $answered = false;
        try {
            $socket->write(json_encode(['REQ', $subscription, ['kinds' => [13194], 'authors' => [$this->connection['wallet_pubkey']], 'limit' => 1]], JSON_THROW_ON_ERROR));
            // Reserve most of the overall budget for get_info.
            $infoDeadline = min($deadline, microtime(true) + 1.0);
            while (!$this->isStopped() && microtime(true) < $infoDeadline) {
                foreach ($this->messages($socket, $buffer) as $message) {
                    if (($message[0] ?? null) === 'EOSE') {
                        $answered = true;
                        return null;
                    }
                    $event = $message[2] ?? [];
                    if (($message[0] ?? null) !== 'EVENT' || ($event['kind'] ?? null) !== 13194 || !WalletEvent::signedBy($event, $this->connection['wallet_pubkey'])) {
                        continue;
                    }
                    $tags = [];
                    foreach ($event['tags'] ?? [] as $tag) {
                        if (is_array($tag) && in_array($tag[0] ?? null, ['encryption', 'notifications'], true)) {
                            $tags[$tag[0]] = Info::stringList((string) ($tag[1] ?? ''));
                        }
                    }
                    $answered = true;
                    return $tags;
                }
                usleep(10_000);
            }
        } catch (WalletUnavailableError) {
            // The relay dropped the socket: get_info fails over on its own.
            return null;
        } finally {
            // get_info follows at once on the same socket.
            $answered ? $this->keep($socket, $buffer, $subscription) : self::close($socket, $subscription);
        }
        return null;
    }

    /** Preserve nested JSON object/list shapes for the transaction normalizer. */
    public function execute(Nip47Command $command, ?float $deadline = null): mixed
    {
        if (!in_array($command->getMethod(), ['get_info', 'make_invoice', 'list_transactions'], true)) {
            throw new \LogicException('Unsupported receive-only NWC method.');
        }
        $deadline ??= microtime(true) + $this->timeoutSeconds;
        $request = new RequestEvent($command, $this->connection['client_secret'], $this->connection['wallet_pubkey'], null, $this->encryption);
        (new Sign())->signEvent($request, $this->connection['client_secret']);
        $payload = (new EventMessage($request))->generate();
        // A mint never rides a kept socket: after dispatch its outcome is
        // uncertain, so a socket the relay had already dropped would cost the
        // payer a failed checkout instead of a clean failover.
        $readOnly = $command->getMethod() !== 'make_invoice';
        // At most one dispatch per configured relay, within one total timeout.
        for ($attempt = 0; $attempt < count($this->connection['relays']); $attempt++) {
            if ($this->isStopped() || microtime(true) >= $deadline) {
                break;
            }
            $kept = $readOnly ? $this->takeKept() : null;
            $socket = $kept['socket'] ?? $this->connector->open($deadline, cancelled: $this->isStopped(...));
            $buffer = $kept['buffer'] ?? '';
            $subscription = bin2hex(random_bytes(8));
            $dispatched = false;
            $answered = false;
            try {
                $socket->write(json_encode(['REQ', $subscription, ['kinds' => [23195], 'authors' => [$this->connection['wallet_pubkey']], '#p' => [$this->clientPubkey], '#e' => [$request->getId()]]], JSON_THROW_ON_ERROR));
                // Even a partial write can have reached the wallet. Never replay a mint after this point.
                $dispatched = true;
                $socket->write($payload);
                $relayDeadline = min($deadline, microtime(true) + max(0.1, ($deadline - microtime(true)) / (count($this->connection['relays']) - $attempt)));
                while (!$this->isStopped() && microtime(true) < $relayDeadline) {
                    foreach ($this->messages($socket, $buffer) as $message) {
                        $event = $message[2] ?? [];
                        if (($message[0] ?? null) !== 'EVENT' || ($event['kind'] ?? null) !== 23195 || ($event['pubkey'] ?? null) !== $this->connection['wallet_pubkey'] || !self::tagsReference($event['tags'] ?? null, $request->getId())) {
                            continue;
                        }
                        // Checked last because it is the slow one. The signature covers the
                        // e tag, so only now is this reply bound to THIS request: the
                        // encrypted content names no request, and a relay could otherwise
                        // re-tag an older reply, such as a smaller invoice, onto it.
                        if (!WalletEvent::signedBy($event, $this->connection['wallet_pubkey'])) {
                            continue;
                        }
                        $plain = $this->encryption === 'nip44_v2'
                            ? Nip44::decrypt((string) $event['content'], Nip44::getConversationKey($this->connection['client_secret'], $this->connection['wallet_pubkey']))
                            : Nip04::decrypt((string) $event['content'], $this->connection['client_secret'], $this->connection['wallet_pubkey']);
                        $reply = Records::asArray(json_decode($plain, false, flags: JSON_THROW_ON_ERROR));
                        // A refusal is the answer whatever it is labelled: this reply is
                        // signed by the wallet and bound to this request by its e tag. A
                        // wallet that could not read the request cannot name its method,
                        // and labels the refusal "error". Skipping it turned the wallet's
                        // own message into a relay timeout.
                        if (isset($reply['error'])) {
                            $answered = true;
                            $error = Records::asArray($reply['error']);
                            throw new NwcRequestError((string) ($error['code'] ?? 'OTHER'), (string) ($error['message'] ?? 'NWC request failed.'));
                        }
                        if (($reply['result_type'] ?? null) !== $command->getMethod()) {
                            continue;
                        }
                        $answered = true;
                        // A reply with no result is handed on as null: it is an answer,
                        // and the caller refuses it where an empty one would mislead.
                        return $reply['result'] ?? null;
                    }
                    usleep(10_000);
                }
                throw new WalletUnavailableError('NWC response timed out.');
            } catch (NwcRequestError $error) {
                throw $error;
            } catch (\Throwable) {
                if ($dispatched && $command->getMethod() === 'make_invoice') {
                    throw new WalletUnavailableError('The invoice request outcome is uncertain after dispatch; no payer instructions were exposed. Reconcile before retrying.');
                }
                // Only read-only requests or failures definitely before dispatch can fail over.
                // A kept socket the relay already dropped does not use up a relay's turn.
                if ($kept !== null) {
                    $attempt--;
                }
            } finally {
                $answered && $readOnly ? $this->keep($socket, $buffer, $subscription) : self::close($socket, $subscription);
            }
        }
        throw new WalletUnavailableError('NWC request could not complete within its total relay budget.');
    }

    /** @return array{socket: StreamInterface, buffer: string, used_at: float}|null */
    private function takeKept(): ?array
    {
        $kept = $this->kept;
        $this->kept = null;
        if ($kept !== null && (microtime(true) - $kept['used_at'] > self::KEEP_SOCKET_SECONDS || $kept['socket']->eof())) {
            try { $kept['socket']->close(); } catch (\Throwable) { }
            return null;
        }
        return $kept;
    }

    /** End this exchange's subscription and leave the socket open for the next read-only exchange. */
    private function keep(StreamInterface $socket, string $buffer, string $subscription): void
    {
        try {
            $socket->write(json_encode(['CLOSE', $subscription], JSON_THROW_ON_ERROR));
        } catch (\Throwable) {
            self::close($socket, $subscription);
            return;
        }
        if ($this->kept !== null) {
            try { $this->kept['socket']->close(); } catch (\Throwable) { }
        }
        $this->kept = ['socket' => $socket, 'buffer' => $buffer, 'used_at' => microtime(true)];
    }

    /** @return list<array<mixed>> */
    private function messages(StreamInterface $socket, string &$buffer): array
    {
        $chunk = $socket->read(65536);
        if ($chunk === '' && $socket->eof()) {
            throw new WalletUnavailableError('NWC relay disconnected.');
        }
        $buffer .= $chunk;
        return array_map(static fn (string $json): array => json_decode($json, true, flags: JSON_THROW_ON_ERROR), NotificationListener::drainMessages($buffer));
    }

    /**
     * Whether an `e` tag names this request. NIP-01 lets a tag carry more
     * elements (a relay URL hint), so only the first two are compared.
     */
    private static function tagsReference(mixed $tags, string $requestId): bool
    {
        if (!is_array($tags)) {
            return false;
        }
        foreach ($tags as $tag) {
            if (is_array($tag) && ($tag[0] ?? null) === 'e' && ($tag[1] ?? null) === $requestId) {
                return true;
            }
        }
        return false;
    }

    private static function close(StreamInterface $socket, string $subscription): void
    {
        try { $socket->write(json_encode(['CLOSE', $subscription], JSON_THROW_ON_ERROR)); } catch (\Throwable) { }
        try { $socket->close(); } catch (\Throwable) { }
    }
}
