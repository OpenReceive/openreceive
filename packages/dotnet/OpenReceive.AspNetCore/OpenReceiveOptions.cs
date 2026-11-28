using System.Data.Common;
using Microsoft.AspNetCore.Http;
using OpenReceive.Rates;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Swaps;
using OpenReceive.Wallet;

namespace OpenReceive.AspNetCore;

/// <summary>
/// Configuration for <c>services.AddOpenReceive&lt;THost&gt;(options =&gt; …)</c>. The only
/// required call is a database handle (<see cref="UseConnection(Func{IServiceProvider, DbConnection}, SqlDialect?)"/>
/// or <see cref="UseDataSource"/>); NWC_URI, LSC_URI_PRIMARY and LSC_URI_BACKUP come from
/// IConfiguration (environment variables by default).
/// </summary>
public sealed class OpenReceiveOptions
{
    internal Func<IServiceProvider, IOpenReceiveDatabase>? DatabaseFactory { get; private set; }
    internal Func<IServiceProvider, IPaymentRepository>? RepositoryFactory { get; private set; }

    /// <summary>The host's database through a connection factory, e.g. <c>_ =&gt; new NpgsqlConnection(cs)</c>. The dialect is detected from the connection type.</summary>
    public OpenReceiveOptions UseConnection(Func<IServiceProvider, DbConnection> factory, SqlDialect? dialect = null)
    {
        DatabaseFactory = services => new OpenReceiveDatabase(() => factory(services), dialect);
        return this;
    }

    /// <summary>The host's database through an ADO.NET data source (NpgsqlDataSource, MySqlDataSource, …).</summary>
    public OpenReceiveOptions UseDataSource(Func<IServiceProvider, DbDataSource> dataSource, SqlDialect? dialect = null)
    {
        DatabaseFactory = services => OpenReceiveDatabase.FromDataSource(dataSource(services), dialect);
        return this;
    }

    public OpenReceiveOptions UseDatabase(IOpenReceiveDatabase database)
    {
        DatabaseFactory = _ => database;
        return this;
    }

    /// <summary>The escape hatch: a custom repository instead of the library's own rows. Never the quickstart.</summary>
    public OpenReceiveOptions UseRepository(Func<IServiceProvider, IPaymentRepository> repository)
    {
        RepositoryFactory = repository;
        return this;
    }

    /// <summary>Where MapOpenReceive() mounts when called without a prefix.</summary>
    public string Prefix { get; set; } = "/openreceive";

    /// <summary>ISO 4217 currencies the host prices in. USD by default.</summary>
    public IReadOnlyList<string> PriceCurrencies { get; set; } = new[] { "USD" };

    /// <summary>Overrides the built-in cached live price feed.</summary>
    public IPriceProvider? PriceProvider { get; set; }

    /// <summary>Run without rates (sats-priced hosts).</summary>
    public bool DisablePrices { get; set; }

    /// <summary>Overrides the providers built from LSC_URI_PRIMARY / LSC_URI_BACKUP; an empty list turns swaps off.</summary>
    public IReadOnlyList<ISwapProvider>? SwapProviders { get; set; }

    /// <summary>Boot anyway with a wallet that advertises spend methods (also OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC=true). Not recommended.</summary>
    public bool AllowSpendCapableWallet { get; set; }

    /// <summary>A wallet client instead of the relay client built from NWC_URI (tests pass <c>OpenReceive.Testing.FakeWallet</c>).</summary>
    public Func<IServiceProvider, IReceiveNwcClient>? WalletClient { get; set; }

    /// <summary>Remember the wallet's info event in IDistributedCache / IMemoryCache, so instances skip the relay round trip at boot.</summary>
    public bool CacheWalletInfo { get; set; } = true;

    public TimeSpan WalletInfoCacheTtl { get; set; } = CachedWalletInfo.DefaultTtl;

    /// <summary>Request-path settlement discovery through the durable gate; ON by default.</summary>
    public OpportunisticReconcileOptions OpportunisticReconcile { get; set; } = OpportunisticReconcileOptions.Default;

    /// <summary>The built-in per-IP limiter, OFF (null) by default.</summary>
    public RateLimitingOptions? RateLimiting { get; set; }

    /// <summary>A custom limiter (mutually exclusive with <see cref="RateLimiting"/>).</summary>
    public Func<AuthorizeContext, CancellationToken, Task<bool>>? RateLimit { get; set; }

    /// <summary>The payer's address; <c>HttpContext.Connection.RemoteIpAddress</c> by default (put ForwardedHeaders in front behind a proxy).</summary>
    public Func<HttpContext, string?>? ClientIp { get; set; }

    /// <summary>Run the optional NWC-02 notifications worker (listener + periodic pass) as a hosted service in this process.</summary>
    public bool RunNotificationsWorker { get; set; }

    /// <summary>Build the engine and run the receive-only wallet preflight at startup, failing the app closed. ON by default.</summary>
    public bool EagerStart { get; set; } = true;

    /// <summary>Unix-seconds clock override (tests).</summary>
    public Func<long>? Clock { get; set; }

    /// <summary>The request-path scan deadline (tests shorten it).</summary>
    public double ScanTimeoutSeconds { get; set; } = Reconciler.ReconcileScanTimeoutSeconds;
}
