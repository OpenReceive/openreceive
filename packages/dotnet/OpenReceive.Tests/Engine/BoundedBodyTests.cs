using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using OpenReceive.Rates;

namespace OpenReceive.Tests.Engine;

/// <summary>
/// A swap provider and a price feed are other parties' servers. What they answer is read up to
/// a bound (the Go engine's bounds), never as much as they care to send.
/// </summary>
public sealed class BoundedBodyTests
{
    /// <summary>A body that never ends, and counts what was taken from it.</summary>
    private sealed class EndlessBody : Stream
    {
        private long _taken;
        public long Taken => Interlocked.Read(ref _taken);

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            buffer.Span.Fill((byte)'x');
            Interlocked.Add(ref _taken, buffer.Length);
            return ValueTask.FromResult(buffer.Length);
        }

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) => ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
        public override int Read(byte[] buffer, int offset, int count) => ReadAsync(buffer.AsMemory(offset, count)).AsTask().GetAwaiter().GetResult();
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

    private sealed class Answers(Func<HttpRequestMessage, HttpContent> content) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = content(request) });
    }

    private static FixedFloatTransport Transport(HttpClient http) =>
        new(http, "test-key", "test-secret", "https://provider.example.test", "ff-test", TimeSpan.FromSeconds(20));

    [Fact]
    public async Task AProviderAnswerThatNeverEndsIsGivenUpAtTheBound()
    {
        var body = new EndlessBody();
        using var http = new HttpClient(new Answers(_ => new StreamContent(body)));

        var error = await Assert.ThrowsAsync<FixedFloatApiException>(() => Transport(http).PostAsync("ccies", new JsonObject(), CancellationToken.None));

        // A failed call the swap routes answer as an outage, well before the request's time is up.
        Assert.Equal(SwapTransportFailure.Unreachable, SwapTransportFailures.Classify(error));
        Assert.Equal(FixedFloatApiErrorKind.Network, error.Kind);
        Assert.InRange(body.Taken, FixedFloatTransport.MaxAnswerBytes, FixedFloatTransport.MaxAnswerBytes + (1 << 20));
    }

    [Fact]
    public async Task AProviderAnswerWithinTheBoundIsRead()
    {
        var padding = new string(' ', 1 << 20);
        using var http = new HttpClient(new Answers(_ => new StringContent("{\"code\":0,\"msg\":\"OK\",\"data\":{\"id\":\"ORD1\"}}" + padding, Encoding.UTF8, "application/json")));

        var data = await Transport(http).PostAsync("order", new JsonObject(), CancellationToken.None);

        Assert.Equal("ORD1", data!["id"]!.GetValue<string>());
    }

    [Fact]
    public async Task ARatesExportThatDeclaresMoreThanTheBoundIsRefusedBeforeItIsRead()
    {
        var body = new EndlessBody();
        using var http = new HttpClient(new Answers(_ =>
        {
            var content = new StreamContent(body);
            content.Headers.ContentLength = FixedFloatTransport.MaxRatesBytes + 1L;
            return content;
        }));

        var error = await Assert.ThrowsAsync<FixedFloatApiException>(() => Transport(http).GetTextAsync("/rates/fixed.xml", CancellationToken.None));

        Assert.Equal(SwapTransportFailure.Unreachable, SwapTransportFailures.Classify(error));
        Assert.Equal(0, body.Taken);
    }

    [Fact]
    public async Task APriceFeedAnswerLongerThanTheBoundIsAFailedFetch()
    {
        var served = "";
        using var http = new HttpClient(new Answers(_ => new StringContent(served, Encoding.UTF8, "application/json")));
        var feed = new HttpSimplePriceProvider("https://feed.example.test/price", "primary", http, 5000);

        const string head = "{\"bitcoin\":{\"usd\":50000},\"x\":\"";
        served = head + new string('x', HttpSimplePriceProvider.MaxBodyBytes - head.Length - 2) + "\"}";
        Assert.Equal(HttpSimplePriceProvider.MaxBodyBytes, served.Length);
        Assert.Equal("50000", (await feed.AllBtcFiatRatesAsync(CancellationToken.None))["usd"]);

        served = head + new string('x', HttpSimplePriceProvider.MaxBodyBytes) + "\"}";
        await Assert.ThrowsAsync<PriceFeedException>(() => feed.AllBtcFiatRatesAsync(CancellationToken.None));

        var endless = new EndlessBody();
        using var streaming = new HttpClient(new Answers(_ => new StreamContent(endless)));
        await Assert.ThrowsAsync<PriceFeedException>(() => new HttpSimplePriceProvider("https://feed.example.test/price", "primary", streaming, 5000).AllBtcFiatRatesAsync(CancellationToken.None));
        Assert.InRange(endless.Taken, HttpSimplePriceProvider.MaxBodyBytes, HttpSimplePriceProvider.MaxBodyBytes + (1 << 20));
    }
}
