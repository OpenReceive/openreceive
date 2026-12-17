using System.Text.Json.Nodes;
using OpenReceive.Server;
using OpenReceive.Wallet;

namespace OpenReceive.Tests.Kernel;

/// <summary>
/// The production relay client (<see cref="NwcReceiveClient"/> over <see cref="NwcRelayTransport"/>)
/// against an in-memory relay and wallet: which list proves receive-only, what is resent,
/// and who closes the relay sockets.
/// </summary>
public sealed class NwcRelayClientTests
{
    private const string HubInfoMethods = "pay_invoice multi_pay_invoice make_invoice list_transactions get_info get_balance";

    private static Task<Service> BootAsync(IReceiveNwcClient client) =>
        Service.CreateAsync(client, new ServiceOptions { DisablePrices = true, SwapProviders = Array.Empty<ISwapProvider>(), Environment = new Dictionary<string, string?>() });

    private static string GetInfo(params string[] methods) =>
        new JsonObject { ["result_type"] = "get_info", ["result"] = new JsonObject { ["methods"] = new JsonArray(methods.Select(m => (JsonNode?)m).ToArray()) } }.ToJsonString();

    [Fact]
    public async Task AReceiveOnlyConnectionOnAHubThatAlsoServesSpendAppsBoots()
    {
        // A multi-tenant hub's info event is service-wide and names spend methods; this
        // connection's own get_info grants receive methods only.
        var relay = new FakeRelayWallet { InfoMethods = HubInfoMethods };
        relay.Reply = (method, _) => GetInfo("make_invoice", "list_transactions", "get_info");
        await using var service = await BootAsync(relay.Client());
        Assert.Empty(service.WalletSummary!.SpendMethods);
        Assert.Equal(new[] { "make_invoice", "list_transactions", "get_info" }, service.WalletSummary.Methods);
        Assert.Equal("nip44_v2", service.WalletSummary.Encryption);
    }

    [Fact]
    public async Task AnInfoEventSignedBySomebodyElseIsNotTheWallets()
    {
        // The relay hands back a newer kind 13194 event that the wallet never signed, naming
        // NIP-04 only. Taken as the wallet's, it chose the encryption for every request.
        var relay = new FakeRelayWallet { RelayServesAStrangersInfoEvent = true };
        relay.Reply = (method, _) => GetInfo("make_invoice", "list_transactions", "get_info");
        await using var service = await BootAsync(relay.Client());
        Assert.Equal("nip44_v2", service.WalletSummary!.Encryption);
        Assert.Empty(service.WalletSummary.SpendMethods);
    }

    [Fact]
    public async Task AConnectionWhoseOwnGetInfoGrantsSpendingIsStillRefused()
    {
        var relay = new FakeRelayWallet { InfoMethods = "make_invoice list_transactions get_info" };
        relay.Reply = (method, _) => GetInfo("make_invoice", "list_transactions", "pay_invoice");
        var refused = await Assert.ThrowsAsync<SpendCapableWalletException>(() => BootAsync(relay.Client()));
        Assert.Contains("pay_invoice", refused.Message);
    }

    [Fact]
    public async Task WithoutGetInfoTheInfoEventStandsInAndStillFailsClosed()
    {
        // The default reply refuses everything but get_info; make get_info fail too.
        var relay = new FakeRelayWallet { InfoMethods = HubInfoMethods };
        relay.Reply = (method, _) => new JsonObject { ["result_type"] = method, ["error"] = new JsonObject { ["code"] = "NOT_IMPLEMENTED", ["message"] = "no get_info" } }.ToJsonString();
        await Assert.ThrowsAsync<SpendCapableWalletException>(() => BootAsync(relay.Client()));
    }

    [Fact]
    public async Task AnUnreadableMakeInvoiceReplyIsAFailedRequestAndIsNotResent()
    {
        var relay = new FakeRelayWallet();
        relay.Reply = (method, _) => method == "get_info" ? GetInfo("make_invoice", "list_transactions") : "{\"result_type\": \"make_invoice\", \"result\": ";
        await using var client = relay.Client();
        var error = await Assert.ThrowsAsync<NwcTransportException>(() => client.MakeInvoiceAsync(new JsonObject { ["amount"] = 21_000 }));
        Assert.False(error.DecryptFailed);
        Assert.Equal(1, relay.Requests("make_invoice"));
    }

    [Fact]
    public async Task AReplyThatCannotBeDecryptedIsRetriedOnceAfterRenegotiation()
    {
        var relay = new FakeRelayWallet { EncryptWithWrongKey = true };
        await using var client = relay.Client();
        var error = await Assert.ThrowsAsync<NwcTransportException>(() => client.ListTransactionsAsync(new JsonObject()));
        Assert.True(error.DecryptFailed);
        Assert.Equal(2, relay.Requests("list_transactions"));
    }
}
