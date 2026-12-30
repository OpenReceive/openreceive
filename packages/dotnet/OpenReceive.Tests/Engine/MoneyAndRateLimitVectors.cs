using System.Text.Json.Nodes;
using OpenReceive.Rates;
using OpenReceive.Server;
using OpenReceive.Storage;

namespace OpenReceive.Tests.Engine;

/// <summary>fiat-to-msats.usd.json: the shared ceil-to-whole-sat rule over exact decimals, plus direct sats/BTC amounts.</summary>
public sealed class FiatToMsatsVectors
{
    [Fact]
    public void QuotesMatchTheSharedCeilToWholeSatRule()
    {
        var family = TestVectors.Load("fiat-to-msats.usd.json");
        var price = family["btc_fiat_price"]!.GetValue<string>();
        foreach (var item in family["cases"]!.AsArray())
        {
            var value = item!["fiat"]!["value"]!.GetValue<string>();
            Assert.Equal(item["expected"]!["amount_sats"]!.GetValue<long>(), Money.QuoteFiatToSats(value, price));
            Assert.Equal(item["expected"]!["amount_msats"]!.GetValue<long>(), Money.QuoteFiatToMsats(value, price));
        }
        foreach (var item in family["invalid_cases"]!.AsArray())
        {
            Assert.ThrowsAny<ArgumentException>(() => Money.QuoteFiatToMsats(item!["fiat"]!["value"]!.GetValue<string>(), price));
        }
    }

    [Fact]
    public void DirectAmountsResolveToWholeSats()
    {
        Assert.Equal(1_000_000, Money.DirectToMsats("SATS", JsonValue.Create(1000)));
        Assert.Equal(1_000_000, Money.DirectToMsats("SAT", "1000"));
        Assert.Equal(100_000_000, Money.DirectToMsats("BTC", "0.001"));
        Assert.ThrowsAny<ArgumentException>(() => Money.DirectToMsats("BTC", "0.000000001"));
        // A fractional JSON number already lost the exactness: refused, never truncated.
        Assert.ThrowsAny<ArgumentException>(() => Money.DirectToMsats("SATS", JsonNode.Parse("1.5")));
    }

    [Fact]
    public void PriceFeedNumbersAreExpandedFromTheirJsonText()
    {
        var rates = Rates.Rates.ParseSimplePriceResponse(JsonNode.Parse("{\"bitcoin\":{\"usd\":5.012345678901234567E4,\"eur\":\"45000.10\"}}"), new[] { "USD", "EUR" });
        Assert.Equal("50123.45678901234567", rates["usd"]);
        Assert.Equal("45000.10", rates["eur"]);
        Assert.Throws<ArgumentException>(() => Rates.Rates.ParseSimplePriceResponse(JsonNode.Parse("{\"bitcoin\":{\"usd\":-1}}"), new[] { "USD" }));
    }

    [Fact]
    public void StaticPricesMatchTheSharedPriceSources()
    {
        var spec = JsonNode.Parse(File.ReadAllText(Path.Combine(TestVectors.Root, "spec", "data", "rates", "price-sources.json")))!;
        var rates = spec["sources"]!.AsArray().First(source => (string?)source!["id"] == "static_mock")!["rates"]!["bitcoin"]!.AsObject();
        Assert.Equal(new[] { "aud", "usd" }, rates.Select(rate => rate.Key).Order());
        foreach (var (currency, price) in rates)
        {
            Assert.Equal((string?)price, Rates.Rates.StaticBtcFiatPrice(currency.ToUpperInvariant()));
        }
        Assert.Throws<ArgumentException>(() => Rates.Rates.StaticBtcFiatPrice("EUR"));
    }
}

/// <summary>rate-limit-window.json and rate-limit-address.json.</summary>
public sealed class RateLimitVectors
{
    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task TheBudgetCountsOnTheDecidedColumn(string dialect)
    {
        var family = TestVectors.Load("rate-limit-window.json");
        Assert.Equal("inserted_at", family["column"]!.GetValue<string>());
        Assert.Equal(new[] { "client_ip", "inserted_at" }, family["index"]!.AsArray().Select(n => n!.GetValue<string>()));
        foreach (var name in new[] { SqlDialect.Postgres, SqlDialect.MySql, SqlDialect.Sqlite, SqlDialect.SqlServer })
        {
            Assert.Contains("(client_ip, inserted_at)", string.Join("\n", PaymentsSchema.Statements(name)));
        }
        await using var db = await TestDb.CreateAsync(dialect);
        var repo = db.Repository();
        var index = 0;
        foreach (var item in family["cases"]!.AsArray())
        {
            var ip = $"203.0.113.{index}";
            var attempt = item!["attempt"]!;
            await db.ExecuteAsync(
                $"INSERT INTO {db.Table} (reference, payment_hash, status, expires_at, checkout_data, client_ip, inserted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                $"ref-{index}", TestDb.Counter(index + 1), "pending", new DbTimestamp(99_999), "{}", ip,
                new DbTimestamp(attempt["inserted_at"]!.GetValue<long>()), new DbTimestamp(attempt["created_at"]!.GetValue<long>()), new DbTimestamp(attempt["updated_at"]!.GetValue<long>()));
            var counted = await repo.CountAttemptsFromIpAsync(ip, item["now"]!.GetValue<long>() - item["window_seconds"]!.GetValue<long>()) == 1;
            Assert.True(item["expected"]!["counted"]!.GetValue<bool>() == counted, item["name"]!.GetValue<string>());
            index++;
        }
    }

    [Fact]
    public void EveryAddressClassifiesTheSameRawAndBucketed()
    {
        var family = TestVectors.Load("rate-limit-address.json");
        var cases = family["cases"]!.AsArray();
        Assert.True(cases.Count > 30);
        foreach (var item in cases)
        {
            var address = item!["address"]!.GetValue<string>();
            var expected = item["expected"]!["payer"]!.GetValue<bool>();
            var name = item["name"]!.GetValue<string>();
            Assert.True(expected == ClientIp.IsPayer(address), name);
            Assert.True(expected == ClientIp.IsPayer(ClientIp.Bucket(address)), $"{name} (bucketed)");
            Assert.True(expected == ClientIp.IsPayer(ClientIp.Attributed(address) ?? ""), $"{name} (attributed)");
        }
    }

    /// <summary>
    /// An IPv4 address written as IPv6 is one client however it is spelled. Read as IPv6 it
    /// bucketed to the all-zero /64, which is never counted, so such a client had no limit.
    /// </summary>
    [Fact]
    public void AnIpv4MappedAddressIsTheIpv4AddressInEverySpelling()
    {
        foreach (var mapped in new[]
        {
            "::ffff:203.0.113.9", "::FFFF:203.0.113.9", "::ffff:cb00:7109", "0:0:0:0:0:ffff:203.0.113.9",
            "0:0:0:0:0:ffff:cb00:7109", "0000:0000:0000:0000:0000:ffff:cb00:7109",
        })
        {
            Assert.Equal("203.0.113.9", ClientIp.Bucket(mapped));
            Assert.True(ClientIp.IsPayer(mapped), mapped);
        }
        // The proxy's own address stays the proxy's own address.
        foreach (var mapped in new[] { "::ffff:7f00:1", "0:0:0:0:0:ffff:10.0.0.7", "::ffff:c0a8:101" })
        {
            Assert.False(ClientIp.IsPayer(mapped), mapped);
            Assert.False(ClientIp.IsPayer(ClientIp.Bucket(mapped)), mapped);
        }
        Assert.Equal("127.0.0.1", ClientIp.Bucket("::ffff:7f00:1"));
        // Not mapped: an ordinary IPv6 address that only happens to hold ffff.
        Assert.Equal("2001:db8:0:0::/64", ClientIp.Bucket("2001:db8::ffff:cb00:7109"));
    }

    [Fact]
    public async Task TheBuiltInLimiterCountsMintsPerPayerAndNeverAProxy()
    {
        await using var db = await TestDb.CreateAsync("sqlite");
        var now = 100_000L;
        var repo = db.Repository(() => now);
        var limiter = RateLimit.BuiltIn(repo, request => request as string, new RateLimitingOptions(LimitPerHour: 2), clock: () => now);
        for (var i = 0; i < 2; i++)
        {
            var hash = TestDb.Counter(i + 1);
            await repo.CommitAttemptAsync($"ip-{i}", hash, TestDb.Checkout($"ip-{i}", hash, now, now + 600), null, "203.0.113.9");
        }
        await Assert.ThrowsAsync<RateLimitedException>(() => limiter(new AuthorizeContext("checkout.create", "203.0.113.9", "x"), CancellationToken.None));
        Assert.True(await limiter(new AuthorizeContext("payment.check", "203.0.113.9", "x"), CancellationToken.None));
        Assert.True(await limiter(new AuthorizeContext("checkout.create", "10.0.0.5", "x"), CancellationToken.None));
        Assert.True(await limiter(new AuthorizeContext("checkout.create", null, "x"), CancellationToken.None));
    }
}
