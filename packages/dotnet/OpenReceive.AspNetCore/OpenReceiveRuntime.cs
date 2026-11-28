using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Caching.Distributed;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Wallet;

namespace OpenReceive.AspNetCore;

/// <summary>
/// The engine for this application, built once on first use (or at startup with
/// <see cref="OpenReceiveOptions.EagerStart"/>): the wallet client and its receive-only
/// preflight, the library repository over the host's database, the service and the engine.
/// Host code reaches it for one-off passes and the doctor report.
/// </summary>
public sealed class OpenReceiveRuntime
{
    /// <summary>Every setting the engine reads from IConfiguration, flat (environment) or under an "OpenReceive" section.</summary>
    public static readonly IReadOnlyList<string> SettingNames = new[]
    {
        "NWC_URI", "LSC_URI_PRIMARY", "LSC_URI_BACKUP", Service.SpendOverrideEnv,
        Rates.Rates.PriceFeedPrimaryUrlEnv, Rates.Rates.PriceFeedFallbackUrlEnv, NotificationsWorker.ReconcileIntervalEnv,
    };

    private readonly IServiceProvider _services;
    private readonly OpenReceiveOptions _options;
    private readonly Type _hostType;
    private readonly ILogger _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private Engine? _engine;

    public OpenReceiveRuntime(IServiceProvider services, IOptions<OpenReceiveOptions> options, OpenReceiveHostType hostType)
    {
        _services = services;
        _options = options.Value;
        _hostType = hostType.Type;
        _logger = services.GetService<ILoggerFactory>()?.CreateLogger("OpenReceive") ?? Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance;
    }

    public OpenReceiveOptions Options => _options;

    /// <summary>NWC_URI and friends as the engine sees them. Never log the values.</summary>
    public IReadOnlyDictionary<string, string?> Environment()
    {
        var configuration = _services.GetService<IConfiguration>();
        var env = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (var name in SettingNames)
        {
            var value = configuration?[name] ?? configuration?[$"OpenReceive:{name}"] ?? System.Environment.GetEnvironmentVariable(name);
            if (value is not null) env[name] = value;
        }
        return env;
    }

    public async Task<Engine> GetEngineAsync(CancellationToken cancellationToken = default)
    {
        if (_engine is { } built) return built;
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            return _engine ??= await BuildAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>One gated reconcile pass (a cron job or a host-only route).</summary>
    public async Task<IReadOnlyList<System.Text.Json.Nodes.JsonObject>> ReconcileAsync(CancellationToken cancellationToken = default) =>
        await (await GetEngineAsync(cancellationToken).ConfigureAwait(false)).ReconcileAsync(cancellationToken).ConfigureAwait(false);

    /// <summary>The presence-only doctor report; safe to paste into an issue.</summary>
    public async Task<IReadOnlyList<string>> DoctorAsync(CancellationToken cancellationToken = default)
    {
        var host = new ScopedHost(_services, _hostType);
        return await Doctor.ReportAsync(Environment(), host, async ct => (await GetEngineAsync(ct).ConfigureAwait(false)).Service, _options.Prefix, cancellationToken).ConfigureAwait(false);
    }

    private async Task<Engine> BuildAsync(CancellationToken cancellationToken)
    {
        var env = Environment();
        var repository = _options.RepositoryFactory?.Invoke(_services) ?? BuildRepository();
        IReceiveNwcClient client = _options.WalletClient?.Invoke(_services) ?? Service.ConnectFromEnvironment(env, _logger);
        if (_options.CacheWalletInfo && _options.WalletClient is null && SharedCache() is { } cache)
        {
            client = new CachedWalletInfo(client, cache, CachedWalletInfo.KeyFor(env["NWC_URI"]!), _options.WalletInfoCacheTtl, _logger);
        }
        var http = _services.GetService<IHttpClientFactory>()?.CreateClient("openreceive");
        var service = await Service.CreateAsync(client, new ServiceOptions
        {
            PriceProvider = _options.PriceProvider,
            DisablePrices = _options.DisablePrices,
            SwapProviders = _options.SwapProviders,
            PriceCurrencies = _options.PriceCurrencies,
            Clock = _options.Clock,
            AllowSpendCapableWallet = _options.AllowSpendCapableWallet,
            Environment = env,
            Logger = _logger,
            Http = http,
        }, cancellationToken).ConfigureAwait(false);
        var clientIp = _options.ClientIp ?? (static context => context.Connection.RemoteIpAddress?.ToString());
        return new Engine(new ScopedHost(_services, _hostType), repository, service, new EngineOptions
        {
            OpportunisticReconcile = _options.OpportunisticReconcile,
            RateLimiting = _options.RateLimiting,
            RateLimit = _options.RateLimit,
            ClientIp = request => request is HttpContext context ? clientIp(context) : null,
            Logger = _logger,
            Prefix = _options.Prefix,
            ScanTimeoutSeconds = _options.ScanTimeoutSeconds,
        });
    }

    private IPaymentRepository BuildRepository()
    {
        var database = _options.DatabaseFactory?.Invoke(_services)
            ?? throw new ConfigurationException(
                "OpenReceive needs your application's database for its payment rows: call options.UseConnection(sp => new NpgsqlConnection(...)) "
                + "(or UseDataSource) in AddOpenReceive, and run PaymentsSchema.Statements(dialect) through your migrations. https://openreceive.org/guides/storage.md");
        return new SqlPaymentRepository(database, _options.Clock);
    }

    private ISharedCache? SharedCache()
    {
        if (_services.GetService<IDistributedCache>() is { } distributed) return new DistributedSharedCache(distributed);
        if (_services.GetService<IMemoryCache>() is { } memory) return new MemorySharedCache(memory);
        return null;
    }

    private sealed class DistributedSharedCache(IDistributedCache cache) : ISharedCache
    {
        public Task<string?> GetAsync(string key, CancellationToken cancellationToken = default) => cache.GetStringAsync(key, cancellationToken);

        public Task SetAsync(string key, string value, TimeSpan ttl, CancellationToken cancellationToken = default) =>
            cache.SetStringAsync(key, value, new DistributedCacheEntryOptions { AbsoluteExpirationRelativeToNow = ttl }, cancellationToken);
    }

    private sealed class MemorySharedCache(IMemoryCache cache) : ISharedCache
    {
        public Task<string?> GetAsync(string key, CancellationToken cancellationToken = default) =>
            Task.FromResult(cache.TryGetValue(key, out string? value) ? value : null);

        public Task SetAsync(string key, string value, TimeSpan ttl, CancellationToken cancellationToken = default)
        {
            cache.Set(key, value, ttl);
            return Task.CompletedTask;
        }
    }
}

/// <summary>The application's host type, recorded by AddOpenReceive&lt;THost&gt;().</summary>
public sealed record OpenReceiveHostType(Type Type);

/// <summary>
/// The engine's view of the application's host: every call resolves the host from DI — the
/// request's own scope when the call carries an HttpContext, a fresh scope otherwise — so a
/// scoped host (one that takes a DbContext) works on the request path and in the worker.
/// </summary>
internal sealed class ScopedHost(IServiceProvider root, Type hostType) : IOpenReceiveHost, IAfterPaid, IOpenReceiveHostProxy
{
    public Type HostType => hostType;

    public async Task<bool> AuthorizeAsync(AuthorizeContext context, CancellationToken cancellationToken)
    {
        if (context.Request is HttpContext http)
        {
            return await Resolve(http.RequestServices).AuthorizeAsync(context, cancellationToken).ConfigureAwait(false);
        }
        await using var scope = root.CreateAsyncScope();
        return await Resolve(scope.ServiceProvider).AuthorizeAsync(context, cancellationToken).ConfigureAwait(false);
    }

    public async Task<OpenReceivePrice?> AmountForAsync(string reference, CancellationToken cancellationToken)
    {
        await using var scope = root.CreateAsyncScope();
        return await Resolve(scope.ServiceProvider).AmountForAsync(reference, cancellationToken).ConfigureAwait(false);
    }

    public async Task OnPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken)
    {
        await using var scope = root.CreateAsyncScope();
        await Resolve(scope.ServiceProvider).OnPaidAsync(settlement, cancellationToken).ConfigureAwait(false);
    }

    public async Task AfterPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken)
    {
        await using var scope = root.CreateAsyncScope();
        if (Resolve(scope.ServiceProvider) is IAfterPaid afterPaid) await afterPaid.AfterPaidAsync(settlement, cancellationToken).ConfigureAwait(false);
    }

    private IOpenReceiveHost Resolve(IServiceProvider services) => (IOpenReceiveHost)services.GetRequiredService(hostType);
}

/// <summary>Builds the engine at startup so a wallet that fails the receive-only preflight stops the app from booting.</summary>
internal sealed class OpenReceiveStartup(OpenReceiveRuntime runtime) : IHostedService
{
    public async Task StartAsync(CancellationToken cancellationToken) => await runtime.GetEngineAsync(cancellationToken).ConfigureAwait(false);

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
