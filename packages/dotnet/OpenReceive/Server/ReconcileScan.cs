using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using OpenReceive.Nwc;
using OpenReceive.Storage;
using OpenReceive.Support;

namespace OpenReceive.Server;

/// <summary>
/// Terminal-transition decisions for one non-settled reconciliation result
/// (spec/test-vectors/attempt-reconciliation.json): closure of an unpaid attempt requires a
/// successful wallet scan observed at or after expiry plus the grace window — a local clock
/// alone never closes a row.
/// </summary>
public static class Reconciliation
{
    /// <summary>Seconds past an attempt's expiry during which reconciliation still scans for a settlement. A constant, never an environment variable.</summary>
    public const int ExpiryGraceSeconds = Generated.OpenReceiveTables.AttemptExpiryGraceSeconds;

    /// <summary>(status, reason) to persist, or null to keep the attempt pending. Settled results never reach this decision.</summary>
    public static (string Status, string Reason)? Transition(long expiresAt, string status, long observedAt, string? transactionState = null)
    {
        switch (status)
        {
            case "failed":
                return ("failed", "wallet_reported_failed");
            case "expired":
                return ("expired", "wallet_reported_expired");
            case "not_found":
            case "pending":
                if (observedAt < expiresAt + ExpiryGraceSeconds) return null;
                if (status == "not_found") return ("expired", "not_found_after_expiry");
                // attention requires the wallet's EXPLICIT claim that the transaction is still in flight long after expiry.
                if (transactionState is "pending" or "accepted") return ("attention", "unsettled_after_expiry");
                // A state-less record is indistinguishable from an ordinary abandoned invoice.
                return ("expired", "no_finality_after_expiry");
            default:
                throw new ArgumentException($"unexpected reconciliation status: {status}");
        }
    }
}

/// <summary>What one bounded slice of a reconciliation window found.</summary>
public sealed record ScanSlice(IReadOnlyList<JsonObject> Checks, bool Complete, bool Stalled);

/// <summary>
/// Durable bounded wallet slices over a JSON window (the PHP ReconcileScan twin). The window
/// document is stored in the shared gate row, so its keys match every other engine's.
/// Checkpoints never contain wallet payloads or credentials.
/// </summary>
public static class ReconcileScan
{
    public static JsonObject NewWindow(IReadOnlyList<PendingAttempt> attempts, long now, long overlap)
    {
        if (attempts.Count == 0) throw new ArgumentException("A reconciliation window requires pending attempts.");
        // Wallet-timed attempts start the walk at their own creation times; one host-clock attempt makes it the whole history.
        var trusted = attempts.All(a => a.CreatedAtSource == "wallet");
        var timestamps = attempts.Select(a => a.CreatedAt).ToArray();
        return new JsonObject
        {
            ["attempts"] = new JsonArray(attempts.Select(a => (JsonNode?)a.ToJson()).ToArray()),
            ["from"] = trusted ? Math.Max(0, timestamps.Min() - overlap) : 0,
            ["until"] = Until(attempts),
            ["view"] = "default",
            ["offset"] = 0,
            ["anchor_offset"] = null,
            ["fingerprint"] = null,
            ["started_at"] = now,
            ["absence_safe"] = true,
            ["observations"] = new JsonObject(),
        };
    }

    /// <summary>
    /// Where a window ends, from its attempts alone. A wallet-timed window ends where its last
    /// attempt may be closed: the wallet's own expiry plus the grace. A wallet may list a paid
    /// invoice by the time it was paid, not the time it was made (Alby Hub applies
    /// <c>from</c>/<c>until</c> to the row's last update), and the engine promises nothing for a
    /// payment that lands after the attempt may be closed. An end 60 seconds after creation
    /// left out every later payment (issue #210). A host-timed attempt, or one without an
    /// expiry, leaves the window open-ended.
    /// </summary>
    public static long? Until(IReadOnlyList<PendingAttempt> attempts)
    {
        // An attempt read back from a saved window without its expiry carries 0.
        if (attempts.Count == 0 || attempts.Any(a => a.CreatedAtSource != "wallet" || a.ExpiresAt <= 0)) return null;
        return attempts.Max(a => a.ExpiresAt) + Reconciliation.ExpiryGraceSeconds;
    }

    public static IReadOnlyList<PendingAttempt> Attempts(JsonObject window) =>
        (window["attempts"] as JsonArray ?? new JsonArray()).Select(PendingAttempt.FromJson).ToList();

    public static async Task<ScanSlice> SliceAsync(Service service, JsonObject window, int maxPages, double deadline, Func<JsonObject, Task<bool>>? onPositive, CancellationToken cancellationToken = default)
    {
        var attempts = Attempts(window);
        // The end is never read from a saved window: one queued by 0.6.9 or earlier still
        // carries the end 60 seconds after creation.
        window["until"] = Until(attempts);
        var results = new OrderedDictionary<string, JsonObject>(StringComparer.Ordinal);
        var expected = attempts.Select(a => a.PaymentHash).ToHashSet(StringComparer.Ordinal);
        var observations = window["observations"] as JsonObject;
        if (observations is null)
        {
            observations = new JsonObject();
            window["observations"] = observations;
        }
        var used = 0;
        var undelivered = new HashSet<string>(StringComparer.Ordinal);
        var resumed = Offset(window) > 0 || View(window) != "default";
        // Offset membership can move between passes. Stable boundaries alone cannot prove that
        // unseen earlier entries did not change.
        if (resumed) window["absence_safe"] = false;
        int? anchor = resumed ? (int?)Json.Long(window["anchor_offset"]) : null;
        var previous = Json.String(window["fingerprint"]);
        var replayingAnchor = anchor is not null;
        // The last answered page was the overlap re-read: a slice that ends here spends the
        // overlap, so the next slice reads the unseen page first.
        var overlapOnly = false;
        while (used < maxPages && Clocks.Monotonic() < deadline)
        {
            var offset = replayingAnchor ? anchor!.Value : Offset(window);
            var request = new ListTransactionsRequest
            {
                Type = "incoming",
                Limit = Service.PageLimit,
                Offset = offset,
                From = Json.Long(window["from"]) ?? 0,
                Until = Json.Long(window["until"]),
                Unpaid = View(window) == "inclusive" ? true : null,
            };
            ListTransactionsResult page;
            using (var cut = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
            {
                cut.CancelAfter(TimeSpan.FromSeconds(Math.Max(0.001, deadline - Clocks.Monotonic())));
                try
                {
                    page = await service.ReconciliationPageAsync(request, cut.Token).ConfigureAwait(false);
                }
                catch (Exception e) when ((e is WalletFailureException or OperationCanceledException) && !cancellationToken.IsCancellationRequested)
                {
                    // The page in flight was cut at the slice deadline. That ends the slice like a
                    // page answered late: the completed pages keep their progress. A cut FIRST page
                    // made no progress and still fails the pass, so a silent wallet stays visible.
                    var cutAtDeadline = cut.IsCancellationRequested || Clocks.Monotonic() >= deadline;
                    if (!cutAtDeadline || used == 0) throw;
                    return Continued(window, results, overlapOnly);
                }
            }
            if (Clocks.Monotonic() >= deadline) return Continued(window, results, overlapOnly);
            used++;
            overlapOnly = false;
            var rows = page.Transactions;
            var physical = rows.Count + page.SkippedRows;
            var fingerprint = Fingerprint(rows);
            // A row the normalizer dropped may be one of ours, unless it still names another
            // payment: this walk can then no longer prove any attempt absent. It may still
            // settle what it read.
            if (page.SkippedRowsMayHide(expected)) window["absence_safe"] = false;
            foreach (var row in rows)
            {
                var hash = row.PaymentHash;
                if (hash is null || !expected.Contains(hash) || row.Type is not (null or "incoming")) continue;
                var status = Nwc.Settlement.Classify(row).Status;
                // A settlement is offered once per slice: delivered, or refused until a later slice.
                if (Json.String(observations[hash]?["status"]) == "settled" || undelivered.Contains(hash)) continue;
                var checkedResult = status is "settled" or "expired" or "failed" ? service.PaymentResult(hash, row) : null;
                // Commit a payment while this page is available. Only a DELIVERED settlement is
                // recorded: one the hook skipped or failed leaves no observation, so a later
                // slice that reads this row delivers it again, and this one never closes it by absence.
                if (status == "settled" && onPositive is not null && !await onPositive(checkedResult!).ConfigureAwait(false))
                {
                    observations.Remove(hash);
                    undelivered.Add(hash);
                    continue;
                }
                observations[hash] = new JsonObject { ["status"] = status, ["transaction_state"] = row.TransactionState };
                // A wallet-reported failure or expiry closes nothing until this scan completes.
                if (checkedResult is not null) results[hash] = checkedResult;
            }
            if (replayingAnchor)
            {
                replayingAnchor = false;
                window["offset"] = offset + physical;
                previous = fingerprint;
                if (physical > 0)
                {
                    window["anchor_offset"] = offset;
                    window["fingerprint"] = fingerprint;
                    overlapOnly = true;
                    continue;
                }
            }
            if (physical == 0)
            {
                if (View(window) == "default")
                {
                    window["view"] = "inclusive";
                    window["offset"] = 0;
                    window["anchor_offset"] = null;
                    window["fingerprint"] = null;
                    previous = null;
                    continue;
                }
                return Complete(window, expected, observations, results, undelivered);
            }
            if (fingerprint == previous) return new ScanSlice(results.Values.ToList(), false, true);
            window["anchor_offset"] = offset;
            window["fingerprint"] = fingerprint;
            window["offset"] = offset + physical;
            previous = fingerprint;
            // Every expected hash has been seen, pending ones too: a wallet lists each invoice
            // once, so later pages cannot change what this walk found.
            if (expected.All(h => observations.ContainsKey(h))) return Complete(window, expected, observations, results, undelivered);
        }
        return Continued(window, results, overlapOnly);
    }

    /// <summary>A fresh sweep certifies, from its start, every expected hash it saw pending or did not see at all.</summary>
    private static ScanSlice Complete(JsonObject window, IReadOnlySet<string> expected, JsonObject observations, OrderedDictionary<string, JsonObject> results, IReadOnlySet<string> undelivered)
    {
        if (Json.Bool(window["absence_safe"]) != false)
        {
            foreach (var hash in expected)
            {
                var observation = observations[hash] as JsonObject;
                var observed = Json.String(observation?["status"]);
                if (results.ContainsKey(hash) || undelivered.Contains(hash) || observed is "settled" or "expired" or "failed") continue;
                var checkedResult = new JsonObject
                {
                    ["payment_hash"] = hash,
                    ["status"] = observed ?? "not_found",
                    ["_coverage_started_at"] = Json.Long(window["started_at"]),
                };
                if (observation is not null)
                {
                    // The contract's PaymentDetails: observed_at is required, a whole number.
                    var transaction = new JsonObject { ["payment_hash"] = hash };
                    if (observation["transaction_state"] is { } state) transaction["transaction_state"] = state.DeepClone();
                    checkedResult["details"] = new JsonObject { ["observed_at"] = Json.Long(window["started_at"]), ["transaction"] = transaction };
                }
                results[hash] = checkedResult;
            }
        }
        return new ScanSlice(results.Values.ToList(), true, false);
    }

    private static ScanSlice Continued(JsonObject window, OrderedDictionary<string, JsonObject> results, bool overlapOnly)
    {
        if (overlapOnly) window["anchor_offset"] = null;
        return new ScanSlice(results.Values.ToList(), false, false);
    }

    private static int Offset(JsonObject window) => (int)(Json.Long(window["offset"]) ?? 0);

    private static string View(JsonObject window) => Json.String(window["view"]) ?? "default";

    private static string Fingerprint(IReadOnlyList<NwcTransaction> rows)
    {
        var hashes = new JsonArray(rows.Where(r => r.PaymentHash is not null).Select(r => (JsonNode?)JsonValue.Create(r.PaymentHash)).ToArray());
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(Json.Encode(hashes))));
    }
}
