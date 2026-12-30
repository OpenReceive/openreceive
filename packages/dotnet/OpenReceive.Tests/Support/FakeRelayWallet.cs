using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging.Abstractions;
using NBitcoin.Secp256k1;
using NNostr.Client;
using NNostr.Client.Protocols;
using OpenReceive.Wallet;

namespace OpenReceive.Tests;

/// <summary>
/// An in-memory relay with a wallet behind it, as an NNostr <see cref="INostrClient"/>: the real
/// <see cref="NwcRelayTransport"/> signs, encrypts and publishes each request, and the wallet
/// answers with a signed, NIP-44 encrypted reply whose plaintext the test chooses. No socket.
/// </summary>
public sealed class FakeRelayWallet : INostrClient
{
    private readonly ECPrivKey _walletKey = NewKey();
    private readonly string _secret = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
    private readonly ConcurrentDictionary<string, NostrSubscriptionFilter[]> _subscriptions = new();
    private readonly ConcurrentDictionary<string, int> _requests = new(StringComparer.Ordinal);

    /// <summary>The info event's method list (kind 13194 content).</summary>
    public string InfoMethods { get; set; } = "make_invoice list_transactions get_info";

    /// <summary>method, params → the reply plaintext. The default answers get_info with the info event's methods.</summary>
    public Func<string, JsonObject, string> Reply { get; set; }

    /// <summary>
    /// When set, the relay answers the info subscription with a newer kind 13194 event signed
    /// by somebody else first, naming NIP-04 only: a relay's filter is a courtesy, not a check.
    /// </summary>
    public bool RelayServesAStrangersInfoEvent { get; set; }

    /// <summary>When set, replies are encrypted to this key instead of the wallet's: the client cannot decrypt them.</summary>
    public bool EncryptWithWrongKey { get; set; }

    /// <summary>
    /// When set, the relay answers the info subscription first with a newer kind 13194 event
    /// that names the wallet as its author but was signed by somebody else.
    /// </summary>
    public bool RelayServesAnInfoEventForgedInTheWalletsName { get; set; }

    /// <summary>An event a relay hands back under the reply subscription that the wallet never sent for this request.</summary>
    public enum Forgery
    {
        None,
        /// <summary>Names the wallet as its author and this request in its e tag; the id is right, the signature is another key's.</summary>
        SignedByAnotherKey,
        /// <summary>The wallet's own signed reply to another request, with the e tag rewritten to this request: the id no longer matches.</summary>
        IdDoesNotMatchContent,
        /// <summary>The wallet's own signed reply, id and signature in order, to another request.</summary>
        AnswersAnotherRequest,
    }

    /// <summary>The forged event the relay delivers BEFORE the wallet's own reply. Its content is encrypted as the wallet encrypts, so only the checks on the event stand between it and the caller.</summary>
    public Forgery ForgedReplyFirst { get; set; }

    /// <summary>method → the plaintext the forged event carries.</summary>
    public Func<string, string> ForgedReply { get; set; } = method =>
        new JsonObject { ["result_type"] = method, ["result"] = new JsonObject { ["forged"] = true } }.ToJsonString();

    /// <summary>When set, the wallet's own reply never arrives: only what the relay made up does.</summary>
    public bool WithholdTheWalletsReply { get; set; }

    public FakeRelayWallet()
    {
        Reply = (method, _) => method == "get_info"
            ? new JsonObject { ["result_type"] = "get_info", ["result"] = new JsonObject { ["methods"] = new JsonArray(InfoMethods.Split(' ').Select(m => (JsonNode?)m).ToArray()) } }.ToJsonString()
            : new JsonObject { ["result_type"] = method, ["error"] = new JsonObject { ["code"] = "NOT_IMPLEMENTED", ["message"] = "not scripted" } }.ToJsonString();
    }

    public string WalletPubkey => _walletKey.CreateXOnlyPubKey().ToHex();

    /// <summary>When set, the connection code spells the wallet's key in capitals.</summary>
    public bool UppercaseWalletKeyInTheCode { get; set; }

    /// <summary>The authors the client's last info subscription asked the relay for.</summary>
    public string[]? InfoFilterAuthors { get; private set; }

    public NwcUri Uri => NwcUri.Parse(
        $"nostr+walletconnect://{(UppercaseWalletKeyInTheCode ? WalletPubkey.ToUpperInvariant() : WalletPubkey)}?relay=wss%3A%2F%2Frelay.example.test&secret={_secret}");

    public int Requests(string method) => _requests.GetValueOrDefault(method);

    /// <summary>The production client over this relay.</summary>
    public NwcReceiveClient Client(TimeSpan? requestTimeout = null) => new(Uri, Transport(requestTimeout));

    /// <summary>The production relay transport over this relay.</summary>
    public NwcRelayTransport Transport(TimeSpan? requestTimeout = null) => new(
        (_, _) => Task.FromResult<(INostrClient, IDisposable)>((this, new NoLease())), Uri, NullLogger.Instance, requestTimeout ?? TimeSpan.FromSeconds(5));

    /// <summary>
    /// The reply plaintext for one decrypted request. A wallet that checks the request shape, as
    /// the Go suite's test wallet does: params is a JSON object, and anything else (an array,
    /// null, no params at all) is refused before the method runs.
    /// </summary>
    public string Answer(JsonObject request)
    {
        var method = request["method"]!.GetValue<string>();
        _requests.AddOrUpdate(method, 1, (_, n) => n + 1);
        return request["params"] is JsonObject parameters
            ? Reply(method, parameters)
            : """{"result_type":"error","error":{"code":"INVALID_REQUEST","message":"Invalid request format"},"result":null}""";
    }

    public Task CreateSubscription(string subscriptionId, NostrSubscriptionFilter[] filters, CancellationToken token = default)
    {
        _subscriptions[subscriptionId] = filters;
        if (filters.Any(f => f.Kinds?.Contains(NIP47.InfoEvent) == true))
        {
            InfoFilterAuthors = filters.SelectMany(f => f.Authors ?? Array.Empty<string>()).ToArray();
            var info = new NostrEvent { Kind = NIP47.InfoEvent, Content = InfoMethods, CreatedAt = DateTimeOffset.UtcNow };
            info.SetTag(NIP47.EncryptionTag, NIP47.EncryptionSchemeNip44V2);
            if (RelayServesAStrangersInfoEvent || RelayServesAnInfoEventForgedInTheWalletsName)
            {
                var stranger = NewKey();
                var forged = new NostrEvent { Kind = NIP47.InfoEvent, Content = "pay_invoice", CreatedAt = DateTimeOffset.UtcNow.AddHours(1) };
                forged.SetTag(NIP47.EncryptionTag, "nip04");
                forged.PublicKey = RelayServesAnInfoEventForgedInTheWalletsName ? WalletPubkey : stranger.CreateXOnlyPubKey().ToHex();
                forged.Id = forged.ComputeId();
                forged.Signature = forged.ComputeSignature(stranger);
                EventsReceived?.Invoke(this, (subscriptionId, new[] { forged }));
            }
            EventsReceived?.Invoke(this, (subscriptionId, new[] { Sign(info) }));
            EoseReceived?.Invoke(this, subscriptionId);
        }
        return Task.CompletedTask;
    }

    public Task CloseSubscription(string subscriptionId, CancellationToken token = default)
    {
        _subscriptions.TryRemove(subscriptionId, out _);
        return Task.CompletedTask;
    }

    public Task PublishEvent(NostrEvent nostrEvent, CancellationToken token = default)
    {
        if (nostrEvent.Kind != NIP47.RequestEventKind) return Task.CompletedTask;
        var sender = nostrEvent.GetPublicKey();
        var request = JsonNode.Parse(NIP44.Decrypt(_walletKey, sender, nostrEvent.Content!))!.AsObject();
        var plaintext = Answer(request);
        var recipient = EncryptWithWrongKey ? NewKey().CreateXOnlyPubKey() : sender;
        var delivered = new List<NostrEvent>();
        if (ForgedReplyFirst != Forgery.None)
        {
            var forgedText = NIP44.Encrypt(_walletKey, sender, ForgedReply(request["method"]!.GetValue<string>()));
            var another = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
            switch (ForgedReplyFirst)
            {
                case Forgery.SignedByAnotherKey:
                    var forged = ReplyTo(nostrEvent.PublicKey, nostrEvent.Id, forgedText);
                    forged.PublicKey = WalletPubkey;
                    forged.Id = forged.ComputeId();
                    forged.Signature = forged.ComputeSignature(NewKey());
                    delivered.Add(forged);
                    break;
                case Forgery.IdDoesNotMatchContent:
                    var moved = Sign(ReplyTo(nostrEvent.PublicKey, another, forgedText));
                    moved.Tags.RemoveAll(tag => tag.TagIdentifier == "e");
                    moved.SetReferencedEvent(nostrEvent.Id);
                    delivered.Add(moved);
                    break;
                case Forgery.AnswersAnotherRequest:
                    delivered.Add(Sign(ReplyTo(nostrEvent.PublicKey, another, forgedText)));
                    break;
            }
        }
        if (!WithholdTheWalletsReply) delivered.Add(Sign(ReplyTo(nostrEvent.PublicKey, nostrEvent.Id, NIP44.Encrypt(_walletKey, recipient, plaintext))));
        foreach (var (id, filters) in _subscriptions)
        {
            if (filters.Any(f => f.Kinds?.Contains(NIP47.ResponseEventKind) == true)) EventsReceived?.Invoke(this, (id, delivered.ToArray()));
        }
        return Task.CompletedTask;
    }

    private static NostrEvent ReplyTo(string clientPubkey, string requestId, string content)
    {
        var reply = new NostrEvent { Kind = NIP47.ResponseEventKind, CreatedAt = DateTimeOffset.UtcNow, Content = content };
        reply.SetReferencedPublickKey(clientPubkey);
        reply.SetReferencedEvent(requestId);
        reply.SetTag(NIP47.EncryptionTag, NIP47.EncryptionSchemeNip44V2);
        return reply;
    }

    private static ECPrivKey NewKey() => NostrExtensions.ParseKey(Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));

    private NostrEvent Sign(NostrEvent evt)
    {
        evt.PublicKey = WalletPubkey;
        evt.Id = evt.ComputeId();
        evt.Signature = evt.ComputeSignature(_walletKey);
        return evt;
    }

    public Task Disconnect() => Task.CompletedTask;
    public Task Connect(CancellationToken token = default) => Task.CompletedTask;
    public Task ConnectAndWaitUntilConnected(CancellationToken connectionCancellationToken = default) => Task.CompletedTask;
    public Task ConnectAndWaitUntilConnected(CancellationToken connectionCancellationToken, CancellationToken lifetimeCancellationToken) => Task.CompletedTask;
    public Task ListenForMessages() => Task.CompletedTask;

    public async IAsyncEnumerable<string> ListenForRawMessages()
    {
        await Task.CompletedTask;
        yield break;
    }

    public void Dispose()
    {
    }

#pragma warning disable CS0067 // the transport never listens to these
    public event EventHandler<string>? MessageReceived;
    public event EventHandler<string>? InvalidMessageReceived;
    public event EventHandler<string>? NoticeReceived;
    public event EventHandler<(string eventId, bool success, string messafe)>? OkReceived;
#pragma warning restore CS0067
    public event EventHandler<(string subscriptionId, NostrEvent[] events)>? EventsReceived;
    public event EventHandler<string>? EoseReceived;

    private sealed class NoLease : IDisposable
    {
        public void Dispose()
        {
        }
    }
}
