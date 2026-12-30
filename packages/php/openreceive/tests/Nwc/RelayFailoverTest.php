<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Nwc;

use GuzzleHttp\Psr7\Stream;
use OpenReceive\Nwc\NwcRequestError;
use OpenReceive\Nwc\Transport\Nip47Command;
use OpenReceive\Nwc\Transport\NotificationListener;
use OpenReceive\Nwc\Transport\RelayConnector;
use OpenReceive\Nwc\Transport\RelayRpcClient;
use OpenReceive\Nwc\WalletUnavailableError;
use PHPUnit\Framework\TestCase;
use swentel\nostr\Encryption\Nip04;
use swentel\nostr\Encryption\Nip44;
use swentel\nostr\Event\Event;
use swentel\nostr\Key\Key;
use swentel\nostr\Sign\Sign;

/** Real encryption and signed requests over disposable scripted relay sockets. */
final class RelayFailoverTest extends TestCase
{
    public function testRpcRetainsOptionalObjectsAndRejectsScalarOnlyHistoryPages(): void
    {
        $connection = $this->connection();
        foreach ([[new \stdClass(), [], null, 7], [[], null, 7]] as $rows) {
            $socket = new ScriptedRelaySocket(fn (array $message): string => $message[0] === 'EVENT'
                ? $this->response($message[1], 'list_transactions', ['transactions' => $rows]) : '');
            $connector = new RelayConnector($connection['relays'], static fn () => $socket);
            $raw = (new RelayRpcClient($connection, $connector))->execute(new Nip47Command('list_transactions', []));
            try {
                $page = \OpenReceive\Nwc\Requests::normalizeListTransactionsResponse($raw);
                self::assertCount(4, $rows, 'scalar-only page must fail');
                self::assertCount(1, $page['transactions']);
                self::assertSame(3, $page['skipped_rows']);
            } catch (\InvalidArgumentException $error) {
                self::assertCount(3, $rows);
                self::assertStringContainsString('no usable rows', $error->getMessage());
            }
        }
    }

    private function connection(): array
    {
        return ['wallet_pubkey' => (new Key())->getPublicKey(str_repeat('1', 64)),
            'client_secret' => str_repeat('2', 64), 'relays' => ['wss://first.invalid', 'wss://second.invalid']];
    }

    /**
     * The scripted wallet's answer to one request. It reads the request first,
     * as a wallet that checks the NIP-47 shape does (StrictWallet), and
     * answers a request it would refuse with that refusal instead of `$result`.
     */
    private function response(array $request, string $method, array $result, string $encryption = 'nip04'): string
    {
        $refusal = StrictWallet::refusal(StrictWallet::plainRequest($request));
        if ($refusal !== null) {
            return self::frames('rpc', StrictWallet::replyEvent($request, $refusal));
        }
        return json_encode(['EVENT', 'rpc', $this->reply($request['id'], $method, $result, $encryption)], JSON_THROW_ON_ERROR);
    }

    /** @return list<string> each request the client sent, as the wallet decrypts it */
    private static function requestsSent(ScriptedRelaySocket $socket): array
    {
        return array_values(array_map(
            static fn (array $message): string => StrictWallet::plainRequest($message[1]),
            array_filter($socket->sent, static fn (array $message): bool => $message[0] === 'EVENT'),
        ));
    }

    /** A wallet reply to one request id, signed by the wallet like a real one. */
    private function reply(string $requestId, string $method, array $result, string $encryption = 'nip04', ?array $eTag = null): array
    {
        $connection = $this->connection();
        $clientPubkey = (new Key())->getPublicKey($connection['client_secret']);
        $plain = json_encode(['result_type' => $method, 'result' => $result], JSON_THROW_ON_ERROR);
        $content = $encryption === 'nip44_v2'
            ? Nip44::encrypt($plain, Nip44::getConversationKey(str_repeat('1', 64), $clientPubkey))
            : Nip04::encrypt($plain, str_repeat('1', 64), $clientPubkey);
        return self::signed(23195, [$eTag ?? ['e', $requestId], ['p', $clientPubkey]], $content);
    }

    /** A relay answering the 13194 subscription with `$infoEvents` then EOSE, and a get_info request with `$methods`. */
    private function infoRelay(array $infoEvents, array $methods, string $encryption): ScriptedRelaySocket
    {
        return new ScriptedRelaySocket(function (array $message) use ($infoEvents, $methods, $encryption): string {
            if ($message[0] === 'REQ' && in_array(13194, $message[2]['kinds'] ?? [], true)) {
                return self::frames($message[1], ...$infoEvents) . json_encode(['EOSE', $message[1]], JSON_THROW_ON_ERROR);
            }
            return $message[0] === 'EVENT'
                ? $this->response($message[1], 'get_info', ['methods' => $methods], $encryption) : '';
        });
    }

    /** @return array<string, mixed> an event signed by the test wallet (secret 11…1) */
    private static function signed(int $kind, array $tags, string $content): array
    {
        $event = new Event();
        $event->setKind($kind);
        $event->setTags($tags);
        $event->setContent($content);
        (new Sign())->signEvent($event, str_repeat('1', 64));
        return json_decode($event->toJson(), true, flags: JSON_THROW_ON_ERROR);
    }

    private static function frames(string $subscription, array ...$events): string
    {
        return implode('', array_map(static fn (array $event): string => json_encode(['EVENT', $subscription, $event], JSON_THROW_ON_ERROR), $events));
    }

    public function testARelayCannotPutAnOlderSmallerInvoiceOnANewRequest(): void
    {
        $connection = $this->connection();
        // A genuine wallet reply the relay kept back from an earlier request: a 1-sat invoice.
        $small = $this->reply(str_repeat('0', 64), 'make_invoice', ['invoice' => 'lnbc10n1small', 'payment_hash' => str_repeat('a', 64), 'amount' => 1000]);
        $socket = new ScriptedRelaySocket(function (array $message) use ($small): string {
            if ($message[0] !== 'EVENT') return '';
            $id = $message[1]['id'];
            $retagged = [...$small, 'tags' => [['e', $id]]];
            unset($retagged['id'], $retagged['sig']);
            return self::frames('rpc',
                // the old content under a new e tag, unsigned
                $retagged,
                // the same, keeping the old reply's real id and signature
                [...$small, 'tags' => [['e', $id]]],
                // the same, with a signature by some other key
                [...self::signedBy(str_repeat('3', 64), 23195, [['e', $id]], $small['content']), 'pubkey' => $small['pubkey']],
                // the wallet's real reply to THIS request
                $this->reply($id, 'make_invoice', ['invoice' => 'lnbc100u1real', 'payment_hash' => str_repeat('b', 64), 'amount' => 10_000_000]));
        });
        $rpc = new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $socket));
        $result = $rpc->execute(new Nip47Command('make_invoice', ['amount' => 10_000_000]));
        self::assertSame(str_repeat('b', 64), $result->payment_hash, 'only the signed reply to this request is read');
        self::assertSame(10_000_000, $result->amount);
    }

    public function testAMintWhoseOnlyRepliesAreForgedNeverReadsOne(): void
    {
        $connection = $this->connection();
        $small = $this->reply(str_repeat('0', 64), 'make_invoice', ['invoice' => 'lnbc10n1small', 'payment_hash' => str_repeat('a', 64), 'amount' => 1000]);
        $socket = new ScriptedRelaySocket(static function (array $message) use ($small): string {
            return $message[0] === 'EVENT' ? self::frames('rpc', [...$small, 'tags' => [['e', $message[1]['id']]]]) : '';
        });
        $rpc = new RelayRpcClient($connection, new RelayConnector(['wss://only.invalid'], static fn () => $socket), timeoutSeconds: 0.5);
        $this->expectException(WalletUnavailableError::class);
        $rpc->execute(new Nip47Command('make_invoice', ['amount' => 10_000_000]));
    }

    public function testAnUnsignedInfoEventCannotChooseTheEncryption(): void
    {
        $connection = $this->connection();
        $forged = ['kind' => 13194, 'pubkey' => $connection['wallet_pubkey'], 'created_at' => time(), 'tags' => [['encryption', 'nip04']],
            'content' => 'make_invoice list_transactions', 'id' => str_repeat('0', 64), 'sig' => str_repeat('0', 128)];
        $real = self::signed(13194, [['encryption', 'nip44_v2 nip04'], ['notifications', 'payment_received']], 'make_invoice list_transactions get_info');
        // The get_info reply is NIP-44: only the signed event can have chosen that.
        $socket = $this->infoRelay([$forged, $real], ['make_invoice', 'list_transactions', 'get_info'], 'nip44_v2');
        $rpc = new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $socket), timeoutSeconds: 2.0);
        $info = $rpc->info();
        self::assertSame('nip44_v2', $rpc->encryption());
        self::assertSame(['nip44_v2', 'nip04'], $info['encryption']);
        self::assertSame(['payment_received'], $info['notifications']);
        self::assertContains('get_info', $info['methods']);
    }

    public function testReceiveOnlyIsProvedFromThisConnectionsGetInfoNotTheServiceWideEvent(): void
    {
        $connection = $this->connection();
        // A multi-tenant hub: the service-wide event lists spend methods, this connection's get_info does not.
        $hub = self::signed(13194, [['encryption', 'nip44_v2']], 'pay_invoice make_invoice list_transactions get_info get_balance');
        $socket = $this->infoRelay([$hub], ['make_invoice', 'list_transactions', 'get_info'], 'nip44_v2');
        $info = (new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $socket)))->info();
        $summary = \OpenReceive\Nwc\Info::summarize($info);
        self::assertSame(['make_invoice', 'list_transactions', 'get_info'], $summary['methods']);
        self::assertFalse($summary['spend_capability_advertised']);
        self::assertSame('nip44_v2', $summary['encryption']);
        $getInfo = array_values(array_filter($socket->sent, static fn (array $message): bool => $message[0] === 'EVENT'));
        self::assertCount(1, $getInfo, 'get_info is always asked, even when the info event is there');

        // get_info itself advertising spend still fails closed in the preflight.
        $spend = $this->infoRelay([$hub], ['make_invoice', 'list_transactions', 'pay_invoice'], 'nip44_v2');
        $info = (new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $spend)))->info();
        self::assertSame(['pay_invoice'], array_values(array_intersect(\OpenReceive\Nwc\Info::summarize($info)['methods'], \OpenReceive\Nwc\Info::SPEND_METHODS)));

        // No info event at all: NIP-04, the NIP-47 baseline, and get_info's own list.
        $plain = $this->infoRelay([], ['make_invoice', 'list_transactions'], 'nip04');
        $rpc = new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $plain));
        $info = $rpc->info();
        self::assertSame('nip04', $rpc->encryption());
        self::assertSame(['make_invoice', 'list_transactions'], $info['methods']);
    }

    public function testAReplyWhoseETagCarriesARelayHintIsRead(): void
    {
        $connection = $this->connection();
        $socket = new ScriptedRelaySocket(fn (array $message): string => $message[0] === 'EVENT'
            ? self::frames('rpc', $this->reply($message[1]['id'], 'list_transactions', ['transactions' => []], 'nip04', ['e', $message[1]['id'], 'wss://first.invalid']))
            : '');
        $rpc = new RelayRpcClient($connection, new RelayConnector(['wss://only.invalid'], static fn () => $socket), timeoutSeconds: 1.0);
        $result = $rpc->execute(new Nip47Command('list_transactions', []));
        self::assertSame([], $result->transactions, 'a NIP-01 three-element e tag still names the request');
    }

    /**
     * Over the relay, a signed reply to this request that carries no result is
     * handed on as no result (null), never as an empty object: the client refuses
     * it for list_transactions, where an empty page would close unpaid attempts.
     */
    public function testAReplyWithNoResultIsHandedOnAsNoResult(): void
    {
        $connection = [...$this->connection(), 'relays' => ['wss://only.invalid']];
        foreach ([['result_type' => 'list_transactions'], ['result_type' => 'list_transactions', 'result' => null, 'error' => null]] as $body) {
            $socket = new ScriptedRelaySocket(static fn (array $message): string => $message[0] === 'EVENT'
                ? self::frames('rpc', StrictWallet::replyEvent($message[1], $body)) : '');
            $rpc = new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $socket), timeoutSeconds: 2.0);
            self::assertNull($rpc->execute(new Nip47Command('list_transactions', [])));
            self::assertSame(1, $socket->dispatches, 'it is an answer: nothing is sent again');
        }
        // An empty result object is a result.
        $socket = new ScriptedRelaySocket(static fn (array $message): string => $message[0] === 'EVENT'
            ? self::frames('rpc', StrictWallet::replyEvent($message[1], ['result_type' => 'list_transactions', 'result' => new \stdClass()])) : '');
        $raw = (new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $socket)))->execute(new Nip47Command('list_transactions', []));
        self::assertNotNull($raw);
        self::assertSame(['transactions' => []], \OpenReceive\Nwc\Requests::normalizeListTransactionsResponse($raw));
    }

    public function testACommandWithNoParamsIsSentAsAnObjectNotAList(): void
    {
        // PHP writes an empty array as [] and NIP-47's params is an object. From 0.6.8
        // through 0.6.10 the preflight's get_info went out as "params":[]; a wallet that
        // checked the shape (Rizful, until 2026-12-16) refused it, and no PHP host could connect it.
        self::assertSame('{"method":"get_info","params":{}}', json_encode((new Nip47Command('get_info', []))->toArray(), JSON_THROW_ON_ERROR));
        self::assertSame('{"method":"list_transactions","params":{"limit":20}}', json_encode((new Nip47Command('list_transactions', ['limit' => 20]))->toArray(), JSON_THROW_ON_ERROR));

        // On the wire, as the wallet decrypts it: the preflight's get_info, in both encryptions.
        $connection = $this->connection();
        foreach (['nip04' => [], 'nip44_v2' => [self::signed(13194, [['encryption', 'nip44_v2']], 'make_invoice list_transactions get_info')]] as $encryption => $infoEvents) {
            $socket = $this->infoRelay($infoEvents, ['make_invoice', 'list_transactions', 'get_info'], $encryption);
            (new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $socket)))->info();
            self::assertSame(['{"method":"get_info","params":{}}'], self::requestsSent($socket), $encryption);
        }

        // A history page asked for with no filters.
        $socket = new ScriptedRelaySocket(fn (array $message): string => $message[0] === 'EVENT'
            ? $this->response($message[1], 'list_transactions', ['transactions' => []]) : '');
        (new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $socket)))->execute(new Nip47Command('list_transactions', []));
        self::assertSame(['{"method":"list_transactions","params":{}}'], self::requestsSent($socket));
    }

    public function testTheScriptedWalletRefusesWhatAStrictWalletRefuses(): void
    {
        // Rizful's answers as measured on 2026-12-16, before it chose to read [] as no params.
        // The test wallets used to answer whatever was sent.
        foreach (['{"method":"get_info","params":{}}', '{"method":"get_info","params":null}', '{"method":"get_info"}', '{"method":"list_transactions","params":{"limit":1}}'] as $served) {
            self::assertNull(StrictWallet::refusal($served), $served);
        }
        foreach (['{"method":"get_info","params":[]}', '{"method":"list_transactions","params":[]}', '{"method":"get_info","params":[1]}', '{"method":"get_info","params":"x"}'] as $refused) {
            self::assertSame(StrictWallet::INVALID_REQUEST, StrictWallet::refusal($refused), $refused);
        }
        self::assertSame(StrictWallet::INVALID_REQUEST, StrictWallet::refusal('not json'));
        self::assertSame(StrictWallet::INVALID_REQUEST, StrictWallet::refusal('["get_info"]'));

        // And a client that still sent the list would be refused by every scripted wallet here.
        $connection = [...$this->connection(), 'relays' => ['wss://only.invalid']];
        $request = new \dsbaars\nostr\Nip47\Event\RequestEvent(new \dsbaars\nostr\Nip47\Command\GetInfoCommand(), $connection['client_secret'], $connection['wallet_pubkey']);
        (new Sign())->signEvent($request, $connection['client_secret']);
        $sent = json_decode($request->toJson(), true, flags: JSON_THROW_ON_ERROR);
        self::assertSame('{"method":"get_info","params":[]}', StrictWallet::plainRequest($sent), 'the library\'s own command still writes the list');
        $answer = json_decode($this->response($sent, 'get_info', ['methods' => ['make_invoice']]), true, flags: JSON_THROW_ON_ERROR);
        $plain = Nip04::decrypt($answer[2]['content'], $connection['client_secret'], $connection['wallet_pubkey']);
        self::assertSame(StrictWallet::INVALID_REQUEST, json_decode($plain, true, flags: JSON_THROW_ON_ERROR));
    }

    public function testAWalletRefusalLabelledErrorIsRaisedAtOnceWithItsCodeAndMessage(): void
    {
        $connection = [...$this->connection(), 'relays' => ['wss://only.invalid']];
        foreach (['get_info', 'list_transactions', 'make_invoice'] as $method) {
            // What Rizful sent for a request it would not run: the label is "error", not the method.
            // The client read only replies labelled with the method, so it waited out the whole
            // relay budget and reported a relay that did not answer.
            $socket = new ScriptedRelaySocket(static fn (array $message): string => $message[0] === 'EVENT'
                ? self::frames('rpc', StrictWallet::replyEvent($message[1], StrictWallet::INVALID_REQUEST)) : '');
            $rpc = new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $socket), timeoutSeconds: 8.0);
            $started = microtime(true);
            try {
                $rpc->execute(new Nip47Command($method, $method === 'make_invoice' ? ['amount' => 1000] : []));
                self::fail("{$method}: the refusal was not raised");
            } catch (NwcRequestError $error) {
                self::assertSame('INVALID_REQUEST', $error->errorCode(), $method);
                self::assertSame('Invalid request format', $error->getMessage(), $method);
            }
            self::assertLessThan(2.0, microtime(true) - $started, "{$method}: the wallet's answer is read when it arrives, not after the relay budget");
            self::assertSame(1, $socket->dispatches, "{$method}: a refusal is an answer, so nothing is sent again");
        }
    }

    public function testARefusalLabelledWithItsMethodIsRaisedAndAnotherMethodsResultIsSkipped(): void
    {
        $connection = [...$this->connection(), 'relays' => ['wss://only.invalid']];
        // NIP-47's own error shape: result_type is the method.
        $socket = new ScriptedRelaySocket(static fn (array $message): string => $message[0] === 'EVENT'
            ? self::frames('rpc', StrictWallet::replyEvent($message[1], ['result_type' => 'list_transactions', 'error' => ['code' => 'RATE_LIMITED', 'message' => 'slow down'], 'result' => null])) : '');
        try {
            (new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $socket)))->execute(new Nip47Command('list_transactions', []));
            self::fail('the refusal was not raised');
        } catch (NwcRequestError $error) {
            self::assertSame('RATE_LIMITED', $error->errorCode());
            self::assertSame('slow down', $error->getMessage());
        }

        // A result under another method's label is not this request's answer; "error": null is not a refusal.
        $socket = new ScriptedRelaySocket(static fn (array $message): string => $message[0] === 'EVENT'
            ? self::frames('rpc',
                StrictWallet::replyEvent($message[1], ['result_type' => 'get_balance', 'result' => ['balance' => 1], 'error' => null]),
                StrictWallet::replyEvent($message[1], ['result_type' => 'list_transactions', 'result' => ['transactions' => []], 'error' => null])) : '');
        $result = (new RelayRpcClient($connection, new RelayConnector($connection['relays'], static fn () => $socket)))->execute(new Nip47Command('list_transactions', []));
        self::assertSame([], $result->transactions);
    }

    public function testNotificationsAreSignedAndOfTheNegotiatedKind(): void
    {
        $connection = $this->connection();
        $clientPubkey = (new Key())->getPublicKey($connection['client_secret']);
        $payload = static fn (int $settledAt): string => json_encode(['notification_type' => 'payment_received',
            'notification' => ['payment_hash' => str_repeat('a', 64), 'settled_at' => $settledAt]], JSON_THROW_ON_ERROR);
        $nip44 = static fn (string $plain): string => Nip44::encrypt($plain, Nip44::getConversationKey(str_repeat('1', 64), $clientPubkey));
        $unsigned = self::signed(23197, [['p', $clientPubkey]], $nip44($payload(1)));
        unset($unsigned['sig']);
        $nip04Twin = self::signed(23196, [['p', $clientPubkey]], Nip04::encrypt($payload(2), str_repeat('1', 64), $clientPubkey));
        $real = self::signed(23197, [['p', $clientPubkey]], $nip44($payload(3)));
        $socket = new ScriptedRelaySocket(static fn (array $message): string => $message[0] === 'REQ'
            ? self::frames($message[1], $unsigned, $nip04Twin, $real) : '');
        $listener = new NotificationListener($connection, connector: new RelayConnector($connection['relays'], static fn () => $socket), encryption: 'nip44_v2');
        $received = [];
        $listener->listen(function (array $notification) use ($listener, &$received): void { $received[] = $notification; $listener->stop(); });
        self::assertSame([23197], $socket->sent[0][2]['kinds'], 'only the negotiated kind is requested');
        self::assertCount(1, $received);
        self::assertSame(3, $received[0]['notification']['settled_at'], 'the unsigned event and the NIP-04 twin are dropped');
    }

    public function testARelayThatNeverFinishesAMessageIsDroppedNotBufferedWithoutEnd(): void
    {
        $connection = $this->connection();
        // A relay is not trusted: this one opens a message and keeps sending. The socket hands
        // it over in large pieces so the test stays fast; the listener only counts what it holds.
        $socket = new UnfinishedMessageRelaySocket(NotificationListener::MAX_BUFFERED_BYTES + 1);
        $listener = new NotificationListener($connection, connector: new RelayConnector($connection['relays'], static fn () => $socket), encryption: 'nip44_v2');
        $received = [];
        try {
            $listener->listen(static function (array $notification) use (&$received): void { $received[] = $notification; });
            self::fail('the listener kept reading');
        } catch (\RuntimeException $error) {
            self::assertStringContainsString('without finishing a message', $error->getMessage());
        }
        self::assertSame([], $received);
        self::assertTrue($socket->closed, 'the socket is closed, so the worker subscribes again');
    }

    /** @return array<string, mixed> */
    private static function signedBy(string $secret, int $kind, array $tags, string $content): array
    {
        $event = new Event();
        $event->setKind($kind);
        $event->setTags($tags);
        $event->setContent($content);
        (new Sign())->signEvent($event, $secret);
        return json_decode($event->toJson(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function testFirstRelayRefusesAndHistoryRpcUsesAuthenticatedSecondRelay(): void
    {
        $calls = [];
        $timeouts = [];
        $socket = new ScriptedRelaySocket(function (array $message): string {
            return $message[0] === 'EVENT' ? $this->response($message[1], 'list_transactions', ['transactions' => [['payment_hash' => str_repeat('a', 64), 'settled_at' => 1234]]]) : '';
        });
        $connection = $this->connection();
        $connector = new RelayConnector($connection['relays'], function (string $relay, float $timeout) use (&$calls, &$timeouts, $socket) {
            $calls[] = $relay;
            $timeouts[] = $timeout;
            if (count($calls) === 1) throw new \RuntimeException('connection refused');
            return $socket;
        });
        $rpc = new RelayRpcClient($connection, $connector);
        $result = $rpc->execute(new Nip47Command('list_transactions', ['limit' => 20]));
        self::assertSame(1234, $result->transactions[0]->settled_at);
        self::assertSame($connection['relays'], $calls);
        // Of the 8 s deadline the first of two relays may take a third: the second relay and the request share the rest.
        self::assertEqualsWithDelta(8.0 / 3, $timeouts[0], 0.1);
        // The first refused at once, so the second gets the full handshake and still leaves half for the request.
        self::assertEqualsWithDelta(RelayConnector::HANDSHAKE_SECONDS, $timeouts[1], 0.1);
        self::assertLessThanOrEqual(RelayConnector::HANDSHAKE_SECONDS, $timeouts[1]);
        self::assertSame(1, $socket->dispatches);
        self::assertFalse($socket->closed, 'kept open for the next history page');
        self::assertNotEmpty($socket->sent[1][1]['sig'], 'the request is signed');
        unset($rpc);
        self::assertTrue($socket->closed);
    }

    public function testLostInvoiceResponseNeverDispatchesAnotherMint(): void
    {
        $calls = 0;
        $socket = new ScriptedRelaySocket(static fn (): string => '', disconnectAfterDispatch: true);
        $connection = $this->connection();
        $connector = new RelayConnector($connection['relays'], function () use (&$calls, $socket) { $calls++; return $socket; });
        try {
            (new RelayRpcClient($connection, $connector))->execute(new Nip47Command('make_invoice', ['amount' => 1000]));
            self::fail('uncertain mint must fail');
        } catch (WalletUnavailableError $error) {
            self::assertTrue($error->retryable);
            self::assertStringContainsString('uncertain after dispatch', $error->getMessage());
        }
        self::assertSame(1, $calls);
        self::assertSame(1, $socket->dispatches);
        self::assertTrue($socket->closed);
    }

    public function testReadOnlyDisconnectFailsOverAndClosesEverySocket(): void
    {
        $first = new ScriptedRelaySocket(static fn (): string => '', disconnectAfterDispatch: true);
        $second = new ScriptedRelaySocket(fn (array $message): string => $message[0] === 'EVENT' ? $this->response($message[1], 'list_transactions', ['transactions' => []]) : '');
        $sockets = [$first, $second];
        $connection = $this->connection();
        $connector = new RelayConnector($connection['relays'], static function () use (&$sockets) { return array_shift($sockets); });
        self::assertEquals((object) ['transactions' => []], (new RelayRpcClient($connection, $connector))->execute(new Nip47Command('list_transactions', [])));
        self::assertTrue($first->closed);
        self::assertTrue($second->closed);
        self::assertSame([], $sockets);
    }

    public function testReadOnlyExchangesShareOneSocketAndAMintOpensItsOwn(): void
    {
        $connection = $this->connection();
        $sockets = [];
        $connector = new RelayConnector($connection['relays'], function () use (&$sockets): ScriptedRelaySocket {
            return $sockets[] = new ScriptedRelaySocket(fn (array $message): string => $message[0] === 'EVENT'
                ? $this->response($message[1], 'list_transactions', ['transactions' => []]) : '');
        });
        $rpc = new RelayRpcClient($connection, $connector, timeoutSeconds: 0.3);
        foreach ([1, 2, 3] as $page) {
            $rpc->execute(new Nip47Command('list_transactions', ['offset' => $page * 20]));
        }
        self::assertCount(1, $sockets, 'one reconcile pass, one relay connection');
        self::assertSame(3, $sockets[0]->dispatches);
        self::assertSame(3, count(array_filter($sockets[0]->sent, static fn (array $m): bool => $m[0] === 'CLOSE')), 'each page ends its own subscription');
        self::assertFalse($sockets[0]->closed);

        try {
            $rpc->execute(new Nip47Command('make_invoice', ['amount' => 1000]));
            self::fail('the scripted relay never answers a mint');
        } catch (WalletUnavailableError) {
        }
        self::assertCount(2, $sockets, 'a mint never rides the kept socket');
        self::assertTrue($sockets[1]->closed);
        self::assertSame(3, $sockets[0]->dispatches);

        $rpc->execute(new Nip47Command('list_transactions', []));
        self::assertCount(2, $sockets);
        self::assertSame(4, $sockets[0]->dispatches);
        unset($rpc);
        self::assertTrue($sockets[0]->closed, 'the kept socket closes with the client');
    }

    public function testAKeptSocketTheRelayDroppedFailsOverWithoutSpendingTheRelaysTurn(): void
    {
        $connection = [...$this->connection(), 'relays' => ['wss://only.invalid']];
        $reply = fn (array $message): string => $message[0] === 'EVENT' ? $this->response($message[1], 'list_transactions', ['transactions' => []]) : '';
        $sockets = [new ScriptedRelaySocket($reply, dropAfterDispatches: 1), new ScriptedRelaySocket($reply)];
        $opened = [];
        $connector = new RelayConnector($connection['relays'], static function () use (&$sockets, &$opened) { return $opened[] = array_shift($sockets); });
        $rpc = new RelayRpcClient($connection, $connector);
        $rpc->execute(new Nip47Command('list_transactions', []));
        // The only relay dropped the idle socket; the next page reconnects instead of failing.
        self::assertEquals((object) ['transactions' => []], $rpc->execute(new Nip47Command('list_transactions', [])));
        self::assertCount(2, $opened);
        self::assertTrue($opened[0]->closed);
        self::assertSame(1, $opened[1]->dispatches);
    }

    public function testConnectionFailureAndCancellationHaveBoundedAttempts(): void
    {
        $calls = 0;
        $connector = new RelayConnector($this->connection()['relays'], static function () use (&$calls) { $calls++; throw new \RuntimeException('offline'); });
        // One second is too short for a second round after the pause: each relay is tried once.
        try { $connector->open(microtime(true) + 1); self::fail('offline'); } catch (WalletUnavailableError) { }
        self::assertSame(2, $calls);
        $calls = 0;
        try { $connector->open(microtime(true) + 1, cancelled: static function () use (&$calls): bool { return $calls > 0; }); self::fail('cancelled'); } catch (WalletUnavailableError) { }
        self::assertSame(1, $calls);

        // Cancellation also ends the pause before a retry at once.
        $calls = 0;
        $only = new RelayConnector(['wss://only.invalid'], static function () use (&$calls) { $calls++; throw new \RuntimeException('offline'); });
        $started = microtime(true);
        try { $only->open($started + 8, cancelled: static function () use (&$calls): bool { return $calls > 0; }); self::fail('cancelled'); } catch (WalletUnavailableError) { }
        self::assertSame(1, $calls);
        self::assertLessThan(RelayConnector::RETRY_PAUSE_SECONDS, microtime(true) - $started);
    }

    public function testTheOnlyRelayGetsAHandshakeLongEnoughForASlowHost(): void
    {
        // Handshakes to a one-relay wallet measured up to 3.24 s from a shop container; one second failed them.
        $timeouts = [];
        $socket = new ScriptedRelaySocket(static fn (): string => '');
        $connector = new RelayConnector(['wss://only.invalid'], static function (string $relay, float $timeout) use (&$timeouts, $socket) {
            $timeouts[] = $timeout;
            return $socket;
        });
        self::assertSame($socket, $connector->open(microtime(true) + 8.0));
        self::assertCount(1, $timeouts);
        self::assertGreaterThanOrEqual(3.5, $timeouts[0]);
        self::assertLessThanOrEqual(RelayConnector::HANDSHAKE_SECONDS, $timeouts[0]);
    }

    public function testTheOnlyRelayIsTriedAgainAfterAFailedHandshake(): void
    {
        $calls = [];
        $socket = new ScriptedRelaySocket(static fn (): string => '');
        $connector = new RelayConnector(['wss://only.invalid'], static function (string $relay, float $timeout) use (&$calls, $socket) {
            $calls[] = [$relay, $timeout, microtime(true)];
            // The first handshake ends as a timed-out one does: with an exception.
            if (count($calls) === 1) throw new \RuntimeException('Connection timed out');
            return $socket;
        });
        self::assertSame($socket, $connector->open(microtime(true) + 8.0));
        self::assertCount(2, $calls);
        self::assertSame('wss://only.invalid', $calls[1][0]);
        self::assertGreaterThanOrEqual(RelayConnector::MIN_RETRY_SECONDS, $calls[1][1]);
        self::assertGreaterThanOrEqual(RelayConnector::RETRY_PAUSE_SECONDS - 0.01, $calls[1][2] - $calls[0][2], 'paused before the retry');
    }

    public function testAMintThroughTheOnlyRelaySurvivesAFailedHandshake(): void
    {
        $connection = [...$this->connection(), 'relays' => ['wss://only.invalid']];
        $socket = new ScriptedRelaySocket(fn (array $message): string => $message[0] === 'EVENT'
            ? $this->response($message[1], 'make_invoice', ['invoice' => 'lnbc1test', 'payment_hash' => str_repeat('b', 64)]) : '');
        $calls = 0;
        $connector = new RelayConnector($connection['relays'], static function () use (&$calls, $socket) {
            if (++$calls === 1) throw new \RuntimeException('Connection timed out');
            return $socket;
        });
        $result = (new RelayRpcClient($connection, $connector))->execute(new Nip47Command('make_invoice', ['amount' => 1000]));
        self::assertSame(str_repeat('b', 64), $result->payment_hash);
        self::assertSame(2, $calls);
        self::assertSame(1, $socket->dispatches, 'nothing was dispatched before the handshake succeeded');
    }

    public function testADeadFirstRelayLeavesTheSecondAHandshakeAndTimeForTheRequest(): void
    {
        $timeouts = [];
        $socket = new ScriptedRelaySocket(static fn (): string => '');
        $connector = new RelayConnector($this->connection()['relays'], static function (string $relay, float $timeout) use (&$timeouts, $socket) {
            $timeouts[] = $timeout;
            if (count($timeouts) === 1) {
                // A black-holed relay uses its whole handshake budget.
                usleep((int) ($timeout * 1_000_000));
                throw new \RuntimeException('Connection timed out');
            }
            return $socket;
        });
        $deadline = microtime(true) + 1.5;
        self::assertSame($socket, $connector->open($deadline));
        self::assertEqualsWithDelta(0.5, $timeouts[0], 0.05);
        self::assertEqualsWithDelta(0.5, $timeouts[1], 0.05);
        // Had the second handshake used all of its budget, as much again is left for the request.
        self::assertGreaterThanOrEqual($timeouts[1] - 0.05, $deadline - microtime(true) - $timeouts[1]);
    }

    public function testARelayThatRefusesAtOnceIsRetriedWithPausesUntilTheDeadline(): void
    {
        $times = [];
        $ticks = 0;
        $connector = new RelayConnector(['wss://only.invalid'], static function () use (&$times) {
            $times[] = microtime(true);
            throw new \RuntimeException('connection refused');
        });
        $started = microtime(true);
        try {
            $connector->open($started + 3.0, static function () use (&$ticks): void { $ticks++; });
            self::fail('offline');
        } catch (WalletUnavailableError $error) {
            self::assertSame('Configured NWC relays are unavailable.', $error->getMessage());
        }
        // 0 s, then after 0.25 s and 0.5 s pauses; after a 1 s pause the retry's share would be under MIN_RETRY_SECONDS.
        self::assertCount(3, $times);
        self::assertSame(3, $ticks, 'the idle tick runs on every attempt');
        self::assertGreaterThanOrEqual(RelayConnector::RETRY_PAUSE_SECONDS - 0.01, $times[1] - $times[0]);
        self::assertGreaterThanOrEqual(2 * RelayConnector::RETRY_PAUSE_SECONDS - 0.01, $times[2] - $times[1]);
        self::assertLessThan($started + 1.0, microtime(true), 'gave up without sleeping out the deadline');
    }

    public function testNotificationsFailOverAuthenticateAndCloseOnStop(): void
    {
        $connection = $this->connection();
        $plain = json_encode(['notification_type' => 'payment_received', 'notification' => ['payment_hash' => str_repeat('a', 64), 'settled_at' => 1234]], JSON_THROW_ON_ERROR);
        $event = self::signed(23196, [], Nip04::encrypt($plain, str_repeat('1', 64), (new Key())->getPublicKey($connection['client_secret'])));
        $socket = new ScriptedRelaySocket(static fn (array $message): string => $message[0] === 'REQ'
            ? json_encode(['EVENT', $message[1], [...$event, 'pubkey' => str_repeat('f', 64)]], JSON_THROW_ON_ERROR) . json_encode(['EVENT', $message[1], $event], JSON_THROW_ON_ERROR) : '');
        $calls = 0;
        $connector = new RelayConnector($connection['relays'], static function () use (&$calls, $socket) {
            if (++$calls === 1) throw new \RuntimeException('offline first relay');
            return $socket;
        });
        $listener = new NotificationListener($connection, connector: $connector);
        $received = [];
        $listener->listen(function (array $notification) use ($listener, &$received): void { $received[] = $notification; $listener->stop(); });
        self::assertCount(1, $received, 'wrong author ignored; one subscription callback');
        self::assertSame(1234, $received[0]['notification']['settled_at']);
        self::assertSame(2, $calls);
        self::assertTrue($socket->closed);
    }
}

final class ScriptedRelaySocket extends Stream
{
    public array $sent = [];
    public int $dispatches = 0;
    public bool $closed = false;
    private string $inbound = '';
    private readonly \Closure $reply;

    /** @param int|null $dropAfterDispatches answer this many requests, then go silent and report EOF (a relay dropping the socket) */
    public function __construct(callable $reply, private readonly bool $disconnectAfterDispatch = false, private readonly ?int $dropAfterDispatches = null)
    {
        parent::__construct(fopen('php://temp', 'r+'));
        $this->reply = \Closure::fromCallable($reply);
    }

    public function write($string): int
    {
        $message = json_decode($string, true, flags: JSON_THROW_ON_ERROR);
        $this->sent[] = $message;
        if ($message[0] === 'EVENT') $this->dispatches++;
        if (!$this->dropped()) $this->inbound .= ($this->reply)($message);
        return strlen($string);
    }

    private function dropped(): bool
    {
        return $this->dropAfterDispatches !== null && $this->dispatches > $this->dropAfterDispatches;
    }

    public function read($length): string
    {
        $next = substr($this->inbound, 0, $length);
        $this->inbound = substr($this->inbound, strlen($next));
        return $next;
    }

    public function eof(): bool { return ($this->disconnectAfterDispatch && $this->dispatches > 0) || $this->dropped(); }
    public function close(): void { $this->closed = true; parent::close(); }
}

/** A relay that answers the subscription with the start of one message, of the given size, and never ends it. */
final class UnfinishedMessageRelaySocket extends Stream
{
    public bool $closed = false;
    private string $inbound = '';

    public function __construct(private readonly int $bytes)
    {
        parent::__construct(fopen('php://temp', 'r+'));
    }

    public function write($string): int
    {
        $message = json_decode($string, true, flags: JSON_THROW_ON_ERROR);
        if ($message[0] === 'REQ') {
            $this->inbound .= '["EVENT","' . $message[1] . '",{"content":"' . str_repeat('a', $this->bytes);
        }
        return strlen($string);
    }

    /** All of it at once, whatever was asked for: the listener's bound is on what it holds. */
    public function read($length): string
    {
        $next = $this->inbound;
        $this->inbound = '';
        return $next;
    }

    public function eof(): bool { return false; }
    public function close(): void { $this->closed = true; parent::close(); }
}
