using System.Text.Json.Nodes;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Support;
using OpenReceive.Wallet;

namespace OpenReceive.Tests.Live;

/// <summary>
/// The relay client against the OpenReceive testkit NWC service (the only wallet these tests
/// may use): receive-only preflight, a real make_invoice over the relay, a settlement through
/// the testkit's control API, and the gated reconcile pass that records it. Runs only when
/// OPENRECEIVE_TESTKIT_NWC_URL names the testkit's control API (e.g. http://127.0.0.1:17890);
/// the connection code it hands out is never printed.
/// </summary>
public sealed class TestkitRelayTests
{
    private static string? ControlUrl => Environment.GetEnvironmentVariable("OPENRECEIVE_TESTKIT_NWC_URL")?.TrimEnd('/');

    [Fact]
    public async Task AnInvoiceMintedOverTheRelaySettlesThroughTheGatedPass()
    {
        Assert.SkipWhen(string.IsNullOrEmpty(ControlUrl), "set OPENRECEIVE_TESTKIT_NWC_URL to the testkit NWC control API to run the live relay check");
        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(20) };
        var code = (await http.GetStringAsync($"{ControlUrl}/uri")).Trim();
        await using var client = NwcReceiveClient.Connect(code);
        Assert.DoesNotContain(client.Connection.Secret, client.ToString());
        var service = await Service.CreateAsync(client, new ServiceOptions { DisablePrices = true, SwapProviders = Array.Empty<ISwapProvider>() });
        Assert.True(service.WalletSummary!.ReceiveCheckoutReady);
        Assert.Empty(service.WalletSummary.SpendMethods);

        var checkout = await service.CreateCheckoutAsync(new JsonObject
        {
            ["reference"] = "dotnet-live-" + Guid.NewGuid().ToString("N")[..8],
            ["amount"] = new JsonObject { ["sats"] = 21 },
            ["memo"] = "OpenReceive .NET live check",
        });
        var hash = Json.String(checkout["payment_hash"])!;
        Assert.StartsWith("ln", Json.String(checkout["bolt11"]));
        Assert.Equal(21_000, Json.Long(checkout["amount_msats"]));

        await using var db = await TestDb.CreateAsync("sqlite");
        var repo = db.Repository();
        await repo.CommitAttemptAsync(Json.String(checkout["reference"])!, hash, checkout);
        var paid = new List<string>();
        var reconciler = new Reconciler(service, repo, (e, ct) => repo.MarkPaidOnceAsync(e.PaymentHash, e.PaidAt, e.Details, s =>
        {
            paid.Add(s.PaymentHash);
            return Task.CompletedTask;
        }, ct));
        Assert.Equal("pending", (await repo.FindByPaymentHashAsync(hash))!.Status);

        using (var settle = await http.PostAsync($"{ControlUrl}/settle/{hash}", null)) settle.EnsureSuccessStatusCode();
        for (var attempt = 0; attempt < 10 && paid.Count == 0; attempt++)
        {
            await reconciler.GatedReconcileAsync(now: Clocks.System() + attempt * 15);
            if (paid.Count == 0) await Task.Delay(1000);
        }
        Assert.Equal(new[] { hash }, paid);
        Assert.Equal("settled", (await repo.FindByPaymentHashAsync(hash))!.Status);
    }
}
