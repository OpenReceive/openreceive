using System.Text.Json.Nodes;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Support;

namespace OpenReceive.Tests.Engine;

/// <summary>
/// What a wallet scan may conclude from rows it could not read, and what it records for a
/// payment whose settlement hook did not take: absence is never proven past a dropped row
/// that could be ours, and only a delivered settlement is remembered.
/// </summary>
public sealed class ScanSafetyTests
{
    private const long CreatedAt = 1000;
    private const long ExpiresAt = 1600;
    // Long past expiry plus the grace window: a complete scan that does not see the invoice closes it.
    private const long Now = 5000;

    private static readonly string Ours = TestDb.Hash("ours");
    private static readonly string Theirs = TestDb.Hash("someone-else");

    private static JsonObject Settled(string hash) => new()
    {
        ["type"] = "incoming", ["payment_hash"] = hash, ["amount_msats"] = 1000, ["created_at"] = CreatedAt, ["transaction_state"] = "settled", ["settled_at"] = 1200,
    };

    /// <summary>A row the normalizer drops: its amount is not an integer.</summary>
    private static JsonObject Unreadable(string? hash)
    {
        var row = new JsonObject { ["type"] = "incoming", ["amount_msats"] = "a lot", ["created_at"] = CreatedAt };
        if (hash is not null) row["payment_hash"] = hash;
        return row;
    }

    private static Task<Service> ServiceAsync(Func<JsonObject, JsonNode?> list) =>
        Service.CreateAsync(new ScriptedWallet(list), new ServiceOptions { DisablePrices = true, SwapProviders = Array.Empty<ISwapProvider>(), Clock = () => Now });

    /// <summary>One page of rows at offset 0 (both views), then nothing.</summary>
    private static Func<JsonObject, JsonNode?> OnePage(params JsonObject[] rows) =>
        request => ScriptedWallet.Page((Json.Long(request["offset"]) ?? 0) == 0 ? rows : Array.Empty<JsonObject>());

    public static TheoryData<string, string?, string> DroppedRows() => new()
    {
        // A dropped row with no readable hash, or with ours, could be our payment.
        { "no readable hash", null, "pending" },
        { "our hash", "ours", "pending" },
        // One that names another payment is ignored as before.
        { "another hash", "theirs", "expired" },
    };

    [Theory]
    [MemberData(nameof(DroppedRows))]
    public async Task TheGatedPassClosesNothingByAbsencePastADroppedRowThatCouldBeOurs(string label, string? dropped, string status)
    {
        await using var db = await TestDb.CreateAsync("sqlite");
        var repo = db.Repository(() => Now);
        await repo.CommitAttemptAsync("order", Ours, TestDb.Checkout("order", Ours, CreatedAt, ExpiresAt, "wallet"));
        var droppedHash = dropped switch { "ours" => Ours, "theirs" => Theirs, _ => null };
        var service = await ServiceAsync(OnePage(Settled(TestDb.Hash("unrelated")), Unreadable(droppedHash)));
        var reconciler = new Reconciler(service, repo, (e, ct) => repo.MarkPaidOnceAsync(e.PaymentHash, e.PaidAt, e.Details, _ => Task.CompletedTask, ct), OpportunisticReconcileOptions.Disabled, null, () => Now);
        await reconciler.ReconcileAsync();
        Assert.True(status == (await repo.FindByPaymentHashAsync(Ours))!.Status, label);
    }

    [Theory]
    [MemberData(nameof(DroppedRows))]
    public async Task TheOneOffWalkReportsNoAbsencePastADroppedRowThatCouldBeOurs(string label, string? dropped, string status)
    {
        var droppedHash = dropped switch { "ours" => Ours, "theirs" => Theirs, _ => null };
        var service = await ServiceAsync(OnePage(Settled(TestDb.Hash("unrelated")), Unreadable(droppedHash)));
        var checks = await service.ReconcilePaymentsAsync(new[] { (Ours, CreatedAt) });
        Assert.True(status == "expired" ? checks.Count == 1 && Json.String(checks[0]["status"]) == "not_found" : checks.Count == 0, label);
    }

    [Fact]
    public async Task ADroppedRowStillLetsTheScanSettleWhatItRead()
    {
        await using var db = await TestDb.CreateAsync("sqlite");
        var repo = db.Repository(() => Now);
        await repo.CommitAttemptAsync("order", Ours, TestDb.Checkout("order", Ours, CreatedAt, ExpiresAt, "wallet"));
        var service = await ServiceAsync(OnePage(Settled(Ours), Unreadable(null)));
        var reconciler = new Reconciler(service, repo, (e, ct) => repo.MarkPaidOnceAsync(e.PaymentHash, e.PaidAt, e.Details, _ => Task.CompletedTask, ct), OpportunisticReconcileOptions.Disabled, null, () => Now);
        await reconciler.ReconcileAsync();
        Assert.Equal("settled", (await repo.FindByPaymentHashAsync(Ours))!.Status);
    }

    [Fact]
    public async Task ASettlementTheHookDidNotTakeIsDeliveredWhenALaterSliceReadsItAgain()
    {
        var other = TestDb.Hash("still-unseen");
        var service = await ServiceAsync(OnePage(Settled(Ours)));
        var window = ReconcileScan.NewWindow(new[]
        {
            new PendingAttempt(Ours, CreatedAt, "wallet", ExpiresAt),
            new PendingAttempt(other, CreatedAt, "wallet", ExpiresAt),
        }, Now, 60);

        // Slice one reads the page, the hook refuses, and the page cap ends the slice.
        var offered = 0;
        var first = await ReconcileScan.SliceAsync(service, window, 1, Clocks.Monotonic() + 30, _ =>
        {
            offered++;
            return Task.FromResult(false);
        });
        Assert.Equal(1, offered);
        Assert.False(first.Complete);
        Assert.Empty(first.Checks);
        Assert.Null(window["observations"]![Ours]);

        // Slice two re-reads the last page (the overlap) and hands the payment over again.
        var delivered = new List<string>();
        var second = await ReconcileScan.SliceAsync(service, window, 5, Clocks.Monotonic() + 30, check =>
        {
            delivered.Add(Json.String(check["payment_hash"])!);
            return Task.FromResult(true);
        });
        Assert.Equal(new[] { Ours }, delivered);
        Assert.Equal("settled", Json.String(Assert.Single(second.Checks, c => Json.String(c["payment_hash"]) == Ours)["status"]));
        Assert.Equal("settled", Json.String(window["observations"]![Ours]!["status"]));
        // Resumed, the window proves nothing absent: the other attempt is left alone.
        Assert.DoesNotContain(second.Checks, c => Json.String(c["payment_hash"]) == other);
    }

    [Fact]
    public async Task ASliceNeverClosesByAbsenceAnAttemptWhoseSettlementTheHookRefused()
    {
        var service = await ServiceAsync(OnePage(Settled(Ours)));
        var window = ReconcileScan.NewWindow(new[] { new PendingAttempt(Ours, CreatedAt, "wallet", ExpiresAt) }, Now, 60);
        var slice = await ReconcileScan.SliceAsync(service, window, 10, Clocks.Monotonic() + 30, _ => Task.FromResult(false));
        Assert.True(slice.Complete);
        Assert.Empty(slice.Checks);
    }
}
