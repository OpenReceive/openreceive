using System.Runtime.ExceptionServices;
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
using OpenReceive.Support;
using OpenReceive.Wallet;

namespace OpenReceive.AspNetCore;

/// <summary>
/// The engine for this application, built once on first use (or at startup with
/// <see cref="OpenReceiveOptions.EagerStart"/>): the wallet client and its receive-only
/// preflight, the library repository over the host's database, the service and the engine.
/// Host code reaches it for one-off passes and the doctor report. A DI singleton: the
/// container disposes it at shutdown, which disposes the engine and closes the wallet's relay sockets.
/// </summary>
public sealed class OpenReceiveRuntime : IAsyncDisposable, IDisposable
{
    /// <summary>Every setting the engine reads from IConfiguration, flat (environment) or under an "OpenReceive" section.</summary>
    public static readonly IReadOnlyList<string> SettingNames = new[]
    {
        "NWC_URI", "LSC_URI_PRIMARY", "LSC_URI_BACKUP", Service.SpendOverrideEnv,
        Rates.Rates.PriceFeedPrimaryUrlEnv, Rates.Rates.PriceFeedFallbackUrlEnv, NotificationsWorker.ReconcileIntervalEnv,
    };

    /// <summary>The name under which an app with IHttpClientFactory configures the engine's HTTP client, for a proxy say.</summary>
    internal const string HttpClientName = "openreceive";

    private readonly IServiceProvider _services;
    private readonly OpenReceiveOptions _options;
    private readonly Type _hostType;
    private readonly ILogger _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly List<string> _mounts = new();
    private Engine? _engine;
    private bool _disposed;
    private ExceptionDispatchInfo? _walletFailure;
    private double _walletRetryAt;
    private double _walletWait;

    /// <summary>The first wait after a wallet check that failed, in seconds; it doubles up to <see cref="WalletRetryMaxSeconds"/>.</summary>
    internal const double WalletRetryFirstSeconds = 1;
    internal const double WalletRetryMaxSeconds = 60;

    /// <summary>Monotonic seconds; a test moves it.</summary>
    internal Func<double> Monotonic { get; set; } = Clocks.Monotonic;

    /// <summary>How the notifications worker waits between wallet checks while it has no engine; a test replaces it.</summary>
    internal Func<TimeSpan, CancellationToken, Task> WorkerRetryDelay { get; set; } = static (wait, cancellationToken) => Task.Delay(wait, cancellationToken);

    public OpenReceiveRuntime(IServiceProvider services, IOptions<OpenReceiveOptions> options, OpenReceiveHostType hostType)
    {
        _services = services;
        _options = options.Value;
        _hostType = hostType.Type;
        _logger = services.GetService<ILoggerFactory>()?.CreateLogger("OpenReceive") ?? Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance;
    }

    public OpenReceiveOptions Options => _options;

    /// <summary>
    /// Where <c>MapOpenReceive</c> mounted the routes in this application, in the order they
    /// were mapped; empty until it runs. The doctor reports these, not
    /// <see cref="OpenReceiveOptions.Prefix"/>.
    /// </summary>
    public IReadOnlyList<string> MountedAt
    {
        get
        {
            lock (_mounts) return _mounts.ToArray();
        }
    }

    internal Type HostType => _hostType;

    internal void RecordMount(string mount)
    {
        lock (_mounts)
        {
            if (!_mounts.Contains(mount, StringComparer.Ordinal)) _mounts.Add(mount);
        }
    }

    /// <summary>NWC_URI and friends as the engine sees them. Never log the values.</summary>
    public IReadOnlyDictionary<string, string?> Environment() => ReadEnvironment(_services.GetService<IConfiguration>());

    internal static IReadOnlyDictionary<string, string?> ReadEnvironment(IConfiguration? configuration)
    {
        var env = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (var name in SettingNames)
        {
            var value = configuration?[name] ?? configuration?[$"OpenReceive:{name}"] ?? System.Environment.GetEnvironmentVariable(name);
            if (value is not null) env[name] = value;
        }
        return env;
    }

    /// <summary>
    /// The engine, built on first use. A wallet check that failed is made again by the first
    /// call after a wait that doubles from one second up to a minute; the calls in between get
    /// the same refusal at once and ask the wallet nothing. There is no timer, so an idle
    /// process asks the wallet nothing either.
    /// </summary>
    public Task<Engine> GetEngineAsync(CancellationToken cancellationToken = default) => GetEngineAsync(checkNow: false, cancellationToken);

    /// <summary><paramref name="checkNow"/> asks the wallet whatever an earlier check found (the doctor).</summary>
    private async Task<Engine> GetEngineAsync(bool checkNow, CancellationToken cancellationToken)
    {
        if (_engine is { } built) return built;
        ObjectDisposedException.ThrowIf(_disposed, this);
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_engine is { } again) return again;
            if (!checkNow && _walletFailure is { } failure && Monotonic() < _walletRetryAt) failure.Throw();
            var engine = await BuildAsync(cancellationToken).ConfigureAwait(false);
            if (_walletFailure is not null) _logger.LogInformation("[openreceive] wallet.reachable: the wallet check passed");
            _walletFailure = null;
            _walletWait = 0;
            return _engine = engine;
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>Called under the gate when the wallet check inside the build failed.</summary>
    private void RememberWalletFailure(Exception failure)
    {
        _walletFailure = ExceptionDispatchInfo.Capture(failure);
        _walletWait = Math.Min(Math.Max(2 * _walletWait, WalletRetryFirstSeconds), WalletRetryMaxSeconds);
        _walletRetryAt = Monotonic() + _walletWait;
        _logger.LogError("[openreceive] wallet.unavailable: checkouts are off until the wallet check passes; next check in {Seconds}s: {Error}",
            _walletWait, Reconciler.SanitizeFailureMessage(failure));
    }

    /// <summary>Disposes the engine, if one was built: its wallet client's relay sockets close.</summary>
    public async ValueTask DisposeAsync()
    {
        await _gate.WaitAsync().ConfigureAwait(false);
        Engine? engine;
        try
        {
            if (_disposed) return;
            _disposed = true;
            engine = _engine;
        }
        finally
        {
            _gate.Release();
        }
        if (engine is not null) await engine.DisposeAsync().ConfigureAwait(false);
    }

    public void Dispose() => DisposeAsync().AsTask().GetAwaiter().GetResult();

    /// <summary>One gated reconcile pass (a cron job or a host-only route).</summary>
    public async Task<IReadOnlyList<System.Text.Json.Nodes.JsonObject>> ReconcileAsync(CancellationToken cancellationToken = default) =>
        await (await GetEngineAsync(cancellationToken).ConfigureAwait(false)).ReconcileAsync(cancellationToken).ConfigureAwait(false);

    /// <summary>
    /// The presence-only doctor report; safe to paste into an issue. It names the prefixes the
    /// routes are mounted at (<see cref="MountedAt"/>) and builds the engine to prove the wallet
    /// accepts the code. <c>dotnet run -- openreceive doctor</c> prints it with the table check.
    /// </summary>
    public Task<IReadOnlyList<string>> DoctorAsync(CancellationToken cancellationToken = default) => DoctorAsync(checkWallet: true, cancellationToken);

    internal async Task<IReadOnlyList<string>> DoctorAsync(bool checkWallet, CancellationToken cancellationToken)
    {
        var host = new ScopedHost(_services, _hostType);
        var mounts = MountedAt;
        Func<CancellationToken, Task<Service>>? walletCheck = checkWallet ? async ct => (await GetEngineAsync(checkNow: true, ct).ConfigureAwait(false)).Service : null;
        return await Doctor.ReportAsync(Environment(), host, walletCheck, mounts.Count == 0 ? null : string.Join(", ", mounts), cancellationToken).ConfigureAwait(false);
    }

    /// <summary>Whether the engine's two tables answer in the host's database. Never throws.</summary>
    internal async Task<(bool Ok, string Line)> TablesReportAsync(CancellationToken cancellationToken)
    {
        if (_options.RepositoryFactory is not null) return (true, "skipped — a custom repository (options.UseRepository) owns storage");
        IOpenReceiveDatabase database;
        try
        {
            database = _options.DatabaseFactory?.Invoke(_services)
                ?? throw new ConfigurationException("call options.UseConnection(sp => new NpgsqlConnection(...)) (or UseDataSource) in AddOpenReceive");
        }
        catch (Exception e)
        {
            return (false, "NOT CONFIGURED — " + Reconciler.SanitizeFailureMessage(e));
        }
        var missing = new List<string>();
        try
        {
            await using var connection = await database.OpenConnectionAsync(cancellationToken).ConfigureAwait(false);
            var session = new DbSession(connection, null, database.Dialect);
            foreach (var table in new[] { PaymentsSchema.DefaultTable, PaymentsSchema.DefaultMetaTable })
            {
                try
                {
                    await session.QueryAsync($"SELECT COUNT(*) AS n FROM {table} WHERE 1 = 0", Array.Empty<object?>(), cancellationToken).ConfigureAwait(false);
                }
                catch (System.Data.Common.DbException)
                {
                    missing.Add(table);
                }
            }
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            return (false, $"FAILED — the {database.Dialect.Name()} database did not answer: " + Reconciler.SanitizeFailureMessage(e));
        }
        return missing.Count == 0
            ? (true, $"ok — {PaymentsSchema.DefaultTable} and {PaymentsSchema.DefaultMetaTable} ({database.Dialect.Name()})")
            : (false, $"MISSING — {string.Join(" and ", missing)}: apply the migration `dotnet run -- openreceive install` writes");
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
        var http = _services.GetService<IHttpClientFactory>()?.CreateClient(HttpClientName);
        Service service;
        try
        {
            service = await Service.CreateAsync(client, new ServiceOptions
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
        }
        catch (Exception e)
        {
            // No engine took the client this runtime opened (a failed preflight): close its
            // relay sockets now. A host's own client stays the host's; the next check uses it again.
            if (_options.WalletClient is null && client is IAsyncDisposable disposable) await disposable.DisposeAsync().ConfigureAwait(false);
            // A caller that gave up says nothing about the wallet.
            if (!cancellationToken.IsCancellationRequested) RememberWalletFailure(e);
            throw;
        }
        var clientIp = _options.ClientIp ?? (static context => context.Connection.RemoteIpAddress?.ToString());
        return new Engine(new ScopedHost(_services, _hostType), repository, service, new EngineOptions
        {
            OpportunisticReconcile = _options.OpportunisticReconcile,
            RateLimiting = _options.RateLimiting,
            RateLimit = _options.RateLimit,
            ClientIp = request => request is HttpContext context ? clientIp(context) : null,
            Logger = _logger,
            Prefix = MountedAt.FirstOrDefault() ?? _options.Prefix,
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
