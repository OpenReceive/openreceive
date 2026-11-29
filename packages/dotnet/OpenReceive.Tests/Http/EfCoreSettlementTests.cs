using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Storage;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using OpenReceive.AspNetCore;
using OpenReceive.Rates;
using OpenReceive.Support;
using OpenReceive.Testing;

namespace OpenReceive.Tests.Http;

public sealed class EfOrder
{
    public string Id { get; set; } = "";
    public string State { get; set; } = "awaiting_payment";
    public long? PaidAt { get; set; }
    public string Total { get; set; } = "10.00";
}

public sealed class EfFulfillment
{
    public long Id { get; set; }
    public string OrderId { get; set; } = "";
}

/// <summary>The app's own DbContext, registered with AddDbContext as any app does.</summary>
public sealed class EfShopContext(DbContextOptions<EfShopContext> options) : DbContext(options)
{
    public DbSet<EfOrder> Orders => Set<EfOrder>();
    public DbSet<EfFulfillment> Fulfillments => Set<EfFulfillment>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<EfOrder>(order =>
        {
            order.ToTable("ef_orders");
            order.HasKey(o => o.Id);
            order.Property(o => o.Id).HasMaxLength(64);
            order.Property(o => o.State).HasMaxLength(32);
            order.Property(o => o.Total).HasMaxLength(32);
        });
        modelBuilder.Entity<EfFulfillment>(fulfillment =>
        {
            fulfillment.ToTable("ef_fulfillments");
            fulfillment.HasKey(f => f.Id);
            fulfillment.Property(f => f.OrderId).HasMaxLength(64);
        });
    }
}

/// <summary>
/// The quickstart host over EF Core: the injected DbContext joins the settlement's connection
/// and transaction, so its ExecuteUpdate and SaveChanges commit (or roll back) with the
/// payment record.
/// </summary>
public sealed class EfShopHost(EfShopContext db, EfCoreSettlementTests.HostSwitch hostSwitch) : IOpenReceiveHost
{
    public Task<bool> AuthorizeAsync(AuthorizeContext context, CancellationToken cancellationToken) =>
        Task.FromResult(context.Request is Microsoft.AspNetCore.Http.HttpContext);

    public async Task<OpenReceivePrice?> AmountForAsync(string reference, CancellationToken cancellationToken) =>
        await db.Orders.AsNoTracking().FirstOrDefaultAsync(o => o.Id == reference && o.State == "awaiting_payment", cancellationToken) is { } order
            ? OpenReceivePrice.Of("USD", order.Total, "Mangoes")
            : null;

    public async Task OnPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken)
    {
        db.Database.SetDbConnection(settlement.Session!.Connection);
        await db.Database.UseTransactionAsync(settlement.Session.Transaction, cancellationToken);
        var claimed = await db.Orders
            .Where(o => o.Id == settlement.Reference && o.State == "awaiting_payment")
            .ExecuteUpdateAsync(o => o.SetProperty(x => x.State, "paid").SetProperty(x => x.PaidAt, (long?)settlement.PaidAt), cancellationToken);
        if (claimed == 0) return;
        db.Fulfillments.Add(new EfFulfillment { OrderId = settlement.Reference });
        await db.SaveChangesAsync(cancellationToken);
        Interlocked.Increment(ref hostSwitch.Calls);
        if (hostSwitch.FailAfterWrites) throw new InvalidOperationException("the host failed after its writes");
    }
}

public sealed class EfCoreSettlementTests
{
    public sealed class HostSwitch
    {
        public volatile bool FailAfterWrites;
        public int Calls;
    }

    [Theory]
    [MemberData(nameof(EfTestDatabase.Dialects), MemberType = typeof(EfTestDatabase))]
    public async Task ADbContextWriteInOnPaidCommitsAndRollsBackWithTheSettlement(string dialect)
    {
        await using var database = await EfTestDatabase.CreateAsync(dialect);
        var now = 1_800_000_000L;
        long Clock() => Interlocked.Read(ref now);
        var wallet = new FakeWallet(Clock);
        var hostSwitch = new HostSwitch();
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddSingleton(hostSwitch);
        builder.Services.AddDbContext<EfShopContext>(options => database.Configure(options));
        builder.Services.AddOpenReceive<EfShopHost>(options =>
        {
            options.UseConnection(_ => database.Connect());
            options.WalletClient = _ => wallet;
            options.SwapProviders = Array.Empty<ISwapProvider>();
            options.PriceProvider = new StaticPriceProvider();
            options.Clock = Clock;
        });
        await using var app = builder.Build();
        app.MapOpenReceive();
        await using (var scope = app.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<EfShopContext>();
            await db.GetService<IRelationalDatabaseCreator>().CreateTablesAsync();
            await Storage.PaymentsSchema.MigrateAsync(new Storage.OpenReceiveDatabase(database.Connect));
            db.Orders.Add(new EfOrder { Id = "order-ef" });
            await db.SaveChangesAsync();
        }
        await app.StartAsync();
        var runtime = app.Services.GetRequiredService<OpenReceiveRuntime>();

        using var client = app.GetTestServer().CreateClient();
        using var response = await client.PostAsync("/openreceive/checkouts", new StringContent(new JsonObject { ["reference"] = "order-ef" }.ToJsonString(), Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var hash = Json.String(JsonNode.Parse(await response.Content.ReadAsStringAsync())!["checkout"]!["payment_hash"])!;
        wallet.SettleInvoice(hash);

        async Task<(string Status, EfOrder Order, int Fulfillments)> ReadAsync()
        {
            await using var scope = app.Services.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<EfShopContext>();
            var row = await (await runtime.GetEngineAsync()).Repository.FindByPaymentHashAsync(hash);
            return (row!.Status, await db.Orders.AsNoTracking().SingleAsync(o => o.Id == "order-ef"), await db.Fulfillments.CountAsync());
        }

        // The host throws after its EF Core writes: they roll back with the settlement.
        hostSwitch.FailAfterWrites = true;
        Interlocked.Add(ref now, 10);
        await runtime.ReconcileAsync();
        Assert.Equal(1, hostSwitch.Calls);
        var (status, order, fulfillments) = await ReadAsync();
        Assert.Equal("pending", status);
        Assert.Equal("awaiting_payment", order.State);
        Assert.Null(order.PaidAt);
        Assert.Equal(0, fulfillments);

        // The next pass settles, and the same writes commit with the payment record.
        hostSwitch.FailAfterWrites = false;
        Interlocked.Add(ref now, 10);
        await runtime.ReconcileAsync();
        (status, order, fulfillments) = await ReadAsync();
        Assert.Equal("settled", status);
        Assert.Equal("paid", order.State);
        Assert.NotNull(order.PaidAt);
        Assert.Equal(1, fulfillments);
        Assert.Equal(2, hostSwitch.Calls);

        // Settlement is write-once: a later pass fulfills nothing again.
        Interlocked.Add(ref now, 10);
        await runtime.ReconcileAsync();
        (_, _, fulfillments) = await ReadAsync();
        Assert.Equal(1, fulfillments);
        Assert.Equal(2, hostSwitch.Calls);
        await app.StopAsync();
    }

    [Fact]
    public void EveryEfCoreProviderNamesItsDialect()
    {
        Assert.Equal(Storage.SqlDialect.Postgres, Storage.SqlDialects.FromEfCoreProvider("Npgsql.EntityFrameworkCore.PostgreSQL"));
        Assert.Equal(Storage.SqlDialect.MySql, Storage.SqlDialects.FromEfCoreProvider("Pomelo.EntityFrameworkCore.MySql"));
        Assert.Equal(Storage.SqlDialect.MySql, Storage.SqlDialects.FromEfCoreProvider("MySql.EntityFrameworkCore"));
        Assert.Equal(Storage.SqlDialect.Sqlite, Storage.SqlDialects.FromEfCoreProvider("Microsoft.EntityFrameworkCore.Sqlite"));
        Assert.Equal(Storage.SqlDialect.SqlServer, Storage.SqlDialects.FromEfCoreProvider("Microsoft.EntityFrameworkCore.SqlServer"));
        Assert.Throws<ArgumentException>(() => Storage.SqlDialects.FromEfCoreProvider("Microsoft.EntityFrameworkCore.InMemory"));
        Assert.Throws<ArgumentException>(() => Storage.SqlDialects.FromEfCoreProvider(null));
    }
}
