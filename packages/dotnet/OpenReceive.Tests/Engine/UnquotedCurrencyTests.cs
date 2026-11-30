using System.Text.Json.Nodes;
using OpenReceive.Rates;
using OpenReceive.Server;
using OpenReceive.Swaps;
using OpenReceive.Testing;

namespace OpenReceive.Tests.Engine;

/// <summary>A currency the live feeds never quote is a 400 that names it; a quoted one stays an outage.</summary>
public sealed class UnquotedCurrencyTests
{
    private const string Message = "The price feeds do not quote KES, so OpenReceive cannot price an amount in it. Supported currencies: https://openreceive.org/guides/currencies";

    private static Task<Service> CreateAsync() => Service.CreateAsync(new FakeWallet(() => 1000), new ServiceOptions
    {
        PriceProvider = new StaticPriceProvider(),
        SwapProviders = Array.Empty<ISwapProvider>(),
        PriceCurrencies = new[] { "USD", "EUR", "KES" },
        Clock = () => 1000,
    });

    private static JsonObject Order(string reference, string currency, string value) =>
        new() { ["reference"] = reference, ["amount"] = new JsonObject { ["currency"] = currency, ["value"] = value } };

    [Fact]
    public async Task AnAmountInACurrencyTheFeedsNeverQuoteIsA400ThatNamesIt()
    {
        var service = await CreateAsync();
        var error = await Assert.ThrowsAnyAsync<OpenReceiveHttpException>(() => service.CreateCheckoutAsync(Order("order-kes", "KES", "500")));
        Assert.Equal((400, "INVALID_REQUEST", Message), (error.Status, error.Code, error.Message));
        var listed = await Assert.ThrowsAnyAsync<OpenReceiveHttpException>(() => service.ListRatesAsync(new[] { "KES" }));
        Assert.Equal(400, listed.Status);
    }

    [Fact]
    public async Task ACurrencyTheFeedsQuoteStillReadsAsAnOutage()
    {
        var service = await CreateAsync();
        var error = await Assert.ThrowsAnyAsync<OpenReceiveHttpException>(() => service.CreateCheckoutAsync(Order("order-eur", "EUR", "50")));
        Assert.Equal(503, error.Status);
        Assert.True(error.Retryable);
    }
}
