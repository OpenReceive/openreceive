using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Nop.Plugin.Payments.OpenReceive.Services;
using OpenReceive.Nwc;
using OpenReceive.Rates;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Swaps;
using OpenReceive.Testing;
using OpenReceive.Wallet;

namespace Nop.Plugin.Payments.OpenReceive.Tests;

/// <summary>
/// The store runtime (a DI singleton) closes the wallet client of every engine it builds: the
/// current one when the container disposes it at shutdown, a replaced one after its grace
/// period, and one whose preflight failed at once.
/// </summary>
public sealed class StoreRuntimeDisposalTests : IAsyncLifetime
{
    // Shaped like real codes, with the shared vectors' placeholder secrets; the wallet factory never reads them.
    private const string FirstCode = "nostr+walletconnect://ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff?relay=wss%3A%2F%2Frelay.test.openreceive.local&secret=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    private const string SecondCode = "nostr+walletconnect://ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff?relay=wss%3A%2F%2Frelay.test.openreceive.local&secret=dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";

    private readonly string _path = Path.Combine(Path.GetTempPath(), $"openreceive-nop-runtime-{Guid.NewGuid():N}.db");
    private readonly List<CountingWallet> _wallets = new();
    private ServiceProvider _services = null!;
    private IOpenReceiveDatabase _database = null!;
    private string _code = FirstCode;

    /// <summary>FakeWallet with a disposal count.</summary>
    private sealed class CountingWallet : IReceiveNwcClient, IAsyncDisposable
    {
        public FakeWallet Inner { get; } = new();
        public int Disposed;

        public Func<Task>? BeforePreflight;

        public async Task<JsonObject> PreflightAsync(CancellationToken cancellationToken = default)
        {
            if (BeforePreflight is { } before) await before();
            return await Inner.PreflightAsync(cancellationToken);
        }

        public Task<JsonNode?> MakeInvoiceAsync(JsonObject parameters, CancellationToken cancellationToken = default) => Inner.MakeInvoiceAsync(parameters, cancellationToken);
        public Task<JsonNode?> ListTransactionsAsync(JsonObject parameters, CancellationToken cancellationToken = default) => Inner.ListTransactionsAsync(parameters, cancellationToken);
        public Task SubscribeNotificationsAsync(Func<JsonObject, Task> handler, CancellationToken cancellationToken = default) => Inner.SubscribeNotificationsAsync(handler, cancellationToken);

        public ValueTask DisposeAsync()
        {
            Interlocked.Increment(ref Disposed);
            return ValueTask.CompletedTask;
        }
    }

    public async ValueTask InitializeAsync()
    {
        _database = new OpenReceiveDatabase(() => new SqliteConnection($"Data Source={_path};Pooling=False"), SqlDialect.Sqlite);
        await PaymentsSchema.MigrateAsync(_database);
        _services = new ServiceCollection().AddSingleton<IStoreOrders>(new FakeStoreOrders()).BuildServiceProvider();
    }

    public async ValueTask DisposeAsync()
    {
        await _services.DisposeAsync();
        SqliteConnection.ClearAllPools();
        File.Delete(_path);
    }

    private StoreRuntime Runtime(Action<CountingWallet>? configure = null) => new(_services, new HttpContextAccessor())
    {
        CodesSource = () => Task.FromResult(new CodeSet(_code, null, null)),
        WalletFactory = _ =>
        {
            var wallet = new CountingWallet();
            configure?.Invoke(wallet);
            lock (_wallets) _wallets.Add(wallet);
            return wallet;
        },
        PriceProvider = new StaticPriceProvider(),
        SwapProviders = Array.Empty<ISwapProvider>(),
        Database = _database,
        ReplacedEngineGrace = TimeSpan.Zero,
    };

    private static async Task Eventually(Func<bool> condition)
    {
        for (var tries = 0; tries < 200 && !condition(); tries++) await Task.Delay(25);
        Assert.True(condition());
    }

    [Fact]
    public async Task DisposingTheRuntimeClosesTheCurrentEnginesWalletOnce()
    {
        var runtime = Runtime();
        await runtime.GetEngineAsync();
        Assert.Equal(0, _wallets[0].Disposed);
        await runtime.DisposeAsync();
        runtime.Dispose();
        Assert.Equal(1, _wallets[0].Disposed);
    }

    [Fact]
    public async Task AReplacedOrInvalidatedEngineClosesItsWalletAfterTheGrace()
    {
        var runtime = Runtime();
        var first = await runtime.GetEngineAsync();
        _code = SecondCode;
        Assert.NotSame(first, await runtime.GetEngineAsync());
        await Eventually(() => _wallets[0].Disposed == 1);
        Assert.Equal(0, _wallets[1].Disposed);

        runtime.Invalidate();
        await Eventually(() => _wallets[1].Disposed == 1);
        await runtime.GetEngineAsync();
        await runtime.DisposeAsync();
        Assert.Equal(new[] { 1, 1, 1 }, _wallets.Select(w => w.Disposed));
    }

    [Fact]
    public async Task AFailedWalletCheckIsNotMadeAgainByEveryRequest()
    {
        // Every pay page view, status poll and task run asks for the engine. While the wallet
        // cannot be reached, they get the same refusal at once; the wallet is asked again only
        // after a wait that doubles from one second up to a minute.
        var down = true;
        var runtime = Runtime(wallet => wallet.BeforePreflight = () => down ? throw new NwcTransportException("the relay did not answer") : Task.CompletedTask);
        var now = 1000.0;
        runtime.Monotonic = () => now;

        var first = await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
        for (var i = 0; i < 5; i++)
        {
            var again = await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
            Assert.Equal(first.GetType(), again.GetType());
            Assert.Equal(first.Message, again.Message);
        }
        Assert.Single(_wallets);

        var asked = 1;
        foreach (var wait in new[] { 1, 2, 4, 8, 16, 32, 60, 60 })
        {
            now += wait - 0.01;
            await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
            Assert.Equal(asked, _wallets.Count);
            now += 0.01;
            await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
            Assert.Equal(++asked, _wallets.Count);
        }

        // Saving the settings again, other codes, and the admin page's own checks ask at once.
        runtime.Invalidate();
        await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
        Assert.Equal(++asked, _wallets.Count);
        _code = SecondCode;
        await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
        Assert.Equal(++asked, _wallets.Count);
        Assert.Contains(await runtime.DoctorAsync(), line => line.Contains("wallet preflight: FAILED"));
        Assert.Equal(++asked, _wallets.Count);
        await Assert.ThrowsAnyAsync<Exception>(() => runtime.TestInvoiceAsync());
        Assert.Equal(++asked, _wallets.Count);

        // The wallet is back: the first request after the wait builds the engine, and it stays built.
        down = false;
        await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
        Assert.Equal(asked, _wallets.Count);
        now += 60;
        var engine = await runtime.GetEngineAsync();
        Assert.Equal(++asked, _wallets.Count);
        Assert.Same(engine, await runtime.GetEngineAsync());
        Assert.Equal(asked, _wallets.Count);
        // Every wallet that failed its check was closed at once.
        Assert.All(_wallets.Take(asked - 1), wallet => Assert.Equal(1, wallet.Disposed));
        await runtime.DisposeAsync();
    }

    [Fact]
    public async Task TheEngineIsRebuiltWhenTheStoresCurrenciesChange()
    {
        var orders = (FakeStoreOrders)_services.GetRequiredService<IStoreOrders>();
        var runtime = Runtime();
        var first = await runtime.GetEngineAsync();
        Assert.Equal(new[] { "USD", "EUR", "AUD" }, runtime.PriceCurrencies);
        Assert.Same(first, await runtime.GetEngineAsync());

        // The owner changes the primary currency. The engine built before priced in the old
        // list until the site restarted, so every order in the new currency had no price.
        orders.PrimaryCurrency = "GBP";
        var second = await runtime.GetEngineAsync();
        Assert.NotSame(first, second);
        Assert.Equal(new[] { "GBP", "EUR", "AUD" }, runtime.PriceCurrencies);
        Assert.Same(second, await runtime.GetEngineAsync());
        await Eventually(() => _wallets[0].Disposed == 1);
        await runtime.DisposeAsync();
    }

    [Fact]
    public async Task AWalletRefusedAtPreflightIsClosedAtOnce()
    {
        var runtime = Runtime(wallet => wallet.Inner.Methods.Add("pay_invoice"));
        await Assert.ThrowsAsync<SpendCapableWalletException>(() => runtime.GetEngineAsync());
        Assert.Equal(1, Assert.Single(_wallets).Disposed);
        await runtime.DisposeAsync();
        Assert.Equal(1, _wallets[0].Disposed);
    }
}
