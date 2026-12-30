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
    private readonly IDisposable? _ownedPool;
    private int _disposed;

    public NwcUri Connection { get; }

    /// <summary>True when the client opened its own relay pool, which its disposal closes.</summary>
    internal bool OwnsRelayPool => _ownedPool is not null;

    public NwcReceiveClient(NwcUri connection, IReceiveNwcTransport transport)
        : this(connection, transport, null)
    {
    }

    /// <summary><paramref name="ownedPool"/> is disposed with this client: the relay sockets of a pool no one else shares.</summary>
    internal NwcReceiveClient(NwcUri connection, IReceiveNwcTransport transport, IDisposable? ownedPool)
    {
        Connection = connection;
        _transport = transport;
        _ownedPool = ownedPool;
    }

    /// <summary>
    /// A client over the relays named in the connection code. Without a <paramref name="pool"/>
    /// the client opens its own, and disposing the client closes its relay sockets; a pool the
    /// caller passes stays the caller's to dispose.
    /// </summary>
    public static NwcReceiveClient Connect(string connectionUri, ILogger? logger = null, NostrClientPool? pool = null)
    {
        var uri = NwcUri.Parse(connectionUri.Trim());
        var ownedPool = pool is null ? new NostrClientPool() : null;
        var transport = new NwcRelayTransport(pool ?? ownedPool!, uri, logger ?? NullLogger.Instance);
        return new NwcReceiveClient(uri, transport, ownedPool);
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
        catch (NwcRequestException e) when (NwcErrors.NormalizeCode(e.Code) == "NOT_IMPLEMENTED")
        {
            // A wallet without get_info: the info event's list stands in below. Any other
            // refusal (this connection is not allowed, the wallet failed) is a failed check,
            // as it is in the Go and Python clients.
        }
        // NIP-47 keeps two lists apart. get_info.methods is what THIS connection may call; the
        // kind-13194 info event advertises the wallet service at large (a hub that also serves
        // spend-capable apps lists their methods there) plus its encryption modes. Receive-only
        // is proved from the connection's own list, as the JS client does; the event stands in
        // for it only when get_info names no methods.
        var granted = NwcNormalize.Unwrap(getInfo) is JsonObject info && info["methods"] is JsonArray listed
            ? listed.Select(Json.String).OfType<string>().ToList()
            : null;
        var methods = granted ?? new List<string>(serviceInfo.Methods);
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

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 1) return;
        try
        {
            await _transport.DisposeAsync().ConfigureAwait(false);
        }
        finally
        {
            _ownedPool?.Dispose();
        }
    }

    public override string ToString() => $"NwcReceiveClient({Connection.Redacted})";
}

/// <summary>
/// The wallet client with its info event remembered in a shared cache (the Laravel
/// CachedWalletInfo twin): a fleet of short-lived instances reads the capability list once
/// per TTL instead of paying a relay round trip at every boot. The key is a hash of the
/// connection code, so the code itself never reaches the cache, and a new code always asks
/// the wallet. A cache failure falls back to the live preflight.
/// </summary>
public sealed class CachedWalletInfo(IReceiveNwcClient inner, ISharedCache cache, string cacheKey, TimeSpan? ttl = null, ILogger? logger = null) : IReceiveNwcClient, IAsyncDisposable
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

    /// <summary>Disposes the wrapped client, which this wrapper owns.</summary>
    public ValueTask DisposeAsync() => WalletClients.DisposeAsync(inner);
}

/// <summary>Disposal of a wallet client whose owner is going away.</summary>
internal static class WalletClients
{
    public static ValueTask DisposeAsync(IReceiveNwcClient client)
    {
        if (client is IAsyncDisposable asyncDisposable) return asyncDisposable.DisposeAsync();
        if (client is IDisposable disposable) disposable.Dispose();
        return ValueTask.CompletedTask;
    }
}
