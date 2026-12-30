using System.Runtime.ExceptionServices;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Nop.Services.Configuration;
using Nop.Services.Security;
using OpenReceive;
using OpenReceive.Rates;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Swaps;
using OpenReceive.Wallet;

namespace Nop.Plugin.Payments.OpenReceive.Services;

/// <summary>
/// The store's one OpenReceive engine, built on first use from the saved codes and rebuilt
/// when an admin saves different ones or the store's currencies change: the receive-only wallet client and its preflight,
/// the engine's repository over the store's own database, and <see cref="StoreHost"/>. The
/// JSON routes, the pay page, the scheduled task and the admin page all reach it here.
/// A DI singleton: the container disposes it at shutdown, which closes the wallet's relay sockets.
/// </summary>
public sealed class StoreRuntime : IAsyncDisposable, IDisposable
{
    private readonly IServiceProvider _root;
    private readonly IHttpContextAccessor _httpContextAccessor;
    private readonly ILogger _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private Built? _built;
    private ExceptionDispatchInfo? _walletFailure;
    private string? _walletFailureKey;
    private double _walletRetryAt;
    private double _walletWait;

    /// <summary>The first wait after a wallet check that failed, in seconds; it doubles up to <see cref="WalletRetryMaxSeconds"/>.</summary>
    internal const double WalletRetryFirstSeconds = 1;
    internal const double WalletRetryMaxSeconds = 60;

    /// <summary>The key names what the engine was built from: the saved codes and the store's currencies.</summary>
    private sealed record Built(string Key, Engine Engine, IReadOnlyList<string> PriceCurrencies);

    public StoreRuntime(IServiceProvider root, IHttpContextAccessor httpContextAccessor, ILoggerFactory? loggers = null)
    {
        _root = root;
        _httpContextAccessor = httpContextAccessor;
        _logger = loggers?.CreateLogger("OpenReceive") ?? Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance;
    }

    /// <summary>Tests swap the relay client for <c>OpenReceive.Testing.FakeWallet</c>; also the price feed and swap providers.</summary>
    internal Func<string, IReceiveNwcClient> WalletFactory { get; set; } = code => NwcReceiveClient.Connect(code);

    internal IPriceProvider? PriceProvider { get; set; }

    internal IReadOnlyList<ISwapProvider>? SwapProviders { get; set; }

    internal IOpenReceiveDatabase? Database { get; set; }

    /// <summary>Tests hand in the codes instead of nopCommerce's settings and encryption services.</summary>
    internal Func<Task<CodeSet>>? CodesSource { get; set; }

    /// <summary>Monotonic seconds; a test moves it.</summary>
    internal Func<double> Monotonic { get; set; } = global::OpenReceive.Support.Clocks.Monotonic;

    /// <summary>How long a replaced engine stays open for requests in flight before its wallet closes.</summary>
    internal TimeSpan ReplacedEngineGrace { get; set; } = TimeSpan.FromMinutes(2);

    /// <summary>The currencies the current engine prices in; empty before it is built.</summary>
    public IReadOnlyList<string> PriceCurrencies => _built?.PriceCurrencies ?? Array.Empty<string>();

    /// <summary>The saved codes, decrypted. Never log the values.</summary>
    public async Task<CodeSet> CodesAsync()
    {
        if (CodesSource is { } source) return await source().ConfigureAwait(false);
        await using var scope = _root.CreateAsyncScope();
        var settings = await scope.ServiceProvider.GetRequiredService<ISettingService>().LoadSettingAsync<OpenReceivePaymentSettings>().ConfigureAwait(false);
        var encryption = scope.ServiceProvider.GetRequiredService<IEncryptionService>();
        return StoreCodes.Read(settings, cipher => encryption.DecryptText(cipher));
    }

    /// <summary>
    /// The engine for the saved codes and the store's currencies, built (and the wallet
    /// preflighted) when either changed. Every pay page view, status poll and task run comes
    /// through here, so a wallet check that failed is not made again by each of them: it is made
    /// again by the first call after a wait that doubles from one second up to a minute, and the
    /// calls in between get the same refusal at once and ask the wallet nothing. Saving the
    /// settings, other codes, and the admin page's own checks ask at once.
    /// </summary>
    public Task<Engine> GetEngineAsync(CancellationToken cancellationToken = default) => GetEngineAsync(checkNow: false, cancellationToken);

    /// <summary><paramref name="checkNow"/> asks the wallet whatever an earlier check found (the admin page).</summary>
    private async Task<Engine> GetEngineAsync(bool checkNow, CancellationToken cancellationToken)
    {
        var codes = await CodesAsync().ConfigureAwait(false);
        if (!codes.Configured)
        {
            throw new ConfigurationException("OpenReceive has no wallet yet: save a receive-only NWC code on the plugin's configuration page.");
        }
        // Read on every call: an engine keeps the currency list it was built with, so a store
        // whose owner changes the primary currency or publishes another one needs a new engine.
        var currencies = await StoreCurrenciesAsync().ConfigureAwait(false);
        var key = codes.Fingerprint + ":" + string.Join(",", currencies);
        if (_built is { } current && current.Key == key) return current.Engine;
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_built is { } again && again.Key == key) return again.Engine;
            if (!checkNow && _walletFailure is { } failure && _walletFailureKey == key && Monotonic() < _walletRetryAt) failure.Throw();
            var previous = _built;
            var built = await BuildAsync(codes, currencies, key, cancellationToken).ConfigureAwait(false);
            if (_walletFailure is not null) _logger.LogInformation("[openreceive] wallet.reachable: the wallet check passed");
            _walletFailure = null;
            _walletWait = 0;
            _built = built;
            if (previous is not null) _ = DisposeLaterAsync(previous.Engine);
            return built.Engine;
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>Called under the gate when the wallet check inside a build failed.</summary>
    private void RememberWalletFailure(Exception failure, string key)
    {
        if (_walletFailure is null || _walletFailureKey != key) _walletWait = 0;
        _walletFailure = ExceptionDispatchInfo.Capture(failure);
        _walletFailureKey = key;
        _walletWait = Math.Min(Math.Max(2 * _walletWait, WalletRetryFirstSeconds), WalletRetryMaxSeconds);
        _walletRetryAt = Monotonic() + _walletWait;
        _logger.LogError("[openreceive] wallet.unavailable: checkouts are off until the wallet check passes; next check in {Seconds}s: {Error}",
            _walletWait, Reconciler.SanitizeFailureMessage(failure));
    }

    /// <summary>The currencies the store sells in that the price feed quotes, primary first.</summary>
    private async Task<IReadOnlyList<string>> StoreCurrenciesAsync()
    {
        static async Task<IReadOnlyList<string>> Read(IStoreOrders orders) =>
            OrderRules.PriceCurrencies(await orders.PrimaryCurrencyCodeAsync().ConfigureAwait(false), await orders.StoreCurrencyCodesAsync().ConfigureAwait(false));
        if (_httpContextAccessor.HttpContext?.RequestServices is { } requestServices)
        {
            return await Read(requestServices.GetRequiredService<IStoreOrders>()).ConfigureAwait(false);
        }
        await using var scope = _root.CreateAsyncScope();
        return await Read(scope.ServiceProvider.GetRequiredService<IStoreOrders>()).ConfigureAwait(false);
    }

    /// <summary>Forget the engine and any failed wallet check, so the next request builds one from the saved codes.</summary>
    public void Invalidate()
    {
        Volatile.Write(ref _walletFailure, null);
        if (Interlocked.Exchange(ref _built, null) is { } previous) _ = DisposeLaterAsync(previous.Engine);
    }

    /// <summary>Disposes the current engine: its wallet client's relay sockets close.</summary>
    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _built, null) is { } current) await current.Engine.DisposeAsync().ConfigureAwait(false);
    }

    public void Dispose() => DisposeAsync().AsTask().GetAwaiter().GetResult();

    private async Task<Built> BuildAsync(CodeSet codes, IReadOnlyList<string> currencies, string key, CancellationToken cancellationToken)
    {
        if (currencies.Count == 0)
        {
            throw new ConfigurationException("OpenReceive cannot price this store: its primary currency is not one the price feed quotes.");
        }
        var client = WalletFactory(codes.Nwc!);
        Service service;
        try
        {
            service = await Service.CreateAsync(client, new ServiceOptions
            {
                PriceCurrencies = currencies,
                PriceProvider = PriceProvider,
                SwapProviders = SwapProviders,
                Environment = codes.Environment(),
                Logger = _logger,
            }, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception e)
        {
            // No engine took the client (a failed preflight): close its relay sockets now.
            if (client is IAsyncDisposable disposable) await disposable.DisposeAsync().ConfigureAwait(false);
            // A caller that gave up says nothing about the wallet.
            if (!cancellationToken.IsCancellationRequested) RememberWalletFailure(e, key);
            throw;
        }
        var host = new StoreHost(_root, _httpContextAccessor, () => PriceCurrencies, () => Database ?? StoreDatabase.Current());
        var engine = new Engine(host, new SqlPaymentRepository(Database ?? StoreDatabase.Current()), service, new EngineOptions
        {
            Prefix = OpenReceiveDefaults.ApiPrefix,
            ClientIp = request => (request as HttpContext)?.Connection.RemoteIpAddress?.ToString(),
            Logger = _logger,
        });
        return new Built(key, engine, currencies);
    }

    /// <summary>A replaced engine may still serve a request in flight; close its wallet's relay session a little later.</summary>
    private async Task DisposeLaterAsync(Engine engine)
    {
        try
        {
            await Task.Delay(ReplacedEngineGrace).ConfigureAwait(false);
            await engine.DisposeAsync().ConfigureAwait(false);
        }
        catch (Exception)
        {
            // Closing an old relay session is best-effort.
        }
    }

    /// <summary>The router the /openreceive routes run through.</summary>
    public async Task<OpenReceiveRouter> GetRouterAsync(CancellationToken cancellationToken = default) =>
        (await GetEngineAsync(cancellationToken).ConfigureAwait(false)).Router;

    /// <summary>One gated reconcile pass, then the repair of orders still unpaid after a settlement. The scheduled task.</summary>
    public async Task<(IReadOnlyList<JsonObject> Checks, int Repaired)> ReconcileAsync(IStoreOrders orders, CancellationToken cancellationToken = default)
    {
        var engine = await GetEngineAsync(cancellationToken).ConfigureAwait(false);
        var checks = await engine.ReconcileAsync(cancellationToken).ConfigureAwait(false);
        var repaired = await Completion.RepairAsync(orders, Database ?? StoreDatabase.Current(), engine.Service.Now(), null, cancellationToken).ConfigureAwait(false);
        return (checks, repaired);
    }

    /// <summary>The repair for one order (the pay page), without a wallet scan.</summary>
    public Task<int> RepairOrderAsync(IStoreOrders orders, int orderId, CancellationToken cancellationToken = default) =>
        Completion.RepairAsync(orders, Database ?? StoreDatabase.Current(), DateTimeOffset.UtcNow.ToUnixTimeSeconds(), orderId, cancellationToken);

    /// <summary>The engine's presence-only doctor report: no code is ever shown, only set or unset.</summary>
    public async Task<IReadOnlyList<string>> DoctorAsync(CancellationToken cancellationToken = default)
    {
        var codes = await CodesAsync().ConfigureAwait(false);
        var host = new StoreHost(_root, _httpContextAccessor, () => PriceCurrencies, () => Database ?? StoreDatabase.Current());
        var lines = await Doctor.ReportAsync(codes.Environment(), host,
            codes.Configured ? async ct => (await GetEngineAsync(checkNow: true, ct).ConfigureAwait(false)).Service : null,
            OpenReceiveDefaults.ApiPrefix, cancellationToken, workingDirectory: AppContext.BaseDirectory, homeDirectory: "").ConfigureAwait(false);
        // The agent-skills line is for code projects, not a store's admin page.
        var report = lines.Where(line => !line.StartsWith("Agent skills:", StringComparison.Ordinal)).ToList();
        report.Add("  price currencies: " + (PriceCurrencies.Count == 0 ? "unknown until the engine is built" : string.Join(", ", PriceCurrencies)));
        return report;
    }

    /// <summary>A small invoice straight from the wallet, to prove it mints (no order, no payment row).</summary>
    public async Task<string> TestInvoiceAsync(CancellationToken cancellationToken = default)
    {
        var engine = await GetEngineAsync(checkNow: true, cancellationToken).ConfigureAwait(false);
        var created = await engine.Service.CreateCheckoutAsync(new JsonObject
        {
            ["reference"] = "nopcommerce-test-invoice",
            ["amount"] = new JsonObject { ["sats"] = 10 },
            ["memo"] = "OpenReceive test invoice",
        }, cancellationToken).ConfigureAwait(false);
        return created["bolt11"]?.GetValue<string>() ?? "";
    }
}
