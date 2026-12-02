using System.Text.Json.Nodes;
using OpenReceive.Wallet;

namespace OpenReceive.Tests.Kernel;

/// <summary>
/// The production relay client (<see cref="NwcReceiveClient"/> over <see cref="NwcRelayTransport"/>)
/// against an in-memory relay and wallet: what is resent.
/// </summary>
public sealed class NwcRelayClientTests
{
    private static string GetInfo(params string[] methods) =>
        new JsonObject { ["result_type"] = "get_info", ["result"] = new JsonObject { ["methods"] = new JsonArray(methods.Select(m => (JsonNode?)m).ToArray()) } }.ToJsonString();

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
