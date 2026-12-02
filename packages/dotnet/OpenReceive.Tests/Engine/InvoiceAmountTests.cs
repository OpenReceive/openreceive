using System.Text.Json.Nodes;
using OpenReceive.Rates;
using OpenReceive.Server;
using OpenReceive.Swaps;
using OpenReceive.Testing;
using OpenReceive.Wallet;

namespace OpenReceive.Tests.Engine;

/// <summary>The order is bound to the invoice's payment hash, so the invoice must be for the order's amount.</summary>
public sealed class InvoiceAmountTests
{
    /// <summary>A wallet whose invoices are for <paramref name="mintedMsats"/> whatever was asked.</summary>
    private sealed class MintingWallet(long? mintedMsats) : IReceiveNwcClient
    {
        private readonly FakeWallet _inner = new(() => 1000);

        public Task<JsonObject> PreflightAsync(CancellationToken cancellationToken = default) => _inner.PreflightAsync(cancellationToken);

        public async Task<JsonNode?> MakeInvoiceAsync(JsonObject parameters, CancellationToken cancellationToken = default)
        {
            var invoice = (await _inner.MakeInvoiceAsync(parameters, cancellationToken).ConfigureAwait(false))!.AsObject();
            if (mintedMsats is { } minted) invoice["amount_msats"] = minted;
            return invoice;
        }

        public Task<JsonNode?> ListTransactionsAsync(JsonObject parameters, CancellationToken cancellationToken = default) => _inner.ListTransactionsAsync(parameters, cancellationToken);

        public Task SubscribeNotificationsAsync(Func<JsonObject, Task> handler, CancellationToken cancellationToken = default) => _inner.SubscribeNotificationsAsync(handler, cancellationToken);
    }

    private static async Task<JsonObject> CheckoutAsync(long? mintedMsats)
    {
        var service = await Service.CreateAsync(new MintingWallet(mintedMsats), new ServiceOptions
        {
            PriceProvider = new StaticPriceProvider(),
            SwapProviders = Array.Empty<ISwapProvider>(),
            Clock = () => 1000,
        });
        return await service.CreateCheckoutAsync(new JsonObject { ["reference"] = "order-1", ["amount"] = new JsonObject { ["sats"] = 10_000 } });
    }

    [Fact]
    public async Task AnInvoiceForTheRequestedAmountIsUsed()
    {
        var checkout = await CheckoutAsync(null);
        Assert.Equal(10_000_000, checkout["amount_msats"]!.GetValue<long>());
    }

    [Theory]
    [InlineData(1_000L)]
    [InlineData(9_999_000L)]
    [InlineData(10_001_000L)]
    public async Task AnInvoiceForAnyOtherAmountIsRefused(long minted)
    {
        var error = await Assert.ThrowsAsync<WalletContractException>(() => CheckoutAsync(minted));
        Assert.Equal((502, "UNSUPPORTED_METHOD", "Error with the backing NWC wallet: it returned an invoice for a different amount."), (error.Status, error.Code, error.Message));
    }
}
