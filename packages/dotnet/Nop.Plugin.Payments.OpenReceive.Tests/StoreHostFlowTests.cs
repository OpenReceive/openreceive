using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Nop.Core.Domain.Orders;
using Nop.Core.Domain.Payments;
using Nop.Plugin.Payments.OpenReceive.Services;
using OpenReceive.Rates;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Swaps;
using OpenReceive.Testing;

namespace Nop.Plugin.Payments.OpenReceive.Tests;

/// <summary>
/// The plugin's host over the real engine: FakeWallet for the wallet, a SQLite file for the
/// store's database (the engine's own DDL, default table names, as the install migration
/// creates them), and nopCommerce's orders in memory. Requests go through the engine's router
/// with an HttpContext, the way the /openreceive endpoints call it.
/// </summary>
public sealed class StoreHostFlowTests : IAsyncLifetime
{
    private readonly string _path = Path.Combine(Path.GetTempPath(), $"openreceive-nop-{Guid.NewGuid():N}.db");
    private readonly FakeStoreOrders _orders = new();
    private readonly FakeWallet _wallet = new();
    private readonly HttpContextAccessor _accessor = new();
    private IOpenReceiveDatabase _database = null!;
    private ServiceProvider _services = null!;
    private Engine _engine = null!;

    public async ValueTask InitializeAsync()
    {
        _database = new OpenReceiveDatabase(() => new SqliteConnection($"Data Source={_path};Pooling=False"), SqlDialect.Sqlite);
        await PaymentsSchema.MigrateAsync(_database);
        var collection = new ServiceCollection();
        collection.AddSingleton<IStoreOrders>(_orders);
        collection.AddSingleton(new PaymentGrants(new EphemeralDataProtectionProvider()));
        _services = collection.BuildServiceProvider();
        // The store's quotable currencies, as StoreRuntime builds them: USD, EUR, AUD.
        var currencies = OrderRules.PriceCurrencies(_orders.PrimaryCurrency, await _orders.StoreCurrencyCodesAsync());
        var service = await Service.CreateAsync(_wallet, new ServiceOptions
        {
            PriceProvider = new StaticPriceProvider(),
            PriceCurrencies = currencies,
            SwapProviders = Array.Empty<ISwapProvider>(),
            Environment = new Dictionary<string, string?>(),
        });
        var host = new StoreHost(_services, _accessor, () => currencies, () => _database);
        _engine = new Engine(host, new SqlPaymentRepository(_database), service, new EngineOptions { Prefix = OpenReceiveDefaults.ApiPrefix });
        _orders.Add(OrderRulesTests.NewOrder(id: 7, total: 10m));
        _orders.CurrentCustomerId = 41;
    }

    public async ValueTask DisposeAsync()
    {
        await _services.DisposeAsync();
        SqliteConnection.ClearAllPools();
        File.Delete(_path);
    }

    private DefaultHttpContext Context(string? cookie = null)
    {
        var context = new DefaultHttpContext { RequestServices = _services };
        if (cookie is not null) context.Request.Headers.Cookie = cookie;
        return context;
    }

    private async Task<(HttpStatusCode Status, JsonObject Body)> PostAsync(string route, JsonObject body, HttpContext? context = null)
    {
        context ??= Context();
        _accessor.HttpContext = context;
        try
        {
            var bytes = Encoding.UTF8.GetBytes(body.ToJsonString());
            var response = await _engine.Router.HandleAsync(new OpenReceiveHttpRequest
            {
                Method = "POST",
                Path = OpenReceiveDefaults.ApiPrefix + route,
                Header = name => name.Equals("content-type", StringComparison.OrdinalIgnoreCase) ? "application/json" : null,
                Body = new MemoryStream(bytes),
                ContentLength = bytes.Length,
                HostRequest = context,
            });
            return ((HttpStatusCode)response.Status, response.Body as JsonObject ?? new JsonObject());
        }
        finally
        {
            _accessor.HttpContext = null;
        }
    }

    private async Task<string> CreateAsync(string reference = "7")
    {
        var (status, created) = await PostAsync("/checkouts", new JsonObject { ["reference"] = reference });
        Assert.Equal(HttpStatusCode.Created, status);
        return created["checkout"]!["payment_hash"]!.GetValue<string>();
    }

    private Task<bool> SettleAsync(string hash) => _engine.SettleAsync(new SettlementEvent(hash, DateTimeOffset.UtcNow.ToUnixTimeSeconds(), null));

    [Fact]
    public async Task AnOrderInAustralianDollarsIsQuotedInAud()
    {
        // nopCommerce keeps the total in the primary currency (US$12.50) with the rate the
        // customer checked out at (1.6): A$20.00, at the static 80000.00 BTC/AUD.
        _orders.Add(OrderRulesTests.NewOrder(id: 8, total: 12.50m, currency: "AUD", rate: 1.6m));
        var (status, created) = await PostAsync("/checkouts", new JsonObject { ["reference"] = "8" });
        Assert.Equal(HttpStatusCode.Created, status);
        var checkout = created["checkout"]!;
        Assert.Equal(25_000_000, checkout["amount_msats"]!.GetValue<long>());
        Assert.Equal("AUD", checkout["fiat_quote"]!["fiat"]!["currency"]!.GetValue<string>());
        Assert.Equal("20.00", checkout["fiat_quote"]!["fiat"]!["value"]!.GetValue<string>());
        Assert.Equal("80000.00", checkout["fiat_quote"]!["btc_fiat_price"]!.GetValue<string>());
    }

    [Fact]
    public async Task TheOrdersCustomerPaysAndTheOrderIsMarkedPaid()
    {
        var (status, prepared) = await PostAsync("/checkouts/prepare", new JsonObject { ["reference"] = "7" });
        Assert.Equal(HttpStatusCode.OK, status);
        // $10.00 at the static 50000.00 BTC/USD.
        Assert.Equal(20_000_000, prepared["amount_msats"]!.GetValue<long>());
        Assert.Equal("Order 7", prepared["description"]!.GetValue<string>());
        var hash = await CreateAsync();
        (_, var pending) = await PostAsync("/payments/check", new JsonObject { ["reference"] = "7", ["payment_hash"] = hash });
        Assert.Equal("pending", pending["status"]!.GetValue<string>());
        Assert.Equal(PaymentStatus.Pending, _orders.Orders[7].PaymentStatus);

        _wallet.SettleInvoice(hash);
        // The durable gate holds the next wallet scan for its interval.
        await Task.Delay(TimeSpan.FromSeconds(3.2));
        (status, var paid) = await PostAsync("/payments/check", new JsonObject { ["reference"] = "7", ["payment_hash"] = hash });
        Assert.Equal(HttpStatusCode.OK, status);
        Assert.Equal("settled", paid["status"]!.GetValue<string>());

        var order = _orders.Orders[7];
        Assert.Equal(PaymentStatus.Paid, order.PaymentStatus);
        Assert.Equal(hash, order.CaptureTransactionId);
        Assert.Contains(Completion.PaidNote(hash), _orders.Notes[7]);
        Assert.Equal(1, _orders.MarkPaidCalls);
        // A paid order answers its receipt and refuses a new attempt.
        (_, var receipt) = await PostAsync("/checkouts/prepare", new JsonObject { ["reference"] = "7" });
        Assert.Equal(hash, receipt["paid"]!["payment_hash"]!.GetValue<string>());
        (status, _) = await PostAsync("/checkouts", new JsonObject { ["reference"] = "7" });
        Assert.Equal(HttpStatusCode.Conflict, status);
    }

    [Fact]
    public async Task AnotherCustomerIsRefusedUnlessTheirBrowserOpenedThePayLink()
    {
        _orders.CurrentCustomerId = 99;
        var (status, _) = await PostAsync("/checkouts", new JsonObject { ["reference"] = "7" });
        Assert.Equal(HttpStatusCode.Forbidden, status);
        var grants = _services.GetRequiredService<PaymentGrants>();
        (status, _) = await PostAsync("/checkouts", new JsonObject { ["reference"] = "7" }, Context($"{OpenReceiveDefaults.GrantsCookie}={grants.Add(null, 8)}"));
        Assert.Equal(HttpStatusCode.Forbidden, status);
        (status, _) = await PostAsync("/checkouts", new JsonObject { ["reference"] = "7" }, Context($"{OpenReceiveDefaults.GrantsCookie}={grants.Add(null, 7)}"));
        Assert.Equal(HttpStatusCode.Created, status);
    }

    [Fact]
    public async Task OrdersOfOtherPaymentMethodsAndUnknownReferencesAreRefused()
    {
        _orders.Add(OrderRulesTests.NewOrder(id: 8).WithMethod("Payments.CheckMoneyOrder"));
        foreach (var reference in new[] { "8", "9", "07", "x" })
        {
            var (status, _) = await PostAsync("/checkouts", new JsonObject { ["reference"] = reference });
            Assert.Equal(HttpStatusCode.Forbidden, status);
        }
        Assert.Equal(0, _wallet.MintCount);
    }

    [Fact]
    public async Task ACancelledOrderGetsNoInvoice()
    {
        _orders.Orders[7].OrderStatus = OrderStatus.Cancelled;
        var (status, body) = await PostAsync("/checkouts", new JsonObject { ["reference"] = "7" });
        Assert.Equal(HttpStatusCode.NotFound, status);
        Assert.Equal("Unknown reference.", body["message"]!.GetValue<string>());
        Assert.Equal(0, _wallet.MintCount);
    }

    [Fact]
    public async Task ASettlementReplayMarksTheOrderPaidOnce()
    {
        var hash = await CreateAsync();
        Assert.True(await SettleAsync(hash));
        Assert.False(await SettleAsync(hash));
        Assert.Equal(1, _orders.MarkPaidCalls);
        Assert.Single(_orders.Notes[7], Completion.PaidNote(hash));
        // A second completion for the same payment finds the order paid and does nothing.
        Assert.False(await Completion.CompleteAsync(_orders, _database, 7, hash));
        Assert.Equal(0, await Completion.RepairAsync(_orders, _database, DateTimeOffset.UtcNow.ToUnixTimeSeconds()));
        Assert.Equal(1, _orders.MarkPaidCalls);
    }

    [Fact]
    public async Task AnOrderLeftUnpaidByAFailedCompletionIsRepaired()
    {
        var hash = await CreateAsync();
        _orders.FailNextMarkPaid = 1;
        // The engine's row commits; the failure after it is logged, never rolled back.
        Assert.True(await SettleAsync(hash));
        Assert.Equal(PaymentStatus.Pending, _orders.Orders[7].PaymentStatus);
        var row = await new SqlPaymentRepository(_database).FindByPaymentHashAsync(hash);
        Assert.Equal("settled", row!.Status);

        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        Assert.Equal(new[] { (7, hash) }, await Completion.SettledPaymentsAsync(_database, now));
        Assert.Equal(1, await Completion.RepairAsync(_orders, _database, now));
        Assert.Equal(PaymentStatus.Paid, _orders.Orders[7].PaymentStatus);
        // The note is written once even though the first completion got as far as writing it.
        Assert.Single(_orders.Notes[7], Completion.PaidNote(hash));
        Assert.Equal(0, await Completion.RepairAsync(_orders, _database, now));
        // Past the lookback window the repair no longer looks.
        Assert.Empty(await Completion.SettledPaymentsAsync(_database, now + (OpenReceiveDefaults.RepairLookbackDays + 1) * 86_400L));
    }

    [Fact]
    public async Task TheRepairForOneOrderLeavesTheOthers()
    {
        _orders.Add(OrderRulesTests.NewOrder(id: 8, total: 3m));
        var first = await CreateAsync("7");
        var second = await CreateAsync("8");
        _orders.FailNextMarkPaid = 2;
        await SettleAsync(first);
        await SettleAsync(second);
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        Assert.Equal(1, await Completion.RepairAsync(_orders, _database, now, orderId: 8));
        Assert.Equal(PaymentStatus.Pending, _orders.Orders[7].PaymentStatus);
        Assert.Equal(PaymentStatus.Paid, _orders.Orders[8].PaymentStatus);
        Assert.Equal(1, await Completion.RepairAsync(_orders, _database, now));
        Assert.Equal(PaymentStatus.Paid, _orders.Orders[7].PaymentStatus);
    }

    [Fact]
    public async Task AnOrderCancelledBeforeItsPaymentSettledIsLeftAsItIs()
    {
        var hash = await CreateAsync();
        _orders.Orders[7].OrderStatus = OrderStatus.Cancelled;
        Assert.True(await SettleAsync(hash));
        Assert.Equal(PaymentStatus.Pending, _orders.Orders[7].PaymentStatus);
        Assert.Equal(new[] { Completion.LeftAloneNote(hash) }, _orders.Notes[7]);
        Assert.Single(_orders.Warnings);
        // The repair pass sees the same order and adds nothing.
        Assert.Equal(0, await Completion.RepairAsync(_orders, _database, DateTimeOffset.UtcNow.ToUnixTimeSeconds()));
        Assert.Single(_orders.Notes[7]);
        Assert.Equal(0, _orders.MarkPaidCalls);
    }

    // ---- a payment marks the order paid only when its invoice was made for what the order costs now ----

    [Fact]
    public async Task AnInvoiceMadeBeforeTheTotalChangedDoesNotMarkTheOrderPaid()
    {
        // The invoice is made for $10.00; the store then changes the pending order to $16.00
        // (an admin edit, a fee a plugin adds). The earlier invoice stays payable in the wallet.
        var hash = await CreateAsync();
        _orders.Orders[7].OrderTotal = 16m;
        // The engine's row settles: the money did arrive.
        Assert.True(await SettleAsync(hash));
        Assert.Equal("settled", (await new SqlPaymentRepository(_database).FindByPaymentHashAsync(hash))!.Status);
        // The order does not show paid; the owner is told once, with both prices and the payment.
        Assert.Equal(PaymentStatus.Pending, _orders.Orders[7].PaymentStatus);
        Assert.Equal(OrderStatus.Pending, _orders.Orders[7].OrderStatus);
        Assert.Equal(0, _orders.MarkPaidCalls);
        var note = Assert.Single(_orders.Notes[7]);
        Assert.Equal(Completion.OtherTotalNote(hash, "10.00 USD", "16.00 USD"), note);
        Assert.Contains("left awaiting payment", note);
        Assert.Contains(hash, Assert.Single(_orders.Warnings));

        // Every later pass (a replayed settlement, the scheduled repair, the pay page) adds nothing.
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        Assert.False(await SettleAsync(hash));
        Assert.False(await Completion.CompleteAsync(_orders, _database, 7, hash));
        Assert.Equal(0, await Completion.RepairAsync(_orders, _database, now));
        Assert.Equal(0, await Completion.RepairAsync(_orders, _database, now, orderId: 7));
        Assert.Single(_orders.Notes[7]);
        Assert.Single(_orders.Warnings);

        // Once told, it is the owner's to settle: a total put back later is not marked paid behind them.
        _orders.Orders[7].OrderTotal = 10m;
        Assert.Equal(0, await Completion.RepairAsync(_orders, _database, now));
        Assert.Equal(PaymentStatus.Pending, _orders.Orders[7].PaymentStatus);
        Assert.Equal(0, _orders.MarkPaidCalls);
    }

    [Fact]
    public async Task AnInvoiceForMoreThanTheOrderNowCostsDoesNotMarkItPaidEither()
    {
        var hash = await CreateAsync();
        _orders.Orders[7].OrderTotal = 9.99m;
        Assert.True(await SettleAsync(hash));
        Assert.Equal(PaymentStatus.Pending, _orders.Orders[7].PaymentStatus);
        Assert.Equal(Completion.OtherTotalNote(hash, "10.00 USD", "9.99 USD"), Assert.Single(_orders.Notes[7]));
        Assert.Equal(0, _orders.MarkPaidCalls);
    }

    [Fact]
    public async Task AnInvoiceMadeInAnotherCurrencyThanTheOrderNowHasDoesNotMarkItPaid()
    {
        // A$20.00 when the invoice is made (US$12.50 at 1.6); the order is then moved to euros
        // at a rate that makes the number the same: EUR 20.00 is not A$20.00.
        _orders.Add(OrderRulesTests.NewOrder(id: 8, total: 12.50m, currency: "AUD", rate: 1.6m));
        var hash = await CreateAsync("8");
        _orders.Orders[8].CustomerCurrencyCode = "EUR";
        Assert.True(await SettleAsync(hash));
        Assert.Equal(PaymentStatus.Pending, _orders.Orders[8].PaymentStatus);
        Assert.Equal(0, _orders.MarkPaidCalls);
        Assert.Equal(Completion.OtherTotalNote(hash, "20.00 AUD", "20.00 EUR"), Assert.Single(_orders.Notes[8]));
        Assert.Equal(0, await Completion.RepairAsync(_orders, _database, DateTimeOffset.UtcNow.ToUnixTimeSeconds()));
        Assert.Single(_orders.Notes[8]);
    }

    [Fact]
    public async Task AnInvoiceInTheCustomersCurrencyDoesNotMarkTheOrderPaidAfterItsRateChanged()
    {
        _orders.Add(OrderRulesTests.NewOrder(id: 8, total: 12.50m, currency: "AUD", rate: 1.6m));
        var hash = await CreateAsync("8");
        _orders.Orders[8].CurrencyRate = 1.5m;
        Assert.True(await SettleAsync(hash));
        Assert.Equal(PaymentStatus.Pending, _orders.Orders[8].PaymentStatus);
        Assert.Equal(Completion.OtherTotalNote(hash, "20.00 AUD", "18.75 AUD"), Assert.Single(_orders.Notes[8]));
    }

    [Fact]
    public async Task AnUnchangedOrderIsMarkedPaidInEitherCurrency()
    {
        _orders.Add(OrderRulesTests.NewOrder(id: 8, total: 12.50m, currency: "AUD", rate: 1.6m));
        var usd = await CreateAsync("7");
        var aud = await CreateAsync("8");
        Assert.True(await SettleAsync(usd));
        Assert.True(await SettleAsync(aud));
        Assert.Equal(PaymentStatus.Paid, _orders.Orders[7].PaymentStatus);
        Assert.Equal(PaymentStatus.Paid, _orders.Orders[8].PaymentStatus);
        Assert.Equal(new[] { Completion.PaidNote(usd) }, _orders.Notes[7]);
        Assert.Equal(new[] { Completion.PaidNote(aud) }, _orders.Notes[8]);
        Assert.Empty(_orders.Warnings);
        // A second pass does nothing more.
        Assert.False(await SettleAsync(usd));
        Assert.Equal(0, await Completion.RepairAsync(_orders, _database, DateTimeOffset.UtcNow.ToUnixTimeSeconds()));
        Assert.Equal(2, _orders.MarkPaidCalls);
        Assert.Single(_orders.Notes[7]);
    }

    [Fact]
    public async Task AChangeThatLeavesThePriceTheSameStillMarksTheOrderPaid()
    {
        // The order moved on (a status the store sets by itself) and its total was rewritten
        // with more decimals than a price has: still $10.00.
        var hash = await CreateAsync();
        _orders.Orders[7].OrderStatus = OrderStatus.Processing;
        _orders.Orders[7].OrderTotal = 10.004m;
        Assert.True(await SettleAsync(hash));
        Assert.Equal(PaymentStatus.Paid, _orders.Orders[7].PaymentStatus);
        Assert.Equal(new[] { Completion.PaidNote(hash) }, _orders.Notes[7]);
    }

    [Fact]
    public async Task OnPaidWritesNothingInsideTheSettlementTransaction()
    {
        var host = new StoreHost(_services, _accessor, () => new[] { "USD" }, () => _database);
        await host.OnPaidAsync(new global::OpenReceive.PaymentSettlement("7", new string('a', 64), 1, null), CancellationToken.None);
        Assert.Equal(0, _orders.MarkPaidCalls);
        Assert.Empty(_orders.Notes);
    }
}
