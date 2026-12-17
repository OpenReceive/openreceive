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
    private readonly ECPrivKey _walletKey = NostrExtensions.ParseKey(Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));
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

    public FakeRelayWallet()
    {
        Reply = (method, _) => method == "get_info"
            ? new JsonObject { ["result_type"] = "get_info", ["result"] = new JsonObject { ["methods"] = new JsonArray(InfoMethods.Split(' ').Select(m => (JsonNode?)m).ToArray()) } }.ToJsonString()
            : new JsonObject { ["result_type"] = method, ["error"] = new JsonObject { ["code"] = "NOT_IMPLEMENTED", ["message"] = "not scripted" } }.ToJsonString();
    }

    public string WalletPubkey => _walletKey.CreateXOnlyPubKey().ToHex();

    public NwcUri Uri => NwcUri.Parse($"nostr+walletconnect://{WalletPubkey}?relay=wss%3A%2F%2Frelay.example.test&secret={_secret}");

    public int Requests(string method) => _requests.GetValueOrDefault(method);

    /// <summary>The production client over this relay.</summary>
    public NwcReceiveClient Client() => new(Uri, new NwcRelayTransport(
        (_, _) => Task.FromResult<(INostrClient, IDisposable)>((this, new NoLease())), Uri, NullLogger.Instance, TimeSpan.FromSeconds(5)));

    public Task CreateSubscription(string subscriptionId, NostrSubscriptionFilter[] filters, CancellationToken token = default)
    {
        _subscriptions[subscriptionId] = filters;
        if (filters.Any(f => f.Kinds?.Contains(NIP47.InfoEvent) == true))
        {
            var info = new NostrEvent { Kind = NIP47.InfoEvent, Content = InfoMethods, CreatedAt = DateTimeOffset.UtcNow };
            info.SetTag(NIP47.EncryptionTag, NIP47.EncryptionSchemeNip44V2);
            if (RelayServesAStrangersInfoEvent)
            {
                var stranger = NostrExtensions.ParseKey(Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));
                var forged = new NostrEvent { Kind = NIP47.InfoEvent, Content = "pay_invoice", CreatedAt = DateTimeOffset.UtcNow.AddHours(1) };
                forged.SetTag(NIP47.EncryptionTag, "nip04");
                forged.PublicKey = stranger.CreateXOnlyPubKey().ToHex();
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
        var method = request["method"]!.GetValue<string>();
        _requests.AddOrUpdate(method, 1, (_, n) => n + 1);
        var reply = new NostrEvent { Kind = NIP47.ResponseEventKind, CreatedAt = DateTimeOffset.UtcNow };
        reply.SetReferencedPublickKey(nostrEvent.PublicKey);
        reply.SetReferencedEvent(nostrEvent.Id);
        reply.SetTag(NIP47.EncryptionTag, NIP47.EncryptionSchemeNip44V2);
        var recipient = EncryptWithWrongKey ? NostrExtensions.ParseKey(Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32))).CreateXOnlyPubKey() : sender;
        // A wallet that checks the request shape, as Rizful did until 2026-12-16: params is an
        // object (or absent), and anything else is refused before the method runs.
        var plaintext = request["params"] is null or JsonObject
            ? Reply(method, request["params"] as JsonObject ?? new JsonObject())
            : """{"result_type":"error","error":{"code":"INVALID_REQUEST","message":"Invalid request format"},"result":null}""";
        reply.Content = NIP44.Encrypt(_walletKey, recipient, plaintext);
        var signed = Sign(reply);
        foreach (var (id, filters) in _subscriptions)
        {
            if (filters.Any(f => f.Kinds?.Contains(NIP47.ResponseEventKind) == true)) EventsReceived?.Invoke(this, (id, new[] { signed }));
        }
        return Task.CompletedTask;
    }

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
