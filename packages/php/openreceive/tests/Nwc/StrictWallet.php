<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Nwc;

use swentel\nostr\Encryption\Nip04;
use swentel\nostr\Encryption\Nip44;
use swentel\nostr\Event\Event;
use swentel\nostr\Key\Key;
use swentel\nostr\Sign\Sign;

/**
 * A wallet that checks each request's shape before it runs the method, as
 * Rizful's did until 2026-12-16 (measured against its relay that day):
 *
 *   "params":{}, "params":null, no params     the method runs
 *   any other params, "params":[] included    {"result_type":"error","error":{"code":"INVALID_REQUEST","message":"Invalid request format"},"result":null}
 *   content that is not a JSON object         the same refusal
 *
 * The test wallets before this one answered whatever was sent. PHP writes an
 * empty array as `[]`, the engine sent `"params":[]` with get_info from 0.6.8
 * through 0.6.10, and no test wallet refused it; Rizful did, so no PHP host
 * could connect that wallet. Every scripted wallet in these tests answers
 * through here, so a request a strict wallet refuses fails the test that sent
 * it.
 *
 * Rizful has since chosen to read an empty `[]` as no params and to label a
 * refusal with the request's method. This wallet keeps the strict reading on
 * purpose: NIP-47's params is an object, another wallet may check it the same
 * way, and the "error" label is the one a client is most likely to miss.
 */
final class StrictWallet
{
    public const SECRET = '1111111111111111111111111111111111111111111111111111111111111111';

    /** The reply to a request whose shape the wallet refuses. */
    public const INVALID_REQUEST = ['result_type' => 'error', 'error' => ['code' => 'INVALID_REQUEST', 'message' => 'Invalid request format'], 'result' => null];

    /** The request as the wallet reads it: decrypted with the scheme its `encryption` tag names (NIP-04 without one). */
    public static function plainRequest(array $event, string $walletSecret = self::SECRET): string
    {
        $clientPubkey = (string) ($event['pubkey'] ?? '');
        return self::encryptionOf($event) === 'nip44_v2'
            ? Nip44::decrypt((string) $event['content'], Nip44::getConversationKey($walletSecret, $clientPubkey))
            : Nip04::decrypt((string) $event['content'], $walletSecret, $clientPubkey);
    }

    public static function encryptionOf(array $event): string
    {
        foreach ($event['tags'] ?? [] as $tag) {
            if (is_array($tag) && ($tag[0] ?? null) === 'encryption' && isset($tag[1])) {
                return (string) $tag[1];
            }
        }
        return 'nip04';
    }

    /**
     * The wallet's refusal of a request it will not run, or null when the
     * method runs.
     *
     * @return array<string, mixed>|null
     */
    public static function refusal(string $plain): ?array
    {
        $request = json_decode($plain, false);
        if (!$request instanceof \stdClass || !is_string($request->method ?? null)) {
            return self::INVALID_REQUEST;
        }
        // An absent or null params is "no params"; anything else must be an object.
        if (isset($request->params) && !$request->params instanceof \stdClass) {
            return self::INVALID_REQUEST;
        }
        return null;
    }

    /**
     * The reply event to one request: `$body` encrypted to the request's
     * author with the request's own scheme, tagged with its id and signed by
     * the wallet.
     *
     * @param array<string, mixed> $body
     * @param list<string>|null $eTag the `e` tag to send instead of the plain two-element one
     * @return array<string, mixed>
     */
    public static function replyEvent(array $request, array $body, string $walletSecret = self::SECRET, ?array $eTag = null): array
    {
        $clientPubkey = (string) $request['pubkey'];
        $plain = json_encode($body, JSON_THROW_ON_ERROR);
        $content = self::encryptionOf($request) === 'nip44_v2'
            ? Nip44::encrypt($plain, Nip44::getConversationKey($walletSecret, $clientPubkey))
            : Nip04::encrypt($plain, $walletSecret, $clientPubkey);
        return self::signed(23195, [$eTag ?? ['e', (string) $request['id']], ['p', $clientPubkey]], $content, $walletSecret);
    }

    /**
     * @param list<list<string>> $tags
     * @return array<string, mixed>
     */
    public static function signed(int $kind, array $tags, string $content, string $secret = self::SECRET): array
    {
        $event = new Event();
        $event->setKind($kind);
        $event->setTags($tags);
        $event->setContent($content);
        (new Sign())->signEvent($event, $secret);
        return json_decode($event->toJson(), true, flags: JSON_THROW_ON_ERROR);
    }

    public static function pubkey(string $secret = self::SECRET): string
    {
        return (new Key())->getPublicKey($secret);
    }
}
