using System.Diagnostics;
using System.Net;
using OpenReceive.Rates;

namespace OpenReceive.Tests.Engine;

/// <summary>Both live price feeds give up within a total budget (request and body), as the JS feeds do.</summary>
public sealed class PriceFeedTimeoutTests
{
    /// <summary>The primary refuses at once; the fallback sends its headers and then never finishes the body.</summary>
    private sealed class StallingFallback : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (request.RequestUri!.Host == "primary.example.test") return Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable));
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StreamContent(new NeverEndingBody()) });
        }
    }

    private sealed class NeverEndingBody : Stream
    {
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            await Task.Delay(Timeout.Infinite, cancellationToken);
            return 0;
        }

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) => ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    /// <summary>
    /// A feed is a public service, read fail closed. A number is expanded from its own text,
    /// so its exponent and its length are bounded before any digit is read (the Go engine's
    /// bounds): 1e999999999 would otherwise ask for a gigabyte of zeros.
    /// </summary>
    [Theory]
    [InlineData("1e999999999")]
    [InlineData("1e-999999999")]
    [InlineData("1E+41")]
    [InlineData("1e-41")]
    [InlineData("1e99999999999999999999")]
    public void AFeedNumberWithAnExponentNoPriceHasIsRefusedAtOnce(string number)
    {
        var clock = Stopwatch.StartNew();
        var response = System.Text.Json.Nodes.JsonNode.Parse("{\"bitcoin\":{\"usd\":" + number + ",\"eur\":61000.5}}");
        // The strict read refuses it; the cached feed's read keeps the other currency.
        Assert.Throws<ArgumentException>(() => Rates.Rates.ParseSimplePriceResponse(response, new[] { "USD" }));
        Assert.Equal(new Dictionary<string, string> { ["eur"] = "61000.5" }, Rates.Rates.ParseAvailableSimplePriceResponse(response));
        Assert.Throws<ArgumentException>(() => Money.ParseJsonNumber(number));
        Assert.True(clock.Elapsed < TimeSpan.FromSeconds(5), $"took {clock.Elapsed}");
    }

    [Fact]
    public void AFeedNumberOfTenMegabytesIsRefusedAtOnce()
    {
        var digits = new string('7', 10 * 1024 * 1024);
        var clock = Stopwatch.StartNew();
        foreach (var value in new[] { digits, $"\"{digits}\"", $"0.{digits}", $"\"0.{digits}\"" })
        {
            var response = System.Text.Json.Nodes.JsonNode.Parse("{\"bitcoin\":{\"usd\":" + value + ",\"eur\":\"61000.50\"}}");
            Assert.Throws<ArgumentException>(() => Rates.Rates.ParseSimplePriceResponse(response, new[] { "USD" }));
            Assert.Equal(new Dictionary<string, string> { ["eur"] = "61000.50" }, Rates.Rates.ParseAvailableSimplePriceResponse(response));
        }
        Assert.True(clock.Elapsed < TimeSpan.FromSeconds(5), $"took {clock.Elapsed}");
    }

    [Theory]
    [InlineData("6.1e4", "61000")]
    [InlineData("61000.50", "61000.5")]
    [InlineData("1e40", "10000000000000000000000000000000000000000")]
    [InlineData("1e-40", "0.0000000000000000000000000000000000000001")]
    public void AFeedNumberWithinTheBoundsIsStillReadExactly(string number, string expected) =>
        Assert.Equal(expected, Rates.Rates.NormalizeBtcFiatRate(System.Text.Json.Nodes.JsonNode.Parse(number), "bitcoin.usd"));

    [Fact]
    public void BothBuiltInFeedsCarryATimeout()
    {
        var feed = Rates.Rates.CreateCachedLivePriceFeed(new[] { "USD" });
        Assert.Equal(Rates.Rates.PriceFeedPrimaryTimeoutMs, feed.Primary.TimeoutMs);
        Assert.Equal(10_000, Rates.Rates.PriceFeedFallbackTimeoutMs);
        Assert.Equal(Rates.Rates.PriceFeedFallbackTimeoutMs, feed.Fallback.TimeoutMs);
    }

    [Fact]
    public async Task AFallbackThatStallsMidBodyFailsWithinItsBudget()
    {
        using var http = new HttpClient(new StallingFallback());
        var feed = Rates.Rates.CreateCachedLivePriceFeed(new[] { "USD" }, http, () => 1000, null,
            "https://primary.example.test/price", "https://fallback.example.test/price", primaryTimeoutMs: 200, fallbackTimeoutMs: 300);
        var clock = Stopwatch.StartNew();
        await Assert.ThrowsAnyAsync<Exception>(() => feed.BtcFiatPriceAsync("USD"));
        Assert.True(clock.Elapsed < TimeSpan.FromSeconds(5), $"took {clock.Elapsed}");

        var fallback = new HttpSimplePriceProvider("https://fallback.example.test/price", "fallback", http, 300);
        var error = await Assert.ThrowsAsync<PriceFeedException>(() => fallback.AllBtcFiatRatesAsync(CancellationToken.None));
        Assert.Contains("did not respond within 300ms", error.Message);
    }
}
