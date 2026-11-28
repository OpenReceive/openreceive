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
}
