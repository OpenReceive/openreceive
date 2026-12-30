<?php

declare(strict_types=1);

namespace OpenReceive\Nwc\Transport;

use OpenReceive\Nwc\Uri;
use swentel\nostr\Encryption\Nip04;
use swentel\nostr\Encryption\Nip44;
use swentel\nostr\Key\Key;

/**
 * A blocking NWC-02 subscription over the same websocket middleware the
 * bundled nostr-php-nwc client uses. Written here because the library's own
 * NwcNotificationListener decrypts NIP-04 only (kind 23196), re-types the
 * payload (dropping `state`), and never returns on a dead socket. This one
 * subscribes to the notification kind of the negotiated encryption (23196
 * for NIP-04, 23197 for NIP-44; both when none was given), drops every event
 * the wallet's key did not sign (WalletEvent), decrypts the rest with the
 * connection key, forwards the raw NWC-02 payload, and ENDS — by throwing —
 * when the socket closes, so the worker's resubscribe backoff can take over.
 */
final class NotificationListener
{
    public const NIP04_KIND = 23196;
    public const NIP44_KIND = 23197;

    /**
     * The most a relay may send without finishing a message. A notification
     * is a few hundred bytes and relays cap an event far below this; a relay
     * that keeps sending past it is dropped, and the worker subscribes again.
     */
    public const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

    private readonly string $walletPubkey;
    private readonly string $clientSecret;
    private readonly string $clientPubkey;
    /** @var list<string> */
    private readonly array $relays;
    private bool $running = false;
    private readonly RelayConnector $connector;

    /**
     * @param array{wallet_pubkey: string, relays: list<string>, client_secret: string} $connection the Uri::parse result
     * @param string|null $encryption the negotiated mode ('nip04' or 'nip44_v2'); null listens for both kinds
     */
    public function __construct(array $connection, private readonly int $lookbackSeconds = 60, private readonly ?int $idleTimeoutSeconds = 120, ?RelayConnector $connector = null, private readonly ?string $encryption = null)
    {
        if ($encryption !== null && !in_array($encryption, ['nip04', 'nip44_v2'], true)) {
            throw new \InvalidArgumentException('Unsupported NWC encryption.');
        }
        $this->walletPubkey = $connection['wallet_pubkey'];
        $this->clientSecret = $connection['client_secret'];
        $this->relays = $connection['relays'];
        $this->clientPubkey = (new Key())->getPublicKey($this->clientSecret);
        $this->connector = $connector ?? new RelayConnector($this->relays);
    }

    public static function fromUri(string $uri): self
    {
        return new self(Uri::parse($uri));
    }

    /**
     * Blocks until the socket closes or `stop()` is called. Every decrypted
     * notification is handed to `$handler` as the NWC-02 wire payload
     * (`notification_type` + `notification`). Throws \RuntimeException when
     * the relay connection ends so the caller can resubscribe with backoff.
     *
     * @param callable(array<string, mixed>): void $handler
     * @param (callable(): void)|null $onIdle called about once a second while blocked (the worker's periodic pass)
     */
    public function listen(callable $handler, ?callable $onIdle = null): void
    {
        $this->running = true;
        $socket = $this->connector->open(microtime(true) + 8.0, $onIdle, $this->isStopped(...));
        $subscriptionId = 'openreceive-' . bin2hex(random_bytes(8));
        $filter = [
            'kinds' => $this->kinds(),
            'authors' => [$this->walletPubkey],
            '#p' => [$this->clientPubkey],
            'since' => time() - $this->lookbackSeconds,
        ];

        $buffer = '';
        $lastActivity = time();
        $lastTick = microtime(true);
        try {
            $socket->write(json_encode(['REQ', $subscriptionId, $filter], JSON_THROW_ON_ERROR));
            while ($this->running) {
                if ($onIdle !== null && microtime(true) - $lastTick >= 1.0) {
                    $lastTick = microtime(true);
                    $onIdle();
                }
                $chunk = $socket->read(65536);
                if ($chunk === '') {
                    if ($socket->eof()) {
                        throw new \RuntimeException('NWC relay connection closed');
                    }
                    if ($this->idleTimeoutSeconds !== null && time() - $lastActivity > $this->idleTimeoutSeconds) {
                        // A relay that went silent may have dropped us without a close frame: probe it.
                        $socket->write(json_encode(['REQ', $subscriptionId . '-ping', ['kinds' => [self::NIP04_KIND], 'limit' => 0]], JSON_THROW_ON_ERROR));
                        $lastActivity = time();
                    }
                    usleep(100_000);
                    continue;
                }
                $lastActivity = time();
                $buffer .= $chunk;
                foreach (self::drainMessages($buffer) as $message) {
                    $this->handleMessage($message, $handler);
                }
                if (strlen($buffer) > self::MAX_BUFFERED_BYTES) {
                    throw new \RuntimeException('NWC relay sent more than ' . self::MAX_BUFFERED_BYTES . ' bytes without finishing a message');
                }
            }
        } finally {
            try {
                $socket->write(json_encode(['CLOSE', $subscriptionId], JSON_THROW_ON_ERROR));
            } catch (\Throwable) {
                // The socket is already gone.
            }
            try { $socket->close(); } catch (\Throwable) { }
        }
    }

    private function isStopped(): bool { return !$this->running; }

    /**
     * A wallet that speaks NIP-44 publishes each notification as both kinds;
     * only the negotiated one is read, as in the other engines.
     *
     * @return list<int>
     */
    private function kinds(): array
    {
        return match ($this->encryption) {
            'nip04' => [self::NIP04_KIND],
            'nip44_v2' => [self::NIP44_KIND],
            default => [self::NIP04_KIND, self::NIP44_KIND],
        };
    }

    public function stop(): void
    {
        $this->running = false;
    }

    /** @param callable(array<string, mixed>): void $handler */
    private function handleMessage(string $json, callable $handler): void
    {
        $decoded = json_decode($json, true);
        if (!is_array($decoded) || ($decoded[0] ?? null) !== 'EVENT' || !is_array($decoded[2] ?? null)) {
            return;
        }
        $event = $decoded[2];
        $kind = $event['kind'] ?? null;
        if (($event['pubkey'] ?? null) !== $this->walletPubkey || !in_array($kind, $this->kinds(), true)) {
            return;
        }
        // Decryption alone proves nothing about the tags or the kind, and a
        // relay can replay any old ciphertext: only the wallet's signature
        // makes the event the wallet's.
        if (!WalletEvent::signedBy($event, $this->walletPubkey)) {
            return;
        }
        $payload = $this->decrypt((string) ($event['content'] ?? ''), $kind === self::NIP44_KIND);
        if ($payload === null) {
            return;
        }
        $type = $payload['notification_type'] ?? null;
        if ($type === null) {
            foreach ($event['tags'] ?? [] as $tag) {
                if (is_array($tag) && ($tag[0] ?? null) === 'notification_type' && isset($tag[1])) {
                    $type = $tag[1];
                }
            }
        }
        $handler(['notification_type' => (string) $type, 'notification' => is_array($payload['notification'] ?? null) ? $payload['notification'] : []]);
    }

    /** @return array<string, mixed>|null */
    private function decrypt(string $content, bool $nip44): ?array
    {
        try {
            $plain = $nip44
                ? Nip44::decrypt($content, Nip44::getConversationKey($this->clientSecret, $this->walletPubkey))
                : Nip04::decrypt($content, $this->clientSecret, $this->walletPubkey);
            $decoded = json_decode($plain, true);
            return is_array($decoded) ? $decoded : null;
        } catch (\Throwable) {
            // Not addressed to this connection (or corrupt): never authenticated wallet data, so ignored.
            return null;
        }
    }

    /**
     * Complete JSON arrays from a websocket buffer (frames may fragment or coalesce).
     *
     * @return list<string>
     */
    public static function drainMessages(string &$buffer): array
    {
        $messages = [];
        $depth = 0;
        $inString = false;
        $escape = false;
        $start = 0;
        $length = strlen($buffer);
        for ($i = 0; $i < $length; $i++) {
            $char = $buffer[$i];
            if ($escape) {
                $escape = false;
                continue;
            }
            if ($char === '\\') {
                $escape = true;
                continue;
            }
            if ($char === '"') {
                $inString = !$inString;
                continue;
            }
            if ($inString) {
                continue;
            }
            if ($char === '[') {
                if ($depth === 0) {
                    $start = $i;
                }
                $depth++;
            } elseif ($char === ']') {
                $depth--;
                if ($depth === 0) {
                    $messages[] = substr($buffer, $start, $i - $start + 1);
                    $start = $i + 1;
                }
            }
        }
        $buffer = $depth === 0 ? '' : substr($buffer, $start);
        return $messages;
    }
}
