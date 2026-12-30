using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using OpenReceive.AspNetCore;
using OpenReceive.Rates;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Support;
using OpenReceive.Testing;
using OpenReceive.Wallet;

namespace OpenReceive.Tests.Http;

/// <summary>
/// The quickstart path end to end: AddOpenReceive&lt;THost&gt;() + MapOpenReceive() over a real
/// database with FakeWallet and FakeSwapProvider, through the HTTP routes only.
/// </summary>
public sealed class AspNetCoreEngineTests
{
    public sealed class ShopOrders
    {
        public Dictionary<string, OpenReceivePrice> Prices { get; } = new() { ["order-1"] = OpenReceivePrice.Of("USD", "10.00", "Mangoes") };
        public List<string> Fulfilled { get; } = new();
        public List<string> Mailed { get; } = new();
        public bool AllowAll { get; set; } = true;
    }

    /// <summary>A scoped host, the way an app with a DbContext writes it.</summary>
    public sealed class ShopHost(ShopOrders orders) : IOpenReceiveHost, IAfterPaid
    {
        public Task<bool> AuthorizeAsync(AuthorizeContext context, CancellationToken cancellationToken) =>
            Task.FromResult(orders.AllowAll && context.Request is Microsoft.AspNetCore.Http.HttpContext);

        public Task<OpenReceivePrice?> AmountForAsync(string reference, CancellationToken cancellationToken) =>
            Task.FromResult(orders.Prices.GetValueOrDefault(reference));

        public async Task OnPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken)
        {
            await settlement.Session!.ExecuteAsync("INSERT INTO shop_paid (reference) VALUES (?)", settlement.Reference);
            lock (orders) orders.Fulfilled.Add(settlement.Reference);
        }

        public Task AfterPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken)
        {
            Assert.Null(settlement.Session);
            lock (orders) orders.Mailed.Add(settlement.Reference);
            return Task.CompletedTask;
        }
    }

    private sealed class App(TestServer server, TestDb db, FakeWallet wallet, FakeSwapProvider swaps, ShopOrders orders) : IAsyncDisposable
    {
        public TestServer Server => server;
        public TestDb Db => db;
        public FakeWallet Wallet => wallet;
        public FakeSwapProvider Swaps => swaps;
        public ShopOrders Orders => orders;

        public async Task<(HttpStatusCode Status, JsonObject Body)> PostAsync(string path, JsonObject body, string? site = null)
        {
            using var client = server.CreateClient();
            using var request = new HttpRequestMessage(HttpMethod.Post, path) { Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json") };
            if (site is not null) request.Headers.Add("Sec-Fetch-Site", site);
            using var response = await client.SendAsync(request);
            return (response.StatusCode, JsonNode.Parse(await response.Content.ReadAsStringAsync())!.AsObject());
        }

        public async ValueTask DisposeAsync()
        {
            await Task.Run(server.Dispose);
            await db.DisposeAsync();
        }
    }

    private static async Task<App> StartAsync(string dialect, Action<OpenReceiveOptions>? configure = null)
    {
        var db = await TestDb.CreateAsync(dialect);
        await db.ExecuteAsync("CREATE TABLE shop_paid (reference VARCHAR(255))");
        var wallet = new FakeWallet();
        var swaps = new FakeSwapProvider();
        var orders = new ShopOrders();
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddSingleton(orders);
        builder.Services.AddMemoryCache();
        builder.Services.AddOpenReceive<ShopHost>(options =>
        {
            options.UseDatabase(db.Database);
            options.WalletClient = _ => wallet;
            options.SwapProviders = new ISwapProvider[] { swaps };
            options.PriceProvider = new StaticPriceProvider();
            configure?.Invoke(options);
        });
        var app = builder.Build();
        app.MapOpenReceive();
        await app.StartAsync();
        return new App(app.GetTestServer(), db, wallet, swaps, orders);
    }

    [Fact]
    public async Task TheQuickstartFlowRunsThroughTheRoutes()
    {
        await using var app = await StartAsync("sqlite");
        var (status, prepared) = await app.PostAsync("/openreceive/checkouts/prepare", new JsonObject { ["reference"] = "order-1" });
        Assert.Equal(HttpStatusCode.OK, status);
        // $10.00 at the static 50000.00 BTC/USD: 20000 sats.
        Assert.Equal(20_000_000, Json.Long(prepared["amount_msats"]));
        Assert.Equal("Mangoes", Json.String(prepared["description"]));
        Assert.Equal(OpenReceiveTables.SwapPayInAssets.Count, prepared["payment_methods"]!.AsArray().Count);
        (status, var created) = await app.PostAsync("/openreceive/checkouts", new JsonObject { ["reference"] = "order-1" });
        Assert.Equal(HttpStatusCode.Created, status);
        var checkout = created["checkout"]!.AsObject();
        var hash = Json.String(checkout["payment_hash"])!;
        Assert.Null(checkout["created_at_source"]);
        // The invoice carries the host's description; a repeat create re-serves the same attempt.
        Assert.Equal("Mangoes", Json.String(app.Wallet.ListInvoices()[0]["description"]));
        (_, var again) = await app.PostAsync("/openreceive/checkouts", new JsonObject { ["reference"] = "order-1" });
        Assert.Equal(hash, Json.String(again["checkout"]!["payment_hash"]));
        Assert.Equal(1, app.Wallet.MintCount);
        (_, var pending) = await app.PostAsync("/openreceive/payments/check", new JsonObject { ["reference"] = "order-1", ["payment_hash"] = hash });
        Assert.Equal("pending", Json.String(pending["status"]));
        app.Wallet.SettleInvoice(hash);
        // The gate holds the next scan for its interval; a later check is served from the pass.
        await Task.Delay(TimeSpan.FromSeconds(3.2));
        (status, var paid) = await app.PostAsync("/openreceive/payments/check", new JsonObject { ["reference"] = "order-1", ["payment_hash"] = hash });
        Assert.Equal(HttpStatusCode.OK, status);
        Assert.Equal("settled", Json.String(paid["status"]));
        Assert.Null(paid["details"]?["transaction"]?["preimage"]);
        Assert.Equal(new[] { "order-1" }, app.Orders.Fulfilled);
        Assert.Equal(new[] { "order-1" }, app.Orders.Mailed);
        Assert.Single(await app.Db.QueryAsync("SELECT * FROM shop_paid"));
        // A paid order answers its receipt on prepare and refuses every new attempt.
        (_, var receipt) = await app.PostAsync("/openreceive/checkouts/prepare", new JsonObject { ["reference"] = "order-1" });
        Assert.Equal(hash, Json.String(receipt["paid"]!["payment_hash"]));
        (status, _) = await app.PostAsync("/openreceive/swaps", new JsonObject { ["reference"] = "order-1", ["pay_in_asset"] = "USDT_TRON" });
        Assert.Equal(HttpStatusCode.Conflict, status);
    }

    /// <summary>
    /// The check before a new invoice or swap ends where a scheduled window does, and never at
    /// this host's own time: a wallet whose clock runs three minutes ahead lists the paid invoice
    /// after the host's "now". The payer comes back before any scan and picks another way to pay.
    /// </summary>
    [Fact]
    public async Task APaidInvoiceIsFoundWhenTheWalletsClockRunsAhead()
    {
        var ahead = new FakeWallet(() => Clocks.System() + 180);
        await using var app = await StartAsync("sqlite", options =>
        {
            options.WalletClient = _ => ahead;
            options.OpportunisticReconcile = OpportunisticReconcileOptions.Disabled;
        });
        var before = Clocks.System();
        var (status, created) = await app.PostAsync("/openreceive/checkouts", new JsonObject { ["reference"] = "order-1" });
        Assert.Equal(HttpStatusCode.Created, status);
        var hash = Json.String(created["checkout"]!["payment_hash"])!;
        Assert.True(Json.Long(ahead.ListInvoices().Single()["created_at"]) >= before + 180);
        ahead.SettleInvoice(hash);
        (status, var refused) = await app.PostAsync("/openreceive/swaps", new JsonObject { ["reference"] = "order-1", ["pay_in_asset"] = "USDT_TRON" });
        Assert.Equal(HttpStatusCode.Conflict, status);
        Assert.Contains("already", Json.String(refused["message"]), StringComparison.OrdinalIgnoreCase);
        Assert.Equal(new[] { "order-1" }, app.Orders.Fulfilled);
        Assert.Equal(1, ahead.MintCount);
        Assert.Equal(0, app.Swaps.CreateCalls);
        Assert.Equal("settled", (await app.Db.Repository().FindByPaymentHashAsync(hash))!.Status);
    }

    /// <summary>
    /// A memo in the request body that is not a string counts as no memo: the invoice carries
    /// the host's own description, as it does in the other engines, and the create is not refused.
    /// </summary>
    [Fact]
    public async Task AMemoThatIsNotAStringCountsAsNoMemo()
    {
        await using var app = await StartAsync("sqlite");
        var index = 0;
        foreach (var memo in new JsonNode?[] { JsonValue.Create(5), JsonValue.Create(true), new JsonObject { ["text"] = "x" }, new JsonArray("x") })
        {
            var reference = $"order-memo-{index++}";
            app.Orders.Prices[reference] = OpenReceivePrice.Of("USD", "10.00", "Mangoes");
            var (status, created) = await app.PostAsync("/openreceive/checkouts", new JsonObject { ["reference"] = reference, ["memo"] = memo });
            Assert.True(HttpStatusCode.Created == status, created.ToJsonString());
            Assert.Equal("Mangoes", Json.String(app.Wallet.ListInvoices().Last()["description"]));
        }
        // A string memo is still the payer-facing copy the client chose.
        app.Orders.Prices["order-memo-own"] = OpenReceivePrice.Of("USD", "10.00", "Mangoes");
        await app.PostAsync("/openreceive/checkouts", new JsonObject { ["reference"] = "order-memo-own", ["memo"] = "Two mangoes" });
        Assert.Equal("Two mangoes", Json.String(app.Wallet.ListInvoices().Last()["description"]));
        // A swap's shadow invoice follows the same rule.
        app.Orders.Prices["order-memo-swap"] = OpenReceivePrice.Of("USD", "10.00", "Mangoes");
        var (swapStatus, _) = await app.PostAsync("/openreceive/swaps", new JsonObject { ["reference"] = "order-memo-swap", ["pay_in_asset"] = "USDT_TRON", ["memo"] = 5 });
        Assert.Equal(HttpStatusCode.Created, swapStatus);
        Assert.Equal("Mangoes", Json.String(app.Wallet.ListInvoices().Last()["description"]));
    }

    [Fact]
    public async Task ASwapAttemptKeepsItsCredentialServerSide()
    {
        await using var app = await StartAsync("sqlite");
        var (status, body) = await app.PostAsync("/openreceive/swaps", new JsonObject { ["reference"] = "order-1", ["pay_in_asset"] = "USDT_TRON" });
        Assert.Equal(HttpStatusCode.Created, status);
        var swap = body["swap"]!.AsObject();
        Assert.Equal("T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb", Json.String(swap["deposit_address"]));
        Assert.Equal("1.05", Json.String(swap["deposit_amount"]));
        Assert.Null(swap["swap_data"]);
        Assert.DoesNotContain("testkit-token", body.ToJsonString());
        var hash = Json.String(swap["payment_hash"])!;
        // The shadow invoice honours the provider's expiry floor.
        var invoice = app.Wallet.ListInvoices().Single();
        Assert.Equal(FakeSwapProvider.DefaultInvoiceExpirySeconds, Json.Long(invoice["expires_at"]) - Json.Long(invoice["created_at"]));
        var row = await app.Db.Repository().FindByPaymentHashAsync(hash);
        Assert.Equal("testkit-token-1", Json.String(row!.SwapData!["provider_order"]!["provider_token"]));
        app.Swaps.ForceRefundRequired("USDT_TRON");
        (status, var refund) = await app.PostAsync("/openreceive/swaps/refunds", new JsonObject { ["reference"] = "order-1", ["payment_hash"] = hash, ["refund_address"] = "not-an-address" });
        Assert.Equal(HttpStatusCode.BadRequest, status);
        Assert.Contains("not a valid USDT_TRON address", Json.String(refund["message"]));
        (status, refund) = await app.PostAsync("/openreceive/swaps/refunds", new JsonObject { ["reference"] = "order-1", ["payment_hash"] = hash, ["refund_address"] = "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb" });
        Assert.Equal(HttpStatusCode.OK, status);
        Assert.Equal("refund_pending", Json.String(refund["provider_state"]));
        Assert.Single(app.Swaps.RefundCalls);
    }

    [Fact]
    public async Task TheMountRefusesWhatTheContractRefuses()
    {
        await using var app = await StartAsync("sqlite");
        var (status, body) = await app.PostAsync("/openreceive/checkouts", new JsonObject { ["reference"] = "order-1" }, site: "cross-site");
        Assert.Equal(HttpStatusCode.Forbidden, status);
        Assert.Equal("FORBIDDEN", Json.String(body["code"]));
        (status, body) = await app.PostAsync("/openreceive/checkouts", new JsonObject { ["reference"] = "unknown" });
        Assert.Equal(HttpStatusCode.NotFound, status);
        Assert.Equal("Unknown reference.", Json.String(body["message"]));
        app.Orders.AllowAll = false;
        (status, _) = await app.PostAsync("/openreceive/checkouts", new JsonObject { ["reference"] = "order-1" });
        Assert.Equal(HttpStatusCode.Forbidden, status);
        using var client = app.Server.CreateClient();
        using var outside = await client.GetAsync("/elsewhere");
        Assert.Equal(HttpStatusCode.NotFound, outside.StatusCode);
        using var wrongMethod = await client.GetAsync("/openreceive/payments/check");
        Assert.Equal(HttpStatusCode.MethodNotAllowed, wrongMethod.StatusCode);
        using var rates = await client.GetAsync("/openreceive/rates");
        Assert.Equal("50000.00", Json.String(JsonNode.Parse(await rates.Content.ReadAsStringAsync())!["bitcoin"]!["usd"]));
    }

    [Fact]
    public async Task ASpendCapableWalletStopsTheAppFromStarting()
    {
        var db = await TestDb.CreateAsync("sqlite");
        await using var _ = db;
        var wallet = new FakeWallet();
        wallet.Methods.Add("pay_invoice");
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddSingleton(new ShopOrders());
        builder.Services.AddOpenReceive<ShopHost>(options =>
        {
            options.UseDatabase(db.Database);
            options.WalletClient = _ => wallet;
            options.DisablePrices = true;
            options.SwapProviders = Array.Empty<ISwapProvider>();
        });
        await using var app = builder.Build();
        var error = await Assert.ThrowsAsync<SpendCapableWalletException>(() => app.StartAsync());
        Assert.Contains("pay_invoice", error.Message);
        Assert.Contains("NOT receive-only", error.Message);
    }

    [Fact]
    public async Task TheNotificationsWorkerSettlesFromAPaymentReceived()
    {
        await using var app = await StartAsync("sqlite", options =>
        {
            options.RunNotificationsWorker = true;
            options.OpportunisticReconcile = OpportunisticReconcileOptions.Disabled;
        });
        var (_, created) = await app.PostAsync("/openreceive/checkouts", new JsonObject { ["reference"] = "order-1" });
        var hash = Json.String(created["checkout"]!["payment_hash"])!;
        // Wait for the worker's subscription, then deliver an authenticated payment_received.
        for (var i = 0; i < 50 && app.Orders.Fulfilled.Count == 0; i++)
        {
            if (i == 5) app.Wallet.SettleInvoice(hash, notify: true);
            await Task.Delay(100);
        }
        Assert.Equal(new[] { "order-1" }, app.Orders.Fulfilled);
        Assert.Equal("settled", (await app.Db.Repository().FindByPaymentHashAsync(hash))!.Status);
    }

    [Fact]
    public async Task DoctorReportsPresenceOnly()
    {
        await using var app = await StartAsync("sqlite");
        var runtime = app.Server.Services.GetRequiredService<OpenReceiveRuntime>();
        var lines = await runtime.DoctorAsync();
        Assert.Contains(lines, l => l.Contains("host:") && l.Contains(nameof(ShopHost)));
        Assert.Contains(lines, l => l.StartsWith("  wallet preflight: ok", StringComparison.Ordinal));
        Assert.Contains(lines, l => l.Contains("engine mounted:   at /openreceive"));
    }

    [Fact]
    public async Task ARouterResolvedPerRequestMountsTheSameRoutes()
    {
        await using var db = await TestDb.CreateAsync("sqlite");
        var wallet = new FakeWallet();
        var orders = new ShopOrders();
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddSingleton(orders);
        var app = builder.Build();
        global::OpenReceive.Server.Engine? engine = null;
        var configured = false;
        app.MapOpenReceive("/pay-api", async context =>
        {
            // A store that has no wallet code yet answers the opaque 500 until it is saved.
            if (!configured) throw new ConfigurationException("no wallet code saved yet");
            if (engine is not null) return engine.Router;
            var service = await Service.CreateAsync(wallet, new ServiceOptions { PriceProvider = new StaticPriceProvider(), SwapProviders = Array.Empty<ISwapProvider>() });
            engine = new global::OpenReceive.Server.Engine(new ShopHost(orders), db.Repository(), service, new EngineOptions { Prefix = "/pay-api" });
            return engine.Router;
        });
        await app.StartAsync();
        using var client = app.GetTestServer().CreateClient();
        async Task<(HttpStatusCode, JsonObject)> Post(string path)
        {
            using var response = await client.PostAsync(path, new StringContent(new JsonObject { ["reference"] = "order-1" }.ToJsonString(), Encoding.UTF8, "application/json"));
            return (response.StatusCode, JsonNode.Parse(await response.Content.ReadAsStringAsync())!.AsObject());
        }
        var (status, body) = await Post("/pay-api/checkouts");
        Assert.Equal(HttpStatusCode.InternalServerError, status);
        Assert.Equal("INTERNAL", Json.String(body["code"]));
        configured = true;
        (status, body) = await Post("/pay-api/checkouts");
        Assert.Equal(HttpStatusCode.Created, status);
        Assert.Equal(64, Json.String(body["checkout"]!["payment_hash"])!.Length);
        await app.StopAsync();
    }

    // ---- the lazily built engine waits before it asks a failing wallet again ----

    /// <summary>FakeWallet whose preflight is a test delegate, with a count of how often the wallet was asked.</summary>
    private sealed class CheckedWallet : IReceiveNwcClient
    {
        private readonly FakeWallet _inner = new();
        public int Preflights;
        public Func<CancellationToken, Task>? BeforePreflight;
        public List<string> Methods => _inner.Methods;

        public async Task<JsonObject> PreflightAsync(CancellationToken cancellationToken = default)
        {
            Interlocked.Increment(ref Preflights);
            if (BeforePreflight is { } before) await before(cancellationToken);
            return await _inner.PreflightAsync(cancellationToken);
        }

        public Task<JsonNode?> MakeInvoiceAsync(JsonObject parameters, CancellationToken cancellationToken = default) => _inner.MakeInvoiceAsync(parameters, cancellationToken);
        public Task<JsonNode?> ListTransactionsAsync(JsonObject parameters, CancellationToken cancellationToken = default) => _inner.ListTransactionsAsync(parameters, cancellationToken);
        public int Subscriptions;

        public Task SubscribeNotificationsAsync(Func<JsonObject, Task> handler, CancellationToken cancellationToken = default)
        {
            Interlocked.Increment(ref Subscriptions);
            return _inner.SubscribeNotificationsAsync(handler, cancellationToken);
        }
    }

    private static async Task<(ServiceProvider Services, OpenReceiveRuntime Runtime, TestDb Db)> LazyRuntimeAsync(CheckedWallet wallet, Action<OpenReceiveOptions>? configure = null)
    {
        var db = await TestDb.CreateAsync("sqlite");
        var services = new ServiceCollection();
        services.AddSingleton(new ShopOrders());
        services.AddOpenReceive<ShopHost>(options =>
        {
            options.UseDatabase(db.Database);
            options.WalletClient = _ => wallet;
            options.DisablePrices = true;
            options.SwapProviders = Array.Empty<ISwapProvider>();
            options.EagerStart = false;
            configure?.Invoke(options);
        });
        var provider = services.BuildServiceProvider();
        return (provider, provider.GetRequiredService<OpenReceiveRuntime>(), db);
    }

    [Fact]
    public async Task TheNotificationsWorkerWaitsForAWalletThatWasDownWhenTheAppStarted()
    {
        var down = true;
        var wallet = new CheckedWallet { BeforePreflight = _ => down ? throw new NwcTransportException("the relay did not answer") : Task.CompletedTask };
        var (services, runtime, db) = await LazyRuntimeAsync(wallet, options => options.RunNotificationsWorker = true);
        await using var disposeServices = services;
        await using var disposeDb = db;
        var now = 1000.0;
        runtime.Monotonic = () => now;
        var waits = new List<double>();
        runtime.WorkerRetryDelay = (wait, _) =>
        {
            lock (waits)
            {
                waits.Add(wait.TotalSeconds);
                if (waits.Count == 3) down = false; // the wallet comes back during the third wait
            }
            now += wait.TotalSeconds;
            return Task.CompletedTask;
        };
        var hosted = services.GetServices<Microsoft.Extensions.Hosting.IHostedService>().ToList();
        foreach (var service in hosted) await service.StartAsync(CancellationToken.None);
        try
        {
            for (var i = 0; i < 100 && wallet.Subscriptions == 0; i++) await Task.Delay(50);
            // The worker used to stop at the first failed check and never ran in that process.
            Assert.Equal(1, wallet.Subscriptions);
            Assert.Equal(new[] { 1.0, 2.0, 4.0 }, waits);
            Assert.Equal(4, wallet.Preflights);
        }
        finally
        {
            foreach (var service in hosted) await service.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task AFailedWalletCheckIsMadeAgainOnlyAfterAWaitThatDoublesUpToAMinute()
    {
        var wallet = new CheckedWallet { BeforePreflight = _ => throw new NwcTransportException("the relay did not answer") };
        var (services, runtime, db) = await LazyRuntimeAsync(wallet);
        await using var disposeServices = services;
        await using var disposeDb = db;
        var now = 1000.0;
        runtime.Monotonic = () => now;

        // The first call asks the wallet; the calls behind it get the same refusal and ask nothing.
        var first = await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
        for (var i = 0; i < 5; i++)
        {
            var again = await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
            Assert.Equal(first.GetType(), again.GetType());
            Assert.Equal(first.Message, again.Message);
        }
        Assert.Equal(1, wallet.Preflights);

        // One second, then two, four … up to a minute, and a minute from then on.
        var asked = 1;
        foreach (var wait in new[] { 1, 2, 4, 8, 16, 32, 60, 60, 60 })
        {
            now += wait - 0.01;
            await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
            Assert.Equal(asked, wallet.Preflights);
            now += 0.01;
            await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
            Assert.Equal(++asked, wallet.Preflights);
        }

        // The doctor asks now, whatever an earlier check found.
        var lines = await runtime.DoctorAsync();
        Assert.Equal(++asked, wallet.Preflights);
        Assert.Contains(lines, l => l.Contains("wallet preflight: FAILED"));

        // The wallet is back: the first call after the wait builds the engine, and it stays built.
        wallet.BeforePreflight = null;
        await Assert.ThrowsAnyAsync<Exception>(() => runtime.GetEngineAsync());
        Assert.Equal(asked, wallet.Preflights);
        now += 60;
        var engine = await runtime.GetEngineAsync();
        Assert.Equal(++asked, wallet.Preflights);
        Assert.True(ReferenceEquals(engine, await runtime.GetEngineAsync()));
        Assert.Equal(asked, wallet.Preflights);
    }

    [Fact]
    public async Task ASpendCapableWalletIsRefusedTheSameWayDuringTheWait()
    {
        var wallet = new CheckedWallet();
        wallet.Methods.Add("pay_invoice");
        var (services, runtime, db) = await LazyRuntimeAsync(wallet);
        await using var disposeServices = services;
        await using var disposeDb = db;
        var now = 5.0;
        runtime.Monotonic = () => now;
        var first = await Assert.ThrowsAsync<SpendCapableWalletException>(() => runtime.GetEngineAsync());
        var waiting = await Assert.ThrowsAsync<SpendCapableWalletException>(() => runtime.GetEngineAsync());
        Assert.Equal(first.Message, waiting.Message);
        Assert.Contains("pay_invoice", waiting.Message);
        Assert.Equal(1, wallet.Preflights);
        // A code that is replaced by a receive-only one is accepted at the next check.
        wallet.Methods.Remove("pay_invoice");
        now += 1;
        Assert.NotNull(await runtime.GetEngineAsync());
        Assert.Equal(2, wallet.Preflights);
    }

    [Fact]
    public async Task ACallerThatGivesUpStartsNoWait()
    {
        var wallet = new CheckedWallet { BeforePreflight = ct => Task.Delay(Timeout.Infinite, ct) };
        var (services, runtime, db) = await LazyRuntimeAsync(wallet);
        await using var disposeServices = services;
        await using var disposeDb = db;
        runtime.Monotonic = () => 5.0;
        using var gaveUp = new CancellationTokenSource(TimeSpan.FromMilliseconds(100));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => runtime.GetEngineAsync(gaveUp.Token));
        // It said nothing about the wallet: the next call asks at once.
        wallet.BeforePreflight = null;
        Assert.NotNull(await runtime.GetEngineAsync());
        Assert.Equal(2, wallet.Preflights);
    }

    // ---- what the routes put in a body ----

    private sealed class ListLogger : ILogger
    {
        public List<string> Lines { get; } = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            lock (Lines) Lines.Add(formatter(state, exception));
        }
    }

    /// <summary>FakeWallet whose make_invoice fails the way a test says.</summary>
    private sealed class FailingMint(Exception failure) : IReceiveNwcClient
    {
        private readonly FakeWallet _inner = new();
        public Task<JsonObject> PreflightAsync(CancellationToken cancellationToken = default) => _inner.PreflightAsync(cancellationToken);
        public Task<JsonNode?> MakeInvoiceAsync(JsonObject parameters, CancellationToken cancellationToken = default) => Task.FromException<JsonNode?>(failure);
        public Task<JsonNode?> ListTransactionsAsync(JsonObject parameters, CancellationToken cancellationToken = default) => _inner.ListTransactionsAsync(parameters, cancellationToken);
        public Task SubscribeNotificationsAsync(Func<JsonObject, Task> handler, CancellationToken cancellationToken = default) => _inner.SubscribeNotificationsAsync(handler, cancellationToken);
    }

    private static async Task<(global::OpenReceive.Server.Engine Engine, TestDb Db, ShopOrders Orders)> EngineAsync(IReceiveNwcClient wallet, ILogger? logger = null)
    {
        var db = await TestDb.CreateAsync("sqlite");
        await db.ExecuteAsync("CREATE TABLE shop_paid (reference VARCHAR(255))");
        var orders = new ShopOrders();
        var service = await Service.CreateAsync(wallet, new ServiceOptions { PriceProvider = new StaticPriceProvider(), SwapProviders = Array.Empty<ISwapProvider>(), Environment = new Dictionary<string, string?>(), Logger = logger });
        return (new global::OpenReceive.Server.Engine(new ShopHost(orders), db.Repository(), service, new EngineOptions { Logger = logger }), db, orders);
    }

    private static async Task<(int Status, JsonObject Body)> RouteAsync(global::OpenReceive.Server.Engine engine, string path, JsonObject body)
    {
        var bytes = Encoding.UTF8.GetBytes(body.ToJsonString());
        var response = await engine.Router.HandleAsync(new OpenReceiveHttpRequest
        {
            Method = "POST",
            Path = "/openreceive" + path,
            Header = name => name.Equals("content-type", StringComparison.OrdinalIgnoreCase) ? "application/json" : null,
            Body = new MemoryStream(bytes),
            ContentLength = bytes.Length,
            HostRequest = new Microsoft.AspNetCore.Http.DefaultHttpContext(),
        });
        return (response.Status, (JsonObject)response.Body!);
    }

    public static TheoryData<string, int, string, string> WalletFailures() => new()
    {
        // A relay that is down: the transport's own words name the relay.
        { "transport", 503, "WALLET_UNAVAILABLE", "NWC wallet service is unavailable." },
        // The wallet answered with its node's own error line.
        { "wallet", 503, "INTERNAL", "NWC wallet service returned an internal error." },
        { "restricted", 502, "RESTRICTED", "NWC wallet service restricted this request." },
        { "timeout", 503, "TIMEOUT", "NWC wallet service request timed out." },
    };

    [Theory]
    [MemberData(nameof(WalletFailures))]
    public async Task APayerReadsAFixedSentenceForAFailedWalletCallAndTheLogKeepsTheWalletsWords(string kind, int status, string code, string sentence)
    {
        const string words = "could not reach wss://relay.internal.example:7447/v1 (lnd-7 at 10.0.0.12)";
        Exception failure = kind switch
        {
            "transport" => new NwcTransportException("NWC make_invoice failed: " + words),
            "wallet" => new NwcRequestException("make_invoice", "INTERNAL", words),
            "restricted" => new NwcRequestException("make_invoice", "RESTRICTED", words),
            _ => new TimeoutException("NWC make_invoice timed out: " + words),
        };
        var logger = new ListLogger();
        var (engine, db, _) = await EngineAsync(new FailingMint(failure), logger);
        await using var disposeDb = db;
        await using var disposeEngine = engine;

        var (answered, body) = await RouteAsync(engine, "/checkouts", new JsonObject { ["reference"] = "order-1" });
        Assert.Equal(status, answered);
        Assert.Equal(code, Json.String(body["code"]));
        Assert.Equal(sentence, Json.String(body["message"]));
        Assert.Equal(status == 503, body["retryable"]!.GetValue<bool>());
        foreach (var leaked in new[] { "relay.internal.example", "wss://", "lnd-7", "10.0.0.12" }) Assert.DoesNotContain(leaked, body.ToJsonString());
        // The operator still reads why, under the request id the payer can quote.
        var line = Assert.Single(logger.Lines, l => l.Contains("wallet.call.failed"));
        Assert.Contains(words, line);
        Assert.Contains(Json.String(body["request_id"])!, line);
    }

    /// <summary>The property names a schema of spec/openapi/openreceive-http.v1.yaml allows, read from the file's own indentation.</summary>
    private static HashSet<string> SchemaProperties(string schema, string? nested = null)
    {
        var lines = File.ReadAllLines(Path.Combine(TestVectors.Root, "spec", "openapi", "openreceive-http.v1.yaml"));
        var at = Array.IndexOf(lines, $"    {schema}:");
        Assert.True(at >= 0, $"schema {schema} not found");
        var indent = 6;
        if (nested is not null)
        {
            at = Array.FindIndex(lines, at, l => l == $"        {nested}:");
            indent = 10;
        }
        var prefix = new string(' ', indent);
        at = Array.FindIndex(lines, at, l => l == prefix + "properties:");
        var names = new HashSet<string>(StringComparer.Ordinal);
        for (var i = at + 1; i < lines.Length; i++)
        {
            var line = lines[i];
            if (line.Trim().Length == 0) continue;
            if (!line.StartsWith(prefix + "  ", StringComparison.Ordinal)) break;
            if (line[indent + 2] != ' ') names.Add(line[(indent + 2)..line.IndexOf(':')]);
        }
        Assert.NotEmpty(names);
        return names;
    }

    private static void AssertIsAPaymentCheck(JsonObject body)
    {
        Assert.Empty(body.Select(p => p.Key).Except(SchemaProperties("PaymentCheck")));
        Assert.Empty(body.Select(p => p.Key).Where(key => key.StartsWith('_') || key.Contains("coverage")));
        if (body["details"] is not JsonObject details) return;
        Assert.Empty(details.Select(p => p.Key).Except(SchemaProperties("PaymentDetails")));
        // The schema requires it, as a whole number of seconds.
        Assert.NotNull(Json.Long(details["observed_at"]));
        if (details["transaction"] is JsonObject transaction)
        {
            Assert.Empty(transaction.Select(p => p.Key).Except(SchemaProperties("PaymentDetails", "transaction")));
        }
    }

    [Fact]
    public async Task PaymentsCheckCarriesNoFieldTheContractDoesNotName()
    {
        Assert.Contains("payment_methods", SchemaProperties("PaymentCheck"));
        Assert.Contains("settled_at", SchemaProperties("PaymentDetails", "transaction"));
        await using var app = await StartAsync("sqlite");
        var (_, created) = await app.PostAsync("/openreceive/checkouts", new JsonObject { ["reference"] = "order-1" });
        var hash = Json.String(created["checkout"]!["payment_hash"])!;
        var check = new JsonObject { ["reference"] = "order-1", ["payment_hash"] = hash };
        // Inside the gate's interval: answered from the row.
        var (_, fromRow) = await app.PostAsync("/openreceive/payments/check", (JsonObject)check.DeepClone());
        Assert.Equal("pending", Json.String(fromRow["status"]));
        AssertIsAPaymentCheck(fromRow);
        // After it: answered from the pass that ran, which saw the invoice unpaid in the wallet.
        await Task.Delay(TimeSpan.FromSeconds(3.2));
        var (_, fromPass) = await app.PostAsync("/openreceive/payments/check", (JsonObject)check.DeepClone());
        Assert.Equal("pending", Json.String(fromPass["status"]));
        AssertIsAPaymentCheck(fromPass);
        app.Wallet.SettleInvoice(hash);
        await Task.Delay(TimeSpan.FromSeconds(3.2));
        var (_, settled) = await app.PostAsync("/openreceive/payments/check", (JsonObject)check.DeepClone());
        Assert.Equal("settled", Json.String(settled["status"]));
        Assert.NotNull(settled["details"]);
        Assert.NotNull(settled["paid"]);
        AssertIsAPaymentCheck(settled);
    }

    [Fact]
    public async Task ANotificationWhoseSettledAtHasAFractionOfASecondSettlesTheAttempt()
    {
        var wallet = new FakeWallet();
        var (engine, db, orders) = await EngineAsync(wallet);
        await using var disposeDb = db;
        await using var disposeEngine = engine;
        var (status, created) = await RouteAsync(engine, "/checkouts", new JsonObject { ["reference"] = "order-1" });
        Assert.Equal(201, status);
        var hash = Json.String(created["checkout"]!["payment_hash"])!;
        // As a wallet writes it on the wire; the wallet's own history still shows the invoice unpaid.
        var notification = JsonNode.Parse("""
            {"notification_type":"payment_received","notification":{"type":"incoming","payment_hash":"HASH",
             "amount":20000000,"created_at":1717171700.25,"settled_at":1717171717.5}}
            """.Replace("HASH", hash))!.AsObject();
        Assert.True(await engine.Reconciler.SettleFromNotificationAsync(notification));
        var row = await db.Repository().FindByPaymentHashAsync(hash);
        Assert.Equal("settled", row!.Status);
        Assert.Equal(1717171717, row.PaidAt);
        Assert.Equal(new[] { "order-1" }, orders.Fulfilled);
    }
}
