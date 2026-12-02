using System.Text;
using System.Text.Json.Nodes;
using OpenReceive.Server;
using OpenReceive.Testing;

namespace OpenReceive.Tests.Http;

/// <summary>
/// The router refuses a request it can judge from the request alone BEFORE the opportunistic
/// reconcile pass (the JS handler's order): an anonymous garbage POST reads no database row,
/// claims no gate and triggers no wallet scan.
/// </summary>
public sealed class RequestOrderTests
{
    private static async Task<(OpenReceiveRouter Router, Func<int> Passes)> RouterAsync()
    {
        var service = await Service.CreateAsync(new FakeWallet(), new ServiceOptions { DisablePrices = true, SwapProviders = Array.Empty<ISwapProvider>(), Environment = new Dictionary<string, string?>() });
        var handler = new RequestHandler(service, new RequestHandlerHooks
        {
            Authorize = (_, _) => Task.FromResult(false),
            ResolveCheckout = (_, _) => Task.FromResult(new JsonObject()),
            OnCheckoutCreated = (_, _) => Task.CompletedTask,
            OnPaid = (_, _) => Task.CompletedTask,
        });
        var passes = 0;
        var router = new OpenReceiveRouter(handler, "/openreceive", _ =>
        {
            Interlocked.Increment(ref passes);
            return Task.FromResult(ReconcilePass.Of("no_pending"));
        });
        return (router, () => passes);
    }

    private static OpenReceiveHttpRequest Post(string path, string body, string contentType = "application/json", string? site = null)
    {
        var bytes = Encoding.UTF8.GetBytes(body);
        return new OpenReceiveHttpRequest
        {
            Method = "POST",
            Path = "/openreceive" + path,
            Header = name => name.ToLowerInvariant() switch
            {
                "content-type" => contentType,
                "sec-fetch-site" => site,
                _ => null,
            },
            Body = new MemoryStream(bytes),
            ContentLength = bytes.Length,
        };
    }

    public static TheoryData<string, string, string, string?, int> Refusals() => new()
    {
        { "/checkouts", "{\"reference\":\"order-1\"}", "application/json", "cross-site", 403 },
        { "/checkouts", "reference=order-1", "application/x-www-form-urlencoded", null, 415 },
        { "/checkouts", "{not json", "application/json", null, 400 },
        { "/checkouts", "{}", "application/json", null, 400 },
        { "/checkouts", "{\"reference\":\"order-1\",\"amount_msats\":1}", "application/json", null, 400 },
        { "/payments/check", "{\"reference\":\"order-1\",\"payment_hash\":\"nothex\"}", "application/json", null, 400 },
        { "/swaps/quote", "{\"reference\":\"order-1\"}", "application/json", null, 400 },
    };

    [Theory]
    [MemberData(nameof(Refusals))]
    public async Task ARequestRefusedOnItsOwnNeverRunsTheReconcilePass(string path, string body, string contentType, string? site, int status)
    {
        var (router, passes) = await RouterAsync();
        var response = await router.HandleAsync(Post(path, body, contentType, site));
        Assert.Equal(status, response.Status);
        Assert.Equal(0, passes());
    }

    [Fact]
    public async Task AWellFormedRequestRunsThePassBeforeTheHostDecides()
    {
        var (router, passes) = await RouterAsync();
        var response = await router.HandleAsync(Post("/checkouts", "{\"reference\":\"order-1\"}"));
        // The authorize hook refuses, but only after the pass ran.
        Assert.Equal(403, response.Status);
        Assert.Equal(1, passes());
    }
}
