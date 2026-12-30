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
    public async Task AnInfoEventThatNamesTheWalletButIsNotSignedByItIsNotTheWallets()
    {
        // The same newer event, this time with the wallet's own pubkey as its author and a
        // signature by another key. A relay can make that up for any wallet.
        var relay = new FakeRelayWallet { RelayServesAnInfoEventForgedInTheWalletsName = true };
        relay.Reply = (method, _) => GetInfo("make_invoice", "list_transactions", "get_info");
        await using var service = await BootAsync(relay.Client());
        Assert.Equal("nip44_v2", service.WalletSummary!.Encryption);
        Assert.Empty(service.WalletSummary.SpendMethods);
    }

    private static string Minted(string invoice) =>
        new JsonObject { ["result_type"] = "make_invoice", ["result"] = new JsonObject { ["invoice"] = invoice, ["amount"] = 21_000 } }.ToJsonString();

    /// <summary>
    /// The relays are not trusted: a wallet event is read only once its id and its signature
    /// by the wallet pubkey check out, and the signed e tag ties a reply to its request. Each
    /// forged event here carries content encrypted as the wallet encrypts (an older reply of
    /// the wallet's own, replayed), so nothing but those checks keeps it from the caller.
    /// </summary>
    [Theory]
    [InlineData(FakeRelayWallet.Forgery.SignedByAnotherKey)]
    [InlineData(FakeRelayWallet.Forgery.IdDoesNotMatchContent)]
    [InlineData(FakeRelayWallet.Forgery.AnswersAnotherRequest)]
    public async Task AReplyTheWalletDidNotSignForThisRequestIsNotRead(FakeRelayWallet.Forgery forgery)
    {
        var relay = new FakeRelayWallet { ForgedReplyFirst = forgery, ForgedReply = _ => Minted("lnbc-forged") };
        relay.Reply = (method, _) => method == "get_info" ? GetInfo("make_invoice", "list_transactions") : Minted("lnbc-the-wallets-own");

        // The forged event comes first; the wallet's own reply is the one that is read.
        await using (var client = relay.Client())
        {
            var minted = await client.MakeInvoiceAsync(new JsonObject { ["amount"] = 21_000 });
            Assert.Equal("lnbc-the-wallets-own", minted!["invoice"]!.GetValue<string>());
        }

        // With nothing else to read, the forged event is still not a reply: the call times
        // out as unanswered, and is neither decrypted nor sent again.
        relay.WithholdTheWalletsReply = true;
        await using (var client = relay.Client(TimeSpan.FromMilliseconds(400)))
        {
            var error = await Assert.ThrowsAsync<NwcTransportException>(() => client.MakeInvoiceAsync(new JsonObject { ["amount"] = 21_000 }));
            Assert.Contains("timed out", error.Message);
            Assert.False(error.DecryptFailed);
        }
        Assert.Equal(2, relay.Requests("make_invoice"));
    }

    /// <summary>The scripted wallet refuses what a strict wallet refuses, before any method runs.</summary>
    [Theory]
    [InlineData("""{"method":"get_info","params":null}""")]
    [InlineData("""{"method":"get_info"}""")]
    [InlineData("""{"method":"get_info","params":[]}""")]
    [InlineData("""{"method":"make_invoice","params":[21000]}""")]
    [InlineData("""{"method":"list_transactions","params":"x"}""")]
    public void TheScriptedWalletRefusesARequestWhoseParamsIsNotAJsonObject(string request)
    {
        var ran = 0;
        var relay = new FakeRelayWallet { Reply = (_, _) => { ran++; return "{}"; } };
        var reply = JsonNode.Parse(relay.Answer(JsonNode.Parse(request)!.AsObject()))!;
        Assert.Equal("error", reply["result_type"]!.GetValue<string>());
        Assert.Equal("INVALID_REQUEST", reply["error"]!["code"]!.GetValue<string>());
        Assert.Equal(0, ran);
        Assert.Equal("{}", relay.Answer(JsonNode.Parse("""{"method":"get_info","params":{}}""")!.AsObject()));
        Assert.Equal(1, ran);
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
    public async Task AGetInfoRefusedForAnyOtherReasonFailsTheWalletCheck()
    {
        // Only a wallet that has no get_info lets the info event stand in for it. A wallet that
        // has one and refuses this connection has said the connection does not work.
        foreach (var code in new[] { "UNAUTHORIZED", "RESTRICTED", "INTERNAL", "RATE_LIMITED" })
        {
            var relay = new FakeRelayWallet { InfoMethods = "make_invoice list_transactions get_info" };
            relay.Reply = (method, _) => new JsonObject { ["result_type"] = method, ["error"] = new JsonObject { ["code"] = code, ["message"] = "refused" } }.ToJsonString();
            await Assert.ThrowsAsync<WalletPreflightException>(() => BootAsync(relay.Client()));
            Assert.Equal(1, relay.Requests("get_info"));
        }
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

    /// <summary>
    /// A reply that is neither a result nor an error is not an empty history. Read as an empty
    /// page, such a reply at expiry plus grace would close unpaid attempts the wallet never said
    /// anything about.
    /// </summary>
    [Theory]
    [InlineData("""{"result_type":"list_transactions"}""")]
    [InlineData("""{"result_type":"list_transactions","result":null,"error":null}""")]
    public async Task AListTransactionsReplyWithNoResultFailsTheScanAndIsNotAnEmptyPage(string reply)
    {
        var relay = new FakeRelayWallet();
        relay.Reply = (method, _) => method == "get_info" ? GetInfo("make_invoice", "list_transactions") : reply;
        await using var client = relay.Client();
        var error = await Assert.ThrowsAsync<NwcTransportException>(() => client.ListTransactionsAsync(new JsonObject { ["limit"] = 20 }));
        Assert.Contains("no result", error.Message);
        Assert.False(error.DecryptFailed);
        Assert.Equal(1, relay.Requests("list_transactions"));

        // An empty page the wallet did send is still an empty page.
        relay.Reply = (method, _) => """{"result_type":"list_transactions","result":{"transactions":[]}}""";
        Assert.Empty(NwcNormalize.ListTransactions(await client.ListTransactionsAsync(new JsonObject { ["limit"] = 20 })).Transactions);
    }

    /// <summary>
    /// Relays and wallets write a public key in lowercase. A code that spells the wallet's key
    /// in capitals names the same wallet, and its events are read as that wallet's.
    /// </summary>
    [Fact]
    public async Task ACodeThatSpellsTheWalletKeyInCapitalsIsTheSameWallet()
    {
        var relay = new FakeRelayWallet { UppercaseWalletKeyInTheCode = true };
        Assert.Equal(relay.WalletPubkey, relay.Uri.WalletPubkey);
        Assert.DoesNotContain(relay.WalletPubkey.ToUpperInvariant(), relay.Uri.Redacted);
        relay.Reply = (method, _) => GetInfo("make_invoice", "list_transactions", "get_info");
        await using var service = await BootAsync(relay.Client());
        Assert.Equal(relay.WalletPubkey, service.WalletSummary!.WalletPubkey);
        Assert.Equal(new[] { relay.WalletPubkey }, relay.InfoFilterAuthors);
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
