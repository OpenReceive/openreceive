using System.Net;
using System.Text.Json.Nodes;
using BTCPayServer.Plugins.OpenReceive.Swaps;
using Microsoft.Extensions.DependencyInjection;
using OpenReceive.Tests.Support;

namespace BTCPayServer.Plugins.OpenReceive.Tests.Swaps;

/// <summary>
/// The local-network rule for store owners reads the host in the LSC code. The provider behind
/// it answers with whatever it likes, so a redirect must not take the server's request on to an
/// address that rule never saw, nor the key and signature with it.
/// </summary>
public sealed class SwapRedirectTests
{
    [Theory]
    [InlineData(HttpStatusCode.Found)]
    [InlineData(HttpStatusCode.TemporaryRedirect)]
    [InlineData(HttpStatusCode.PermanentRedirect)]
    public async Task The_client_the_plugin_registers_does_not_follow_a_redirect(HttpStatusCode status)
    {
        var services = new ServiceCollection();
        new OpenReceivePlugin().Execute(services);
        await using var provider = services.BuildServiceProvider();
        using var http = provider.GetRequiredService<IHttpClientFactory>().CreateClient(SwapProviderPool.HttpClientName);
        await using var server = await RedirectingServer.StartAsync(status);
        var transport = new FixedFloatTransport(http, "test-key", "test-secret", server.Url, "ff-test", TimeSpan.FromSeconds(5));

        var error = await Assert.ThrowsAsync<FixedFloatApiException>(() => transport.PostAsync("ccies", new JsonObject(), CancellationToken.None));
        Assert.Equal((int)status, error.Status);
        Assert.Equal($"FixedFloat ccies failed with HTTP {(int)status}.", error.Message);
        var rates = await Assert.ThrowsAsync<FixedFloatApiException>(() => transport.GetTextAsync("/rates/fixed.xml", CancellationToken.None));
        Assert.Contains($"HTTP {(int)status}", rates.Message);
        Assert.Equal(new[] { "POST /api/v2/ccies", "GET /rates/fixed.xml" }, server.Asked);
    }
}
