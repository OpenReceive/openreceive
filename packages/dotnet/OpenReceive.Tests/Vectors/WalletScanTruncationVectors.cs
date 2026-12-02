using System.Text.Json.Nodes;

namespace OpenReceive.Tests.Vectors;

/// <summary>
/// spec/test-vectors/wallet-scan-truncation.json against <see cref="WalletScan.ReconcileAsync"/>.
/// The scripted wallet serves <c>pages</c> (or <c>unpaid_pages</c> for unpaid requests) by
/// offset / page_limit; an <c>ignores_offset</c> wallet serves page 0 for every offset. Filler
/// rows expand to settled incoming rows whose hash is 56 'f' + 8-digit page*10000+index.
/// </summary>
public sealed class WalletScanTruncationVectors
{
    private const string File = "wallet-scan-truncation.json";

    public static TheoryData<string> Names => VectorJson.Names(File);

    [Fact]
    public void PageLimitIsTheKernelPageLimit()
    {
        Assert.Equal(OpenReceiveTables.TransactionPageLimit, TestVectors.Load(File)["page_limit"]!.GetValue<int>());
    }

    [Theory]
    [MemberData(nameof(Names))]
    public async Task Case(string name)
    {
        var c = VectorJson.Case(File, name);
        var wallet = c["wallet"]!.AsObject();
        var pages = Expand(wallet["pages"] as JsonArray);
        var unpaidPages = Expand(wallet["unpaid_pages"] as JsonArray);
        var ignoresOffset = wallet["ignores_offset"]?.GetValue<bool>() ?? false;
        var clock = c["clock"]!.GetValue<long>();
        var maxPages = c["max_pages"]?.GetValue<int>();

        var attempts = c["attempts"]!.AsArray()
            .Select(a => new ReconcileAttempt(a!["payment_hash"]!.GetValue<string>(), a["created_at"]!.GetValue<long>()))
            .ToArray();

        Task<ListTransactionsResult> List(ListTransactionsRequest request, CancellationToken ct)
        {
            var source = request.Unpaid == true ? unpaidPages : pages;
            var index = 0;
            if (!ignoresOffset)
            {
                var offset = request.Offset ?? 0;
                var physical = 0;
                while (index < source.Count && physical < offset)
                {
                    physical += source[index].Transactions.Count + source[index].SkippedRows;
                    index++;
                }
            }
            return Task.FromResult(index < source.Count ? source[index] : new ListTransactionsResult { Transactions = Array.Empty<NwcTransaction>() });
        }

        var results = await WalletScan.ReconcileAsync(List, attempts, () => clock, maxPages);

        var expected = c["expected"]!;
        var expectedResults = expected["results"]!.AsArray()
            .Select(r => (r!["payment_hash"]!.GetValue<string>(), r["status"]!.GetValue<string>()))
            .ToArray();
        Assert.Equal(expectedResults, results.Select(r => (r.PaymentHash, r.Status)).ToArray());

        var reported = results.Select(r => r.PaymentHash).ToHashSet();
        var omitted = attempts.Select(a => a.PaymentHash).Where(h => !reported.Contains(h)).ToArray();
        Assert.Equal(VectorJson.Strings(expected["omitted"]), omitted);
    }

    private static List<ListTransactionsResult> Expand(JsonArray? pages)
    {
        var expanded = new List<ListTransactionsResult>();
        if (pages is null) return expanded;
        for (var pageNumber = 0; pageNumber < pages.Count; pageNumber += 1)
        {
            var page = pages[pageNumber]!.AsObject();
            // The raw page the wallet sent: its rows, the filler, then the unusable and skipped
            // rows. The real normalizer drops what it cannot read and keeps each dropped row's
            // readable hash, as the engine's own list_transactions path does.
            var raw = new JsonArray();
            foreach (var row in page["rows"] as JsonArray ?? new JsonArray()) raw.Add(row!.DeepClone());
            var filler = page["filler_rows"]?.GetValue<int>() ?? 0;
            for (var index = 0; index < filler; index += 1)
            {
                raw.Add(new JsonObject
                {
                    ["type"] = "incoming",
                    ["payment_hash"] = new string('f', 56) + (pageNumber * 10000 + index).ToString("D8"),
                    ["amount_msats"] = 1000,
                    ["transaction_state"] = "settled",
                    ["created_at"] = 1000,
                    ["settled_at"] = 1001,
                });
            }
            var unusable = page["unusable_rows"]?.GetValue<int>() ?? 0;
            for (var index = 0; index < unusable; index += 1)
            {
                raw.Add(new JsonObject { ["type"] = "incoming", ["payment_hash"] = "not-a-hash", ["amount_msats"] = 1000, ["created_at"] = 1000 });
            }
            foreach (var row in page["skipped_rows"] as JsonArray ?? new JsonArray()) raw.Add(row!.DeepClone());
            expanded.Add(NwcNormalize.ListTransactions(new JsonObject { ["transactions"] = raw }));
        }
        return expanded;
    }
}
