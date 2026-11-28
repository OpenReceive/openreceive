using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using NNostr.Client;
using OpenReceive.Nwc;
using OpenReceive.Support;

namespace OpenReceive.Wallet;

/// <summary>
/// The receive-only wallet client the engine drives. <see cref="NwcReceiveClient"/> binds it
/// to a real NWC connection; <c>OpenReceive.Testing.FakeWallet</c> is the in-process fake.
/// Receive APIs never expose a spend method. JSON in, JSON out, with the NIP-47 wire names.
/// </summary>
public interface IReceiveNwcClient
{
    /// <summary>
    /// The wallet's capability info (methods, encryption, notifications), read once at boot by
    /// the receive-only preflight.
    /// </summary>
    Task<JsonObject> PreflightAsync(CancellationToken cancellationToken = default);

    /// <summary>Mint an invoice from a NIP-47 make_invoice params object (amount in msats, description?, description_hash?, expiry?, metadata?).</summary>
    Task<JsonNode?> MakeInvoiceAsync(JsonObject parameters, CancellationToken cancellationToken = default);

    /// <summary>One page of wallet history for NIP-47 list_transactions params; the raw result (or an already-normalized <c>{ transactions }</c>).</summary>
    Task<JsonNode?> ListTransactionsAsync(JsonObject parameters, CancellationToken cancellationToken = default);

    /// <summary>
    /// Opt-in NWC-02 notifications: calls <paramref name="handler"/> with each
    /// <c>{ notification_type, notification }</c> envelope until the token is cancelled or the
    /// subscription ends (it then returns or throws, so a worker can resubscribe).
    /// </summary>
    Task SubscribeNotificationsAsync(Func<JsonObject, Task> handler, CancellationToken cancellationToken = default);
}

/// <summary>A small cross-process cache (IDistributedCache in ASP.NET Core) for the wallet info and similar entries.</summary>
public interface ISharedCache
{
    Task<string?> GetAsync(string key, CancellationToken cancellationToken = default);
    Task SetAsync(string key, string value, TimeSpan ttl, CancellationToken cancellationToken = default);
}

/// <summary>
/// <see cref="IReceiveNwcClient"/> over one NWC connection's relay session
/// (<see cref="IReceiveNwcTransport"/>, NIP-44 v2 or NIP-04 negotiated by the transport). It
/// sends only <c>get_info</c>, <c>make_invoice</c> and <c>list_transactions</c>. Its string
/// form is redacted; the connection secret never leaves the transport.
/// </summary>
public sealed class NwcReceiveClient : IReceiveNwcClient, IAsyncDisposable
{
    private readonly IReceiveNwcTransport _transport;

    public NwcUri Connection { get; }

    public NwcReceiveClient(NwcUri connection, IReceiveNwcTransport transport)
    {
        Connection = connection;
        _transport = transport;
    }

    /// <summary>A client over the relays named in the connection code.</summary>
    public static NwcReceiveClient Connect(string connectionUri, ILogger? logger = null, NostrClientPool? pool = null)
    {
        var uri = NwcUri.Parse(connectionUri.Trim());
        var transport = new NwcRelayTransport(pool ?? new NostrClientPool(), uri, logger ?? NullLogger.Instance);
        return new NwcReceiveClient(uri, transport);
    }

    public async Task<JsonObject> PreflightAsync(CancellationToken cancellationToken = default)
    {
        var serviceInfo = await _transport.FetchServiceInfoAsync(cancellationToken).ConfigureAwait(false)
            ?? throw new NwcTransportException("No NIP-47 info event was found for this wallet on its relay(s).");
        JsonNode? getInfo = null;
        try
        {
            getInfo = await _transport.RequestAsync("get_info", new JsonObject(), cancellationToken).ConfigureAwait(false);
        }
        catch (NwcRequestException)
        {
            // get_info is optional for receive checkout; the info event decides capabilities.
        }
        var methods = new List<string>(serviceInfo.Methods);
        if (NwcNormalize.Unwrap(getInfo) is JsonObject info && info["methods"] is JsonArray more)
        {
            foreach (var method in more.Select(Json.String).OfType<string>())
            {
                if (!methods.Contains(method)) methods.Add(method);
            }
        }
        return new JsonObject
        {
            ["wallet_pubkey"] = Connection.WalletPubkey,
            ["relays"] = Json.Strings(Connection.RelayUrls),
            ["methods"] = Json.Strings(methods),
            ["encryption"] = Json.Strings(serviceInfo.EncryptionSchemes),
            ["notifications"] = Json.Strings(serviceInfo.Notifications),
        };
    }

    public Task<JsonNode?> MakeInvoiceAsync(JsonObject parameters, CancellationToken cancellationToken = default) =>
        _transport.RequestAsync("make_invoice", parameters, cancellationToken);

    public Task<JsonNode?> ListTransactionsAsync(JsonObject parameters, CancellationToken cancellationToken = default) =>
        _transport.RequestAsync("list_transactions", parameters, cancellationToken);

    public async Task SubscribeNotificationsAsync(Func<JsonObject, Task> handler, CancellationToken cancellationToken = default)
    {
        await foreach (var envelope in _transport.SubscribeNotificationsAsync(cancellationToken).ConfigureAwait(false))
        {
            await handler(envelope).ConfigureAwait(false);
        }
    }

    public ValueTask DisposeAsync() => _transport.DisposeAsync();

    public override string ToString() => $"NwcReceiveClient({Connection.Redacted})";
}

/// <summary>
/// The wallet client with its info event remembered in a shared cache (the Laravel
/// CachedWalletInfo twin): a fleet of short-lived instances reads the capability list once
/// per TTL instead of paying a relay round trip at every boot. The key is a hash of the
/// connection code, so the code itself never reaches the cache, and a new code always asks
/// the wallet. A cache failure falls back to the live preflight.
/// </summary>
public sealed class CachedWalletInfo(IReceiveNwcClient inner, ISharedCache cache, string cacheKey, TimeSpan? ttl = null, ILogger? logger = null) : IReceiveNwcClient
{
    public static readonly TimeSpan DefaultTtl = TimeSpan.FromSeconds(600);

    public static string KeyFor(string connectionUri) =>
        "openreceive:wallet_info:" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(connectionUri.Trim())));

    public IReceiveNwcClient Inner => inner;

    public async Task<JsonObject> PreflightAsync(CancellationToken cancellationToken = default)
    {
        try
        {
            if (await cache.GetAsync(cacheKey, cancellationToken).ConfigureAwait(false) is { } stored && JsonNode.Parse(stored) is JsonObject cached)
            {
                return cached;
            }
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logger?.LogDebug("[openreceive] wallet info cache read failed; asking the wallet: {Type}", e.GetType().Name);
        }
        var info = await inner.PreflightAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await cache.SetAsync(cacheKey, Json.Encode(info), ttl ?? DefaultTtl, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logger?.LogDebug("[openreceive] wallet info cache write failed; the next boot will ask the wallet again: {Type}", e.GetType().Name);
        }
        return info;
    }

    public Task<JsonNode?> MakeInvoiceAsync(JsonObject parameters, CancellationToken cancellationToken = default) => inner.MakeInvoiceAsync(parameters, cancellationToken);

    public Task<JsonNode?> ListTransactionsAsync(JsonObject parameters, CancellationToken cancellationToken = default) => inner.ListTransactionsAsync(parameters, cancellationToken);

    public Task SubscribeNotificationsAsync(Func<JsonObject, Task> handler, CancellationToken cancellationToken = default) => inner.SubscribeNotificationsAsync(handler, cancellationToken);
}
