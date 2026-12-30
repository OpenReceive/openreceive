using System.Net;
using System.Text.Json.Nodes;
using OpenReceive.Server;
using OpenReceive.Support;
using OpenReceive.Testing;
using OpenReceive.Tests.Vectors;

namespace OpenReceive.Tests.Engine;

/// <summary>
/// The quote and the order follow the provider the payer was shown, and a rates feed that is
/// down is a provider outage the payer can retry (the twin of tests/swap-provider-failover.test.mjs).
///
/// A provider's currency list is cached for a day and served for two after a failed refresh, so
/// "the list answered" says nothing about the provider now. The payment-method list judges a
/// provider by its whole catalog (currencies and rates); the quote and the order must too.
/// </summary>
public sealed class SwapProviderFailoverTests
{
    private const string TrxAddress = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf";
    private const string Primary = "primary.example";
    private const string Backup = "backup.example";

    private const string UsdtCurrency = """{"code":"USDTTRC","coin":"USDT","network":"TRC20","recv":true,"send":true}""";
    private const string OtherCurrencies = """
        {"code":"SOL","coin":"SOL","network":"SOL","recv":true,"send":true},
        {"code":"BTCLN","coin":"BTC","network":"LIGHTNING","recv":false,"send":true}
        """;

    private const string RatesXml = """
        <?xml version="1.0"?>
        <rates>
          <item><from>USDTTRC</from><to>BTCLN</to><in>315</in><out>0.005</out><amount>1000</amount><minamount>10</minamount><maxamount>11340</maxamount></item>
          <item><from>SOL</from><to>BTCLN</to><in>1</in><out>0.001</out><amount>100</amount><minamount>0.01</minamount><maxamount>50</maxamount></item>
        </rates>
        """;

    /// <summary>Two provider hosts whose behaviour and clock a test changes while the service runs.</summary>
    private sealed class Changing : IAsyncDisposable
    {
        public long Now = 1_700_000_000;
        public Dictionary<string, string> Hosts { get; } = new() { [Primary] = "ok", [Backup] = "ok" };
        /// <summary>Hosts that learn their currency list without USDT.</summary>
        public HashSet<string> WithoutUsdt { get; } = new();
        public List<(string Host, string Path)> Calls { get; } = new();
        public CapturingLogger Logger { get; } = new();
        public Service Service { get; private set; } = null!;

        public static async Task<Changing> StartAsync()
        {
            var state = new Changing();
            var http = new HttpClient(new FakeSwapProviderHandler(state.Answer));
            ISwapProvider Provider(string host) => new FixedFloatCompatibleProvider(
                new FixedFloatCompatibleProvider.Options(host.Replace('.', '-'), "key", "secret", $"https://{host}"), http, () => state.Now);
            state.Service = await Service.CreateAsync(new FakeWallet(() => state.Now), new ServiceOptions
            {
                DisablePrices = true,
                SwapProviders = new[] { Provider(Primary), Provider(Backup) },
                Clock = () => state.Now,
                Logger = state.Logger,
            });
            return state;
        }

        private HttpResponseMessage Answer(CapturedRequest request)
        {
            var host = request.Message.RequestUri!.Host;
            var mode = Hosts[host];
            lock (Calls) Calls.Add((host, request.Path));
            if (mode == "down") throw new HttpRequestException($"connect ECONNREFUSED {host}");
            switch (request.Path)
            {
                case "/rates/fixed.xml":
                    return mode == "rates-down"
                        ? FakeSwapProviderHandler.Text("upstream error", "text/plain", HttpStatusCode.ServiceUnavailable)
                        : FakeSwapProviderHandler.Text(RatesXml, "application/xml");
                case "/api/v2/ccies":
                    var currencies = WithoutUsdt.Contains(host) ? OtherCurrencies : $"{UsdtCurrency},{OtherCurrencies}";
                    return FakeSwapProviderHandler.Json($$"""{"code":0,"msg":"OK","data":[{{currencies}}]}""");
                case "/api/v2/create":
                    var body = JsonNode.Parse(request.BodyText)!.AsObject();
                    return FakeSwapProviderHandler.Json(new JsonObject
                    {
                        ["code"] = 0,
                        ["msg"] = "OK",
                        ["data"] = new JsonObject
                        {
                            ["id"] = $"ORDER-{host}",
                            ["token"] = "TOKEN1",
                            ["status"] = "NEW",
                            ["from"] = new JsonObject { ["code"] = body["fromCcy"]!.GetValue<string>(), ["amount"] = "12.5", ["address"] = TrxAddress, ["usd"] = "12.60" },
                            ["to"] = new JsonObject { ["code"] = "BTCLN", ["amount"] = body["amount"]!.GetValue<string>(), ["usd"] = "12.40" },
                            ["time"] = new JsonObject { ["expiration"] = Now + 550 },
                        },
                    }.ToJsonString());
                default:
                    return FakeSwapProviderHandler.Json("""{"code":1,"msg":"unexpected"}""", HttpStatusCode.InternalServerError);
            }
        }

        public Task<JsonObject> QuoteAsync() => Service.QuoteSwapAsync(new JsonObject
        {
            ["amount"] = new JsonObject { ["sats"] = 20_000 },
            ["pay_in_asset"] = "USDT_TRON",
        });

        public Task<JsonObject> CreateAsync(string reference) => Service.CreateSwapAsync(new JsonObject
        {
            ["reference"] = reference,
            ["amount"] = new JsonObject { ["sats"] = 20_000 },
            ["pay_in_asset"] = "USDT_TRON",
        });

        public async Task<List<JsonObject>> OptionsAsync() =>
            (await Service.ListSwapOptionsAsync(20_000_000)).Select(option => option!.AsObject()).ToList();

        public async Task<string?> ShownProviderAsync() =>
            Json.String((await OptionsAsync()).Single(option => Json.String(option["pay_in_asset"]) == "USDT_TRON")["provider"]);

        public ValueTask DisposeAsync() => Service.DisposeAsync();
    }

    [Theory]
    [InlineData("rates-down")]
    [InlineData("down")]
    public async Task APrimaryThatIsAwayAfterItsCurrencyListWasCachedHandsTheQuoteAndTheOrderToTheBackup(string outage)
    {
        await using var state = await Changing.StartAsync();
        Assert.Equal("primary-example", Json.String((await state.QuoteAsync())["provider"]));
        Assert.DoesNotContain(state.Calls, call => call.Host == Backup);

        state.Hosts[Primary] = outage;
        state.Now += 3600; // the rates are due again; the currency list is not

        Assert.Equal("backup-example", await state.ShownProviderAsync());

        var quoted = await state.QuoteAsync();
        Assert.Equal("backup-example", Json.String(quoted["provider"]));
        Assert.True(quoted["available"]!.GetValue<bool>());

        var swap = await state.CreateAsync($"order-{outage}");
        Assert.Equal("backup-example", Json.String(swap["provider"]));
        // No order is asked of the provider that is away.
        Assert.DoesNotContain(state.Calls, call => call.Host == Primary && call.Path.EndsWith("/create", StringComparison.Ordinal));
        Assert.Contains(state.Logger.Warnings, line => line.StartsWith("swap.provider.failover", StringComparison.Ordinal));

        // Back again: the primary takes the next quote once its rates are due.
        state.Hosts[Primary] = "ok";
        state.Now += 3600;
        Assert.Equal("primary-example", Json.String((await state.QuoteAsync())["provider"]));
    }

    /// <summary>
    /// Two different unavailable answers. With every provider away the payment-method list
    /// says so for each asset; it used to fail on the first asset no catalog listed, and the
    /// checkout's prepare call failed with it.
    /// </summary>
    [Fact]
    public async Task AllProvidersDownReadsAsUnreachableNotUnconfigured()
    {
        await using var state = await Changing.StartAsync();
        state.Hosts[Primary] = "down";
        state.Hosts[Backup] = "down";

        var options = await state.OptionsAsync();

        Assert.Equal(OpenReceiveTables.SwapPayInAssets.Count, options.Count);
        Assert.All(options, option =>
        {
            Assert.False(option["available"]!.GetValue<bool>());
            Assert.Equal("", Json.String(option["provider"]));
            Assert.Equal("provider_unreachable", Json.String(option["unavailable_reason"]));
            Assert.Equal("The swap provider is temporarily unreachable.", Json.String(option["unavailable_message"]));
        });
    }

    /// <summary>A healthy provider that does not list an asset is a configuration gap, and the backup stays idle.</summary>
    [Fact]
    public async Task AnAssetAbsentFromAHealthyProvidersCatalogReadsAsUnconfigured()
    {
        await using var state = await Changing.StartAsync();
        state.WithoutUsdt.Add(Primary);

        var options = await state.OptionsAsync();

        var usdt = options.Single(option => Json.String(option["pay_in_asset"]) == "USDT_TRON");
        Assert.False(usdt["available"]!.GetValue<bool>());
        Assert.Equal("", Json.String(usdt["provider"]));
        Assert.Equal("provider_unconfigured", Json.String(usdt["unavailable_reason"]));
        var sol = options.Single(option => Json.String(option["pay_in_asset"]) == "SOL_SOL");
        Assert.True(sol["available"]!.GetValue<bool>());
        Assert.Equal("primary-example", Json.String(sol["provider"]));
        Assert.DoesNotContain(state.Calls, call => call.Host == Backup);
    }

    [Fact]
    public async Task ARatesOutageWithNoBackupToTurnToIsA503ThePayerCanRetryOnEveryCall()
    {
        await using var state = await Changing.StartAsync();
        await state.QuoteAsync();
        state.Hosts[Primary] = "rates-down";
        state.Hosts[Backup] = "down";
        state.Now += 3600;
        // The later call is answered from the remembered failure, not a new fetch: it must be
        // the same answer, not "Internal server error.".
        foreach (var later in new[] { 0, 5 })
        {
            state.Now += later;
            var error = await Assert.ThrowsAnyAsync<OpenReceiveHttpException>(() => state.QuoteAsync());
            Assert.Equal(503, error.Status);
            Assert.True(error.Retryable);
            Assert.Contains("temporarily unreachable", error.Message);
        }
        // One fetch before the outage and one that found it; the calls after that asked nothing.
        Assert.Equal(2, state.Calls.Count(call => call.Host == Primary && call.Path == "/rates/fixed.xml"));
        // The currency list still answers from its cache, so an order is still asked of the
        // primary, as before: its rates feed is not needed for one.
        var swap = await state.CreateAsync("order-rates-only");
        Assert.Equal("primary-example", Json.String(swap["provider"]));
    }

    [Fact]
    public async Task AHealthyBackupThatDoesNotListTheAssetDoesNotTakeItFromThePrimary()
    {
        await using var state = await Changing.StartAsync();
        await state.QuoteAsync();
        state.Hosts[Primary] = "rates-down";
        state.WithoutUsdt.Add(Backup); // the backup learns its list now, without USDT
        state.Now += 3600;

        var error = await Assert.ThrowsAnyAsync<OpenReceiveHttpException>(() => state.QuoteAsync());
        Assert.Equal(503, error.Status);
        var swap = await state.CreateAsync("order-backup-lacks");
        Assert.Equal("primary-example", Json.String(swap["provider"]));
    }

    [Fact]
    public async Task ARememberedFailureIsRethrownAsItWasNotAsAPlainError()
    {
        long now = 1_700_000_000;
        var cache = new TransientSwapCache(() => now);
        var fetches = 0;
        var options = new TransientSwapCache.ResolveOptions<string>(15, 15, _ =>
        {
            fetches++;
            throw new FixedFloatApiException("rates/fixed.xml", FixedFloatApiErrorKind.Network, "FixedFloat rates fixed.xml failed with HTTP 503.");
        }, ServeStaleOnFailure: false);

        var first = await Assert.ThrowsAsync<FixedFloatApiException>(() => cache.ResolveAsync("rates", options, CancellationToken.None));
        now += 5;
        var remembered = await Assert.ThrowsAsync<FixedFloatApiException>(() => cache.ResolveAsync("rates", options, CancellationToken.None));

        Assert.Equal(1, fetches);
        Assert.Same(first, remembered);
        Assert.Equal(SwapTransportFailure.Unreachable, SwapTransportFailures.Classify(remembered));
    }
}
