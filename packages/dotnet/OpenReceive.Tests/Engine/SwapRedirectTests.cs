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

        var rates = await Assert.ThrowsAsync<InvalidOperationException>(() => transport.GetTextAsync("/rates/fixed.xml", CancellationToken.None));
        Assert.Contains($"HTTP {(int)status}", rates.Message);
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
