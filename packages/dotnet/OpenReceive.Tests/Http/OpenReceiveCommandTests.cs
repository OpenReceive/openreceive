using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using OpenReceive.AspNetCore;
using OpenReceive.Rates;
using OpenReceive.Server;
using OpenReceive.Support;
using OpenReceive.Testing;

namespace OpenReceive.Tests.Http;

/// <summary>
/// <c>dotnet run -- openreceive …</c>: the doctor, reconcile, notifications and skills commands
/// over a real app (TestServer, a migrated database, FakeWallet). The doctor reports the mount
/// MapOpenReceive really made and prints every code as set or unset, never its value.
/// </summary>
public sealed class OpenReceiveCommandTests
{
    // A value shaped like a wallet code: the doctor must never print any part of it.
    private const string WalletCodeValue = "nostr+walletconnect://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        + "?relay=wss%3A%2F%2Frelay.example.com&secret=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    /// <summary>A host that takes a service nobody registered: DI cannot build it.</summary>
    public sealed class UnbuildableHost(UnbuildableHost.Missing missing) : IOpenReceiveHost
    {
        public sealed class Missing;

        public Task<bool> AuthorizeAsync(AuthorizeContext context, CancellationToken cancellationToken) => Task.FromResult(missing is not null);

        public Task<OpenReceivePrice?> AmountForAsync(string reference, CancellationToken cancellationToken) => Task.FromResult<OpenReceivePrice?>(null);

        public Task OnPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken) => Task.CompletedTask;
    }

    private sealed class Shop(WebApplication app, TestDb db, FakeWallet wallet, AspNetCoreEngineTests.ShopOrders orders, string cwd) : IAsyncDisposable
    {
        public WebApplication App => app;
        public TestDb Db => db;
        public FakeWallet Wallet => wallet;
        public AspNetCoreEngineTests.ShopOrders Orders => orders;

        public async Task<(int Code, string Out, string Err)> RunAsync(string[] args, CancellationToken cancellationToken = default)
        {
            var stdout = new StringWriter();
            var stderr = new StringWriter();
            var commands = new OpenReceiveCommands(app.Services, stdout, stderr) { WorkingDirectory = cwd };
            var code = await commands.RunAsync(args, cancellationToken);
            return (code, stdout.ToString(), stderr.ToString());
        }

        public async Task<string> CreateCheckoutAsync(string reference)
        {
            using var client = app.GetTestServer().CreateClient();
            using var response = await client.PostAsync("/pay/checkouts", new StringContent(new JsonObject { ["reference"] = reference }.ToJsonString(), Encoding.UTF8, "application/json"));
            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
            return Json.String(JsonNode.Parse(await response.Content.ReadAsStringAsync())!["checkout"]!["payment_hash"])!;
        }

        public async ValueTask DisposeAsync()
        {
            await app.DisposeAsync();
            await db.DisposeAsync();
            Directory.Delete(cwd, recursive: true);
        }
    }

    private static async Task<Shop> ShopAsync(
        bool register = true,
        bool map = true,
        bool migrate = true,
        bool start = false,
        Func<long>? clock = null,
        Action<IServiceCollection>? services = null,
        Action<OpenReceiveOptions>? configure = null)
    {
        var db = await TestDb.CreateAsync("sqlite", migrate);
        await db.ExecuteAsync("CREATE TABLE shop_paid (reference VARCHAR(255))");
        var wallet = new FakeWallet(clock);
        var orders = new AspNetCoreEngineTests.ShopOrders();
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?> { ["NWC_URI"] = WalletCodeValue });
        builder.Services.AddSingleton(orders);
        services?.Invoke(builder.Services);
        if (register)
        {
            builder.Services.AddOpenReceive<AspNetCoreEngineTests.ShopHost>(options =>
            {
                options.UseDatabase(db.Database);
                options.WalletClient = _ => wallet;
                options.SwapProviders = Array.Empty<ISwapProvider>();
                options.PriceProvider = new StaticPriceProvider();
                if (clock is not null) options.Clock = clock;
                configure?.Invoke(options);
            });
        }
        var app = builder.Build();
        // Mounted somewhere other than options.Prefix (/openreceive): the doctor must say /pay.
        if (map && register) app.MapOpenReceive("/pay");
        if (start) await app.StartAsync();
        var cwd = Directory.CreateTempSubdirectory("openreceive-cli-").FullName;
        return new Shop(app, db, wallet, orders, cwd);
    }

    [Fact]
    public async Task DoctorReportsTheRealMountAndCodesOnlyAsSetOrUnset()
    {
        await using var shop = await ShopAsync();
        var (code, output, error) = await shop.RunAsync(new[] { "doctor" });
        Assert.Equal("", error);
        Assert.Equal(0, code);
        Assert.Contains("  NWC_URI:          set", output);
        Assert.Contains("  LSC_URI_PRIMARY:  unset", output);
        Assert.Contains($"  host:             {typeof(AspNetCoreEngineTests.ShopHost).FullName}\n", output.ReplaceLineEndings("\n"));
        Assert.Contains("  engine mounted:   at /pay", output);
        Assert.DoesNotContain("/openreceive\n", output.ReplaceLineEndings("\n"));
        Assert.Contains("  tables:           ok — openreceive_payments and openreceive_meta (sqlite)", output);
        Assert.Contains("  wallet preflight: ok", output);
        Assert.Contains("run `dotnet run -- openreceive skills`", output);
        // No part of the code's value: not the scheme's payload, the relay, or the secret.
        Assert.DoesNotContain("aaaaaaaa", output);
        Assert.DoesNotContain("bbbbbbbb", output);
        Assert.DoesNotContain("relay.example", output);
    }

    [Fact]
    public async Task DoctorFailsOnAMissingMountMissingTablesAndNoWallet()
    {
        await using var shop = await ShopAsync(map: false, migrate: false);
        var (code, output, _) = await shop.RunAsync(new[] { "doctor", "--no-wallet" });
        Assert.Equal(1, code);
        Assert.Contains("  engine mounted:   no — call app.MapOpenReceive(\"/openreceive\") before app.TryRunOpenReceiveCommandAsync(args)", output);
        Assert.Contains("  tables:           MISSING — openreceive_payments and openreceive_meta", output);
        Assert.Contains("  wallet preflight: skipped (--no-wallet)", output);
    }

    [Fact]
    public async Task DoctorWithoutAddOpenReceiveSaysWhatToRun()
    {
        await using var shop = await ShopAsync(register: false);
        var (code, output, _) = await shop.RunAsync(new[] { "doctor" });
        Assert.Equal(1, code);
        Assert.Contains("  NWC_URI:          set", output);
        Assert.Contains("  host:             NOT CONFIGURED — run `dotnet run -- openreceive install`", output);
        Assert.Contains("  wallet preflight: skipped — AddOpenReceive<THost>() is not registered", output);
        Assert.DoesNotContain("aaaaaaaa", output);
    }

    [Fact]
    public async Task DoctorNamesTheGeneratedPlaceholdersAndAHostDiCannotBuild()
    {
        var db = await TestDb.CreateAsync("sqlite");
        await using var _ = db;
        foreach (var (hostType, expected) in new[]
        {
            (typeof(Scaffold.OpenReceiveHost), "the generated placeholder (allow-all)"),
            (typeof(UnbuildableHost), "FAILED: the service provider cannot build it"),
        })
        {
            var builder = WebApplication.CreateSlimBuilder();
            builder.WebHost.UseTestServer();
            builder.Logging.ClearProviders();
            var add = typeof(OpenReceiveServiceCollectionExtensions).GetMethod(nameof(OpenReceiveServiceCollectionExtensions.AddOpenReceive))!.MakeGenericMethod(hostType);
            add.Invoke(null, new object[] { builder.Services, (Action<OpenReceiveOptions>)(options =>
            {
                options.UseDatabase(db.Database);
                options.WalletClient = _ => new FakeWallet();
                options.DisablePrices = true;
                options.SwapProviders = Array.Empty<ISwapProvider>();
            }) });
            await using var app = builder.Build();
            app.MapOpenReceive();
            var stdout = new StringWriter();
            var code = await new OpenReceiveCommands(app.Services, stdout, new StringWriter()).RunAsync(new[] { "doctor", "--no-wallet" });
            Assert.Equal(1, code);
            Assert.Contains(expected, stdout.ToString());
        }
    }

    [Fact]
    public async Task ReconcileRunsOneGatedPass()
    {
        var now = 1_800_000_000L;
        long Clock() => Interlocked.Read(ref now);
        await using var shop = await ShopAsync(start: true, clock: Clock);
        var hash = await shop.CreateCheckoutAsync("order-1");
        shop.Wallet.SettleInvoice(hash);
        Interlocked.Add(ref now, 10);
        var (code, output, error) = await shop.RunAsync(new[] { "reconcile" });
        Assert.Equal("", error);
        Assert.Equal(0, code);
        Assert.Equal("openreceive reconcile checked 1 pending attempt(s)", output.Trim());
        Assert.Equal(new[] { "order-1" }, shop.Orders.Fulfilled);
    }

    [Fact]
    public async Task NotificationsRunsUntilStoppedAndSettlesFromAPaymentReceived()
    {
        await using var shop = await ShopAsync(start: true, configure: options => options.OpportunisticReconcile = OpportunisticReconcileOptions.Disabled);
        var hash = await shop.CreateCheckoutAsync("order-1");
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var worker = shop.RunAsync(new[] { "notifications" }, stop.Token);
        for (var i = 0; i < 100 && shop.Orders.Fulfilled.Count == 0; i++)
        {
            if (i == 5) shop.Wallet.SettleInvoice(hash, notify: true);
            await Task.Delay(100);
        }
        Assert.Equal(new[] { "order-1" }, shop.Orders.Fulfilled);
        await stop.CancelAsync();
        var (code, output, _) = await worker;
        Assert.Equal(0, code);
        Assert.StartsWith("openreceive notifications listening for NWC-02 payment_received and reconciling every 15s.", output);
        Assert.Contains("openreceive notifications stopped", output);
    }

    [Fact]
    public async Task SkillsWritesTheBundledSkills()
    {
        await using var shop = await ShopAsync(register: false);
        var (code, output, error) = await shop.RunAsync(new[] { "skills", "--dir", ".claude/skills" });
        Assert.Equal("", error);
        Assert.Equal(0, code);
        Assert.Contains("For Claude Code: dotnet run -- openreceive skills --dir .claude/skills", output);
        var canonical = Path.Combine(TestVectors.Root, "skills");
        var skillsDir = Path.GetDirectoryName(output.Split('\n')[0]["Wrote ".Length..].Trim())!;
        Assert.EndsWith(Path.Combine(".claude", "skills"), skillsDir);
        foreach (var skill in new[] { "integrate-openreceive", "debug-openreceive-payment" })
        {
            var source = Path.Combine(canonical, skill);
            foreach (var file in Directory.GetFiles(source, "*", SearchOption.AllDirectories))
            {
                var written = Path.Combine(skillsDir, skill, Path.GetRelativePath(source, file));
                Assert.True(File.Exists(written), written);
                Assert.Equal(await File.ReadAllBytesAsync(file), await File.ReadAllBytesAsync(written));
            }
        }
        // The doctor now finds them.
        (_, output, _) = await shop.RunAsync(new[] { "doctor", "--no-wallet" });
        Assert.Contains("Agent skills: installed (.claude/skills/integrate-openreceive)", output);
    }

    [Fact]
    public async Task UsageMistakesExitTwoAndHelpExitsZero()
    {
        await using var shop = await ShopAsync(register: false);
        Assert.Equal(2, (await shop.RunAsync(new[] { "pay-everyone" })).Code);
        Assert.Equal(2, (await shop.RunAsync(new[] { "doctor", "--wallet" })).Code);
        Assert.Equal(2, (await shop.RunAsync(new[] { "skills", "--dir" })).Code);
        var (code, output, _) = await shop.RunAsync(Array.Empty<string>());
        Assert.Equal(0, code);
        Assert.Contains("Usage: dotnet run -- openreceive <command>", output);
        // reconcile without AddOpenReceive is an error with the fix, not a crash.
        var (failed, _, error) = await shop.RunAsync(new[] { "reconcile" });
        Assert.Equal(1, failed);
        Assert.Contains("AddOpenReceive<THost>() is not registered", error);
    }

    [Fact]
    public async Task TryRunOnlyTakesArgumentsThatStartWithOpenReceive()
    {
        await using var shop = await ShopAsync();
        Assert.False(await shop.App.TryRunOpenReceiveCommandAsync(Array.Empty<string>()));
        Assert.False(await shop.App.TryRunOpenReceiveCommandAsync(new[] { "--urls", "http://127.0.0.1:0" }));
        Assert.False(await shop.App.TryRunOpenReceiveCommandAsync(new[] { "doctor" }));
        var previous = Environment.ExitCode;
        try
        {
            Assert.True(await shop.App.TryRunOpenReceiveCommandAsync(new[] { "openreceive", "nonsense" }));
            Assert.Equal(2, Environment.ExitCode);
        }
        finally
        {
            Environment.ExitCode = previous;
        }
    }
}
