using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using OpenReceive.AspNetCore;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Testing;
using OpenReceive.Wallet;

namespace OpenReceive.Tests.Http;

/// <summary>
/// Every spec/test-vectors/http-golden/*.json file against the ASP.NET Core mount on a
/// TestServer: full-body comparison (schema_version 2), key set AND values, with the shared
/// placeholder rules from http-golden/PLACEHOLDERS.json. The <c>repository_*</c> handlers run
/// the real engine through AddOpenReceive&lt;THost&gt;() over SQLite; the others mount a
/// RequestHandler with the vector's hooks.
/// </summary>
public sealed class HttpGoldenVectors
{
    private const long Clock = 1000;
    private static readonly string SettledHash = string.Concat(Enumerable.Repeat("7f", 32));

    public static TheoryData<string> Files()
    {
        var data = new TheoryData<string>();
        foreach (var path in Directory.GetFiles(Path.Combine(TestVectors.Root, "spec", "test-vectors", "http-golden"), "*.json").OrderBy(p => p, StringComparer.Ordinal))
        {
            if (Path.GetFileName(path) != "PLACEHOLDERS.json") data.Add(Path.GetFileName(path));
        }
        return data;
    }

    [Fact]
    public void EveryGoldenFileIsConsumed() => Assert.True(Files().Count >= 31);

    [Theory]
    [MemberData(nameof(Files))]
    public async Task TheAspNetCoreMountSatisfiesTheVector(string file)
    {
        var vector = TestVectors.Load(Path.Combine("http-golden", file)).AsObject();
        Assert.Equal(2, vector["schema_version"]!.GetValue<int>());
        var handler = vector["handler"]?.GetValue<string>() ?? "default";
        await using var fixture = handler.StartsWith("repository_", StringComparison.Ordinal)
            ? await RepositoryFixture.StartAsync(handler, vector)
            : await HookFixture.StartAsync(handler);
        using var client = fixture.Server.CreateClient();
        var request = vector["request"]!.AsObject();
        using var message = new HttpRequestMessage(new HttpMethod(request["method"]!.GetValue<string>()), request["path"]!.GetValue<string>());
        var contentType = request["content_type"]?.GetValue<string>() ?? "application/json";
        HttpContent? content = null;
        if (request["body_bytes"] is { } bytes) content = new ByteArrayContent(Encoding.ASCII.GetBytes(new string('x', bytes.GetValue<int>())));
        else if (request["body"] is { } body) content = new ByteArrayContent(Encoding.UTF8.GetBytes(body.ToJsonString()));
        if (content is not null)
        {
            content.Headers.TryAddWithoutValidation("Content-Type", contentType);
            message.Content = content;
        }
        else
        {
            message.Headers.TryAddWithoutValidation("Content-Type", contentType);
        }
        if (request["headers"] is JsonObject extra)
        {
            foreach (var (headerName, value) in extra) message.Headers.TryAddWithoutValidation(headerName, value!.GetValue<string>());
        }
        using var response = await client.SendAsync(message);
        var expected = vector["expected"]!.AsObject();
        var name = vector["name"]!.GetValue<string>();
        Assert.True(expected["status"]!.GetValue<int>() == (int)response.StatusCode, $"{name}: status {(int)response.StatusCode}, body {await response.Content.ReadAsStringAsync()}");
        if (expected["headers"] is JsonObject headers)
        {
            foreach (var (header, value) in headers)
            {
                var actual = HeaderValue(response, header);
                Assert.True(actual is not null, $"{name}: header {header} missing");
                AssertGolden(JsonValue.Create(actual), value, $"{name}: header {header}");
            }
        }
        var text = await response.Content.ReadAsStringAsync();
        AssertGolden(JsonNode.Parse(text), expected["body"], $"{name}: body {text}");
        await fixture.AfterAsync(handler);
    }

    private static string? HeaderValue(HttpResponseMessage response, string name)
    {
        if (response.Headers.TryGetValues(name, out var values)) return string.Join(", ", values);
        if (response.Content.Headers.TryGetValues(name, out var contentValues)) return string.Join(", ", contentValues);
        return null;
    }

    private static readonly Lazy<JsonObject> Placeholders = new(() => TestVectors.Load(Path.Combine("http-golden", "PLACEHOLDERS.json")).AsObject());

    private static bool MatchesPlaceholder(JsonNode? value, JsonObject rule)
    {
        if (rule["type"]!.GetValue<string>() == "integer")
        {
            return value is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<long>(out var n) && n >= rule["minimum"]!.GetValue<long>();
        }
        if (value is not JsonValue s || s.GetValueKind() != JsonValueKind.String) return false;
        var text = s.GetValue<string>();
        return rule["prefix"] is { } prefix
            ? text.StartsWith(prefix.GetValue<string>(), StringComparison.Ordinal)
            : Regex.IsMatch(text, "^(?:" + rule["pattern"]!.GetValue<string>() + ")$");
    }

    private static void AssertGolden(JsonNode? actual, JsonNode? expected, string context)
    {
        if (expected is JsonValue ev && ev.GetValueKind() == JsonValueKind.String && Placeholders.Value[ev.GetValue<string>()] is JsonObject rule)
        {
            Assert.True(MatchesPlaceholder(actual, rule), $"{context}: {actual?.ToJsonString()} does not satisfy {ev.GetValue<string>()}");
            return;
        }
        switch (expected)
        {
            case JsonArray ea:
                Assert.True(actual is JsonArray, $"{context}: expected an array");
                var aa = (JsonArray)actual!;
                Assert.True(ea.Count == aa.Count, $"{context}: array length {aa.Count}, expected {ea.Count}");
                for (var i = 0; i < ea.Count; i++) AssertGolden(aa[i], ea[i], $"{context}[{i}]");
                return;
            case JsonObject eo:
                Assert.True(actual is JsonObject, $"{context}: expected an object");
                var ao = (JsonObject)actual!;
                Assert.True(eo.Select(p => p.Key).OrderBy(k => k, StringComparer.Ordinal).SequenceEqual(ao.Select(p => p.Key).OrderBy(k => k, StringComparer.Ordinal)),
                    $"{context}: key set [{string.Join(",", ao.Select(p => p.Key))}], expected [{string.Join(",", eo.Select(p => p.Key))}]");
                foreach (var (key, value) in eo) AssertGolden(ao[key], value, $"{context}.{key}");
                return;
            default:
                Assert.True(JsonNode.DeepEquals(actual, expected), $"{context}: value {actual?.ToJsonString() ?? "null"}, expected {expected?.ToJsonString() ?? "null"}");
                return;
        }
    }

    private interface IGoldenFixture : IAsyncDisposable
    {
        TestServer Server { get; }
        Task AfterAsync(string handler);
    }

    private static JsonObject SettledRow() => new()
    {
        ["type"] = "incoming",
        ["invoice"] = "lnbcgoldensettled",
        ["payment_hash"] = SettledHash,
        ["amount_msats"] = 1000,
        ["transaction_state"] = "settled",
        ["created_at"] = 900,
        ["expires_at"] = 1500,
        ["settled_at"] = 950,
        // Deliberately carried: the exact key-set assertion proves it never leaks into the payer body.
        ["preimage"] = new string('1', 64),
    };

    private static JsonObject SettledCheckout() => new()
    {
        ["reference"] = "order-golden-settled",
        ["payment_hash"] = SettledHash,
        ["bolt11"] = "lnbcgoldensettled",
        ["amount_msats"] = 1000,
        ["created_at"] = 900,
        ["expires_at"] = 1500,
        ["fiat_quote"] = null,
    };

    /// <summary>The settled-golden wallet: 7f..7f paid at 950 in its history, and any mint fails.</summary>
    private static ScriptedWallet SettledWallet() => new(_ => ScriptedWallet.Page(new[] { SettledRow() }));

    private static async Task<TestServer> StartServerAsync(Action<IServiceCollection> services, Action<WebApplication> map)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        services(builder.Services);
        var app = builder.Build();
        map(app);
        await app.StartAsync();
        return app.GetTestServer();
    }

    private sealed class HookFixture(TestServer server) : IGoldenFixture
    {
        public TestServer Server => server;

        public Task AfterAsync(string handler) => Task.CompletedTask;

        public async ValueTask DisposeAsync() => await Task.Run(server.Dispose);

        public static async Task<IGoldenFixture> StartAsync(string handler)
        {
            var priceOnly = (Func<ResolveCheckoutArgs, CancellationToken, Task<JsonObject>>)((_, _) => Task.FromResult(new JsonObject { ["amount"] = new JsonObject { ["sats"] = 1 } }));
            Func<CheckoutCreatedEvent, CancellationToken, Task> accept = (_, _) => Task.CompletedTask;
            Service service;
            var resolve = priceOnly;
            var created = accept;
            Func<AuthorizeContext, CancellationToken, Task<bool>>? rateLimit = null;
            switch (handler)
            {
                case "settled_check":
                    service = await Service.CreateAsync(SettledWallet(), Options());
                    resolve = (_, _) => Task.FromResult(new JsonObject
                    {
                        ["amount"] = new JsonObject { ["sats"] = 1 },
                        ["payment_hash"] = SettledHash,
                        ["checkout"] = SettledCheckout(),
                    });
                    break;
                case "swap_provider_refused":
                case "swap_weight_budget_exhausted":
                    var provider = new FailingSwapProvider(handler == "swap_provider_refused");
                    service = await Service.CreateAsync(new FakeWallet(() => Clock), Options(provider));
                    if (handler == "swap_weight_budget_exhausted")
                    {
                        // Four creates in this window: 200, the soft cap.
                        for (var i = 0; i < 4; i++) provider.Budget!.Reserve("create");
                    }
                    break;
                default:
                    service = await Service.CreateAsync(new FakeWallet(), new ServiceOptions { DisablePrices = true, SwapProviders = Array.Empty<ISwapProvider>() });
                    break;
            }
            switch (handler)
            {
                case "hook_refused":
                    created = (_, _) => throw new InvalidOperationException("synthetic hook refusal");
                    break;
                case "rate_limited":
                    rateLimit = (_, _) => Task.FromResult(false);
                    break;
                case "rate_limit_hook_message":
                    // A hook that refuses with its own message, as the rate-limiting guide shows.
                    rateLimit = (context, _) => context.Action != "checkout.create"
                        ? Task.FromResult(true)
                        : throw new RateLimitedException("You have several unpaid coin payments open. Pay one of them, or pay with Lightning.");
                    break;
                case "live_attempt_conflict":
                    // A repository refusing a second live attempt on the same rail: ONE agreed string across engines.
                    created = (_, _) => throw new ConflictException("An unpaid checkout for this payment method is already in progress for this reference.");
                    break;
                case "described":
                    resolve = (_, _) => Task.FromResult(new JsonObject { ["amount"] = new JsonObject { ["sats"] = 1 }, ["description"] = "2 kg Ataulfo mangoes" });
                    break;
            }
            var requestHandler = new RequestHandler(service, new RequestHandlerHooks
            {
                Authorize = (_, _) => Task.FromResult(true),
                ResolveCheckout = resolve,
                OnCheckoutCreated = created,
                OnPaid = (_, _) => Task.CompletedTask,
                RateLimit = rateLimit,
            });
            var router = new OpenReceiveRouter(requestHandler, "/openreceive");
            return new HookFixture(await StartServerAsync(_ => { }, app => app.MapOpenReceive(router)));
        }

        private static ServiceOptions Options(params ISwapProvider[] providers) =>
            new() { DisablePrices = true, SwapProviders = providers, Clock = () => Clock };
    }

    /// <summary>A FixedFloat-limited provider whose create is refused (kind api) or spends the attached weight budget.</summary>
    private sealed class FailingSwapProvider(bool refused) : ISwapProvider
    {
        public ISwapWeightBudget? Budget { get; private set; }
        public string Name => "fixedfloat";
        public SwapProviderLimits? Limits => SwapProviderLimits.FixedFloat;
        public int InvoiceExpirySeconds => 1800;
        public void AttachSwapCache(TransientSwapCache cache) { }
        public void AttachWeightBudget(ISwapWeightBudget budget) => Budget = budget;
        public void AttachApiRequestLogger(Action<SwapProviderApiRequestLog> log) { }
        public void AttachApiResponseLogger(Action<SwapProviderApiResponseLog> log) { }
        public Task<IReadOnlySet<string>> SupportedPayInAssetsAsync(CancellationToken cancellationToken) => Task.FromResult<IReadOnlySet<string>>(new HashSet<string> { "USDT_TRON" });
        public Task<IReadOnlyList<SwapProviderAsset>> PayInAssetCatalogAsync(CancellationToken cancellationToken) => Task.FromResult<IReadOnlyList<SwapProviderAsset>>(Array.Empty<SwapProviderAsset>());
        public Task<SwapQuote> QuoteAsync(SwapQuoteInput input, CancellationToken cancellationToken) => throw new InvalidOperationException("not quoted");

        public Task<SwapOrder> CreateSwapAsync(CreateSwapInput input, CancellationToken cancellationToken)
        {
            if (refused) throw new FixedFloatApiException("create", FixedFloatApiErrorKind.Api, "Order could not be created", null, "1", "Order could not be created");
            Budget!.Reserve("create");
            throw new InvalidOperationException("the spent weight budget must refuse this create");
        }

        public Task<SwapOrder> GetStatusAsync(SwapOrder order, CancellationToken cancellationToken) => throw new InvalidOperationException("not polled");
        public Task RequestRefundAsync(SwapOrder order, string refundAddress, CancellationToken cancellationToken) => Task.CompletedTask;
    }

    /// <summary>A provider that answers refund_required, then refund_pending once a refund was requested.</summary>
    private sealed class RefundingSwapProvider : ISwapProvider
    {
        private bool _refunded;
        public string Name => "fixedfloat";
        public int InvoiceExpirySeconds => 1800;
        public void AttachSwapCache(TransientSwapCache cache) { }
        public void AttachWeightBudget(ISwapWeightBudget budget) { }
        public void AttachApiRequestLogger(Action<SwapProviderApiRequestLog> log) { }
        public void AttachApiResponseLogger(Action<SwapProviderApiResponseLog> log) { }
        public Task<IReadOnlySet<string>> SupportedPayInAssetsAsync(CancellationToken cancellationToken) => Task.FromResult<IReadOnlySet<string>>(new HashSet<string> { "USDT_TRON" });
        public Task<IReadOnlyList<SwapProviderAsset>> PayInAssetCatalogAsync(CancellationToken cancellationToken) => Task.FromResult<IReadOnlyList<SwapProviderAsset>>(Array.Empty<SwapProviderAsset>());
        public Task<SwapQuote> QuoteAsync(SwapQuoteInput input, CancellationToken cancellationToken) => throw new InvalidOperationException("not quoted");
        public Task<SwapOrder> CreateSwapAsync(CreateSwapInput input, CancellationToken cancellationToken) => throw new InvalidOperationException("not minted");
        public Task<SwapOrder> GetStatusAsync(SwapOrder order, CancellationToken cancellationToken) => Task.FromResult(order with { State = _refunded ? "refund_pending" : "refund_required" });

        public Task RequestRefundAsync(SwapOrder order, string refundAddress, CancellationToken cancellationToken)
        {
            _refunded = true;
            return Task.CompletedTask;
        }
    }

    public sealed record GoldenMode(string Mode);

    /// <summary>The repository vectors' host: prices every reference at 1 sat and credits inside the settlement transaction.</summary>
    public sealed class GoldenHost(GoldenMode mode) : IOpenReceiveHost
    {
        public Task<bool> AuthorizeAsync(AuthorizeContext context, CancellationToken cancellationToken) => Task.FromResult(true);

        public Task<OpenReceivePrice?> AmountForAsync(string reference, CancellationToken cancellationToken) => Task.FromResult<OpenReceivePrice?>(OpenReceivePrice.OfSats(1));

        public async Task OnPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken)
        {
            await settlement.Session!.ExecuteAsync("INSERT INTO host_credits (reference) VALUES (?)", settlement.Reference);
            if (mode.Mode == "repository_failed_settlement") throw new InvalidOperationException("synthetic host rollback");
        }
    }

    private sealed class RepositoryFixture(TestServer server, TestDb db) : IGoldenFixture
    {
        public TestServer Server => server;

        public static async Task<IGoldenFixture> StartAsync(string mode, JsonObject vector)
        {
            var db = await TestDb.CreateAsync("sqlite", defaultNames: true);
            await db.ExecuteAsync("CREATE TABLE host_credits (reference TEXT)");
            var repo = db.Repository(() => Clock);
            var checkout = SettledCheckout();
            JsonObject? swapData = vector["setup"]?["provider_order"] is JsonObject order
                ? new JsonObject { ["version"] = 1, ["provider_order"] = order.DeepClone() }
                : null;
            if (mode == "repository_paid_elsewhere")
            {
                // An older invoice for the same order, too close to expiry to re-serve at clock 1000:
                // the settled-golden attempt supersedes it, and it stays pending.
                var older = string.Concat(Enumerable.Repeat("6e", 32));
                var olderCheckout = SettledCheckout();
                olderCheckout["payment_hash"] = older;
                olderCheckout["bolt11"] = "lnbcgoldenolder";
                olderCheckout["created_at"] = 870;
                olderCheckout["expires_at"] = 1030;
                await repo.CommitAttemptAsync("order-golden-settled", older, olderCheckout);
            }
            var seeded = (JsonObject)checkout.DeepClone();
            // repository_unseen_payment: an invoice too close to expiry to re-serve, so a create would mint.
            if (mode == "repository_unseen_payment") seeded["expires_at"] = 1030;
            await repo.CommitAttemptAsync("order-golden-settled", SettledHash, seeded, swapData);
            if (mode == "repository_gate_busy")
            {
                await repo.MarkPaidOnceAsync(SettledHash, 950, null, _ => Task.CompletedTask);
                var sibling = (JsonObject)checkout.DeepClone();
                sibling["reference"] = "other-pending";
                sibling["payment_hash"] = new string('a', 64);
                await repo.CommitAttemptAsync("other-pending", new string('a', 64), sibling);
                await repo.ClaimReconcileGateAsync(Clock, 2);
            }
            if (mode == "repository_paid_elsewhere") await repo.MarkPaidOnceAsync(SettledHash, 950, null, _ => Task.CompletedTask);
            // The request's own gated pass is skipped, so wallet I/O can only come from the handler.
            if (mode is "repository_paid_elsewhere" or "repository_pending_gate_busy" or "repository_unseen_payment") await repo.ClaimReconcileGateAsync(Clock, 2);
            if (mode == "repository_failed_create")
            {
                await db.ExecuteAsync("CREATE TRIGGER fail_attempt BEFORE INSERT ON openreceive_payments BEGIN SELECT RAISE(ABORT, 'synthetic database failure'); END");
            }
            IReceiveNwcClient wallet = mode is "repository_failed_settlement" or "repository_unseen_payment" ? SettledWallet() : new FakeWallet(() => Clock);
            var providers = swapData is null ? Array.Empty<ISwapProvider>() : new ISwapProvider[] { new RefundingSwapProvider() };
            var server = await StartServerAsync(services =>
            {
                services.AddSingleton(new GoldenMode(mode));
                services.AddOpenReceive<GoldenHost>(options =>
                {
                    options.UseDatabase(db.Database);
                    options.WalletClient = _ => wallet;
                    options.SwapProviders = providers;
                    options.DisablePrices = true;
                    options.Clock = () => Clock;
                });
            }, app => app.MapOpenReceive());
            return new RepositoryFixture(server, db);
        }

        public async Task AfterAsync(string handler)
        {
            var repo = db.Repository(() => Clock);
            if (handler == "repository_failed_settlement")
            {
                Assert.Equal("pending", (await repo.FindByPaymentHashAsync(SettledHash))!.Status);
                Assert.Empty(await db.QueryAsync("SELECT * FROM host_credits"));
            }
            if (handler == "repository_failed_create") Assert.Empty(await repo.ListForReferenceAsync("order-create-failed"));
            if (handler == "repository_unseen_payment")
            {
                // The check recorded the payment it found, and no attempt was minted.
                var attempts = await repo.ListForReferenceAsync("order-golden-settled");
                Assert.Equal(new[] { (SettledHash, "settled", (long?)950) }, attempts.Select(a => (a.PaymentHash, a.Status, a.PaidAt)));
                var credits = await db.QueryAsync("SELECT reference FROM host_credits");
                Assert.Equal(new[] { "order-golden-settled" }, credits.Select(r => (string)r["reference"]!));
            }
        }

        public async ValueTask DisposeAsync()
        {
            await Task.Run(server.Dispose);
            await db.DisposeAsync();
        }
    }
}
