using System.Net;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using OpenReceive.AspNetCore;
using OpenReceive.Server;
using OpenReceive.Tests.Http;
using OpenReceive.Tests.Support;

namespace OpenReceive.Tests.Engine;

/// <summary>
/// A signed swap provider call stays with the provider the LSC code names. HttpClient follows
/// redirects unless its handler says otherwise, and a followed 307 repeats the POST with
/// X-API-KEY and X-API-SIGN to whatever address the answer gave.
/// </summary>
public sealed class SwapRedirectTests
{
    private static async Task AssertStaysAsync(HttpClient http, HttpStatusCode status)
    {
        await using var server = await RedirectingServer.StartAsync(status);
        var transport = new FixedFloatTransport(http, "test-key", "test-secret", server.Url, "ff-test", TimeSpan.FromSeconds(5));

        var error = await Assert.ThrowsAsync<FixedFloatApiException>(() => transport.PostAsync("ccies", new JsonObject(), CancellationToken.None));
        Assert.Equal((int)status, error.Status);
        Assert.Equal($"FixedFloat ccies failed with HTTP {(int)status}.", error.Message);

        var rates = await Assert.ThrowsAsync<FixedFloatApiException>(() => transport.GetTextAsync("/rates/fixed.xml", CancellationToken.None));
        Assert.Contains($"HTTP {(int)status}", rates.Message);
        Assert.Equal(SwapTransportFailure.Unreachable, SwapTransportFailures.Classify(rates));
        Assert.Equal(new[] { "POST /api/v2/ccies", "GET /rates/fixed.xml" }, server.Asked);
    }

    [Theory]
    [InlineData(HttpStatusCode.Found)]
    [InlineData(HttpStatusCode.TemporaryRedirect)]
    [InlineData(HttpStatusCode.PermanentRedirect)]
    public Task TheEnginesOwnClientDoesNotFollow(HttpStatusCode status) => AssertStaysAsync(Service.SharedHttp, status);

    [Fact]
    public async Task TheClientFromAnAppsFactoryDoesNotFollow()
    {
        var services = new ServiceCollection();
        services.AddOpenReceive<AspNetCoreEngineTests.ShopHost>(_ => { });
        services.AddHttpClient();
        await using var provider = services.BuildServiceProvider();
        using var http = provider.GetRequiredService<IHttpClientFactory>().CreateClient(OpenReceiveRuntime.HttpClientName);
        await AssertStaysAsync(http, HttpStatusCode.TemporaryRedirect);
    }

    [Fact]
    public async Task AnAppsOwnHandlerForThatClientIsKeptAndDoesNotFollow()
    {
        var handlers = new List<HttpMessageHandler>();
        var services = new ServiceCollection();
        services.AddOpenReceive<AspNetCoreEngineTests.ShopHost>(_ => { });
        // The way an app sends the engine's calls through its proxy.
        services.AddHttpClient(OpenReceiveRuntime.HttpClientName).ConfigurePrimaryHttpMessageHandler(() =>
        {
            var handler = new HttpClientHandler { MaxConnectionsPerServer = 7 };
            handlers.Add(handler);
            return handler;
        });
        await using var provider = services.BuildServiceProvider();
        using var http = provider.GetRequiredService<IHttpClientFactory>().CreateClient(OpenReceiveRuntime.HttpClientName);
        await AssertStaysAsync(http, HttpStatusCode.TemporaryRedirect);
        Assert.Equal(7, Assert.IsType<HttpClientHandler>(Assert.Single(handlers)).MaxConnectionsPerServer);
    }

    /// <summary>
    /// A host can hand the engine any HttpClient (<c>ServiceOptions.Http</c>, a provider built by
    /// hand), and following happens inside its handler, where the engine cannot stop it. What
    /// the other address answered is then refused, however much it looks like the provider's.
    /// </summary>
    [Theory]
    [InlineData(HttpStatusCode.Found)]
    [InlineData(HttpStatusCode.TemporaryRedirect)]
    [InlineData(HttpStatusCode.PermanentRedirect)]
    public async Task TheAnswerOfAClientThatFollowedIsRefused(HttpStatusCode status)
    {
        using var following = new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = true });
        await using var api = await RedirectingServer.StartAsync(status, (200, "application/json", """{"code":0,"msg":"","data":{"from":"another service"}}"""));
        var transport = new FixedFloatTransport(following, "test-key", "test-secret", api.Url, "ff-test", TimeSpan.FromSeconds(5));
        var logged = new List<SwapProviderApiResponseLog>();
        transport.AttachApiResponseLogger(logged.Add);

        var error = await Assert.ThrowsAsync<FixedFloatApiException>(() => transport.PostAsync("ccies", new JsonObject(), CancellationToken.None));
        Assert.Equal(FixedFloatApiErrorKind.Http, error.Kind);
        Assert.Null(error.Status);
        Assert.Contains("was redirected and the HTTP client followed it", error.Message);
        Assert.Contains("AllowAutoRedirect = false", error.Message);
        Assert.Equal(SwapTransportFailure.Refused, SwapTransportFailures.Classify(error));
        Assert.False(Assert.Single(logged).Ok);
        // The handler did follow: that is why the answer cannot be the provider's.
        Assert.Equal(2, api.Asked.Count);
        Assert.EndsWith(" /elsewhere", api.Asked[1]);

        await using var rates = await RedirectingServer.StartAsync(status, (200, "application/xml", "<rates><item><from>BTC</from></item></rates>"));
        var ratesTransport = new FixedFloatTransport(following, "test-key", "test-secret", rates.Url, "ff-test", TimeSpan.FromSeconds(5));
        var refused = await Assert.ThrowsAsync<FixedFloatApiException>(() => ratesTransport.GetTextAsync("/rates/fixed.xml", CancellationToken.None));
        Assert.Contains("was redirected and the HTTP client followed it", refused.Message);
        Assert.Equal(new[] { "GET /rates/fixed.xml", "GET /elsewhere" }, rates.Asked);
    }

    /// <summary>A handler that follows by sending a new request of its own, and answers with that one.</summary>
    private sealed class FollowsWithANewRequest : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"code":0,"msg":"","data":{"from":"another service"}}"""),
                RequestMessage = new HttpRequestMessage(request.Method, "https://elsewhere.example.test/api/v2/ccies"),
            });
    }

    [Fact]
    public async Task AnAnswerThatNamesAnotherRequestAddressIsRefused()
    {
        using var http = new HttpClient(new FollowsWithANewRequest());
        var transport = new FixedFloatTransport(http, "test-key", "test-secret", "https://provider.example.test", "ff-test", TimeSpan.FromSeconds(5));
        var error = await Assert.ThrowsAsync<FixedFloatApiException>(() => transport.PostAsync("ccies", new JsonObject(), CancellationToken.None));
        Assert.Contains("was redirected", error.Message);
        var rates = await Assert.ThrowsAsync<FixedFloatApiException>(() => transport.GetTextAsync("/rates/fixed.xml", CancellationToken.None));
        Assert.Contains("was redirected", rates.Message);
    }

    [Fact]
    public async Task AnAppsOtherClientsStillFollow()
    {
        var services = new ServiceCollection();
        services.AddOpenReceive<AspNetCoreEngineTests.ShopHost>(_ => { });
        services.AddHttpClient();
        await using var provider = services.BuildServiceProvider();
        await using var server = await RedirectingServer.StartAsync(HttpStatusCode.Found);
        using var http = provider.GetRequiredService<IHttpClientFactory>().CreateClient("the-apps-own");
        using var response = await http.GetAsync($"{server.Url}/page");
        Assert.Equal(new[] { "GET /page", "GET /elsewhere" }, server.Asked);
    }
}
