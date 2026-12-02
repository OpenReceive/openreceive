<?php

declare(strict_types=1);

namespace OpenReceive\Nwc\Transport;

use swentel\nostr\Event\Event;

/**
 * The check every event from a relay passes before any of its fields is
 * trusted: its id is the hash of its own body and the wallet's key signed it.
 *
 * A relay only carries events; it is not a party to the connection. NIP-44
 * seals the content alone, not the tags or the id, so without this check a
 * relay could put an older wallet reply (an invoice for a smaller amount) on
 * a newer request by rewriting its `e` tag, replay an old history page as the
 * current one, or forge the wallet's info event outright. The Python, Ruby,
 * Node and .NET engines check the same thing in their relay clients.
 */
final class WalletEvent
{
    public static function signedBy(mixed $event, string $walletPubkey): bool
    {
        if (!is_array($event) || ($event['pubkey'] ?? null) !== $walletPubkey) {
            return false;
        }
        try {
            // verify() recomputes the id from pubkey, created_at, kind, tags and
            // content before it checks the Schnorr signature over that id.
            return (new Event())->verify(json_encode($event, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
        } catch (\Throwable) {
            return false;
        }
    }
}
