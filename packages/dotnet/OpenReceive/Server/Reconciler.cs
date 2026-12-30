using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging;
using OpenReceive.Nwc;
using OpenReceive.Storage;
using OpenReceive.Support;

namespace OpenReceive.Server;

/// <summary>A wallet-observed settlement handed to the settlement hook.</summary>
public sealed record SettlementEvent(string PaymentHash, long PaidAt, JsonObject? Details);

/// <summary>The result of one gated reconcile pass: <c>ran</c>, <c>no_pending</c>, <c>gate_busy</c>, <c>scan_failed</c> or <c>disabled</c>, plus the per-hash checks it recorded.</summary>
public sealed record ReconcilePass(string Reason, IReadOnlyList<JsonObject> Checks)
{
    public static ReconcilePass Of(string reason) => new(reason, Array.Empty<JsonObject>());
}

/// <summary>Request-path settlement discovery: on by default; <see cref="MinIntervalSeconds"/> raises the gate floor.</summary>
public sealed record OpportunisticReconcileOptions(bool Enabled = true, int? MinIntervalSeconds = null)
{
    public static readonly OpportunisticReconcileOptions Default = new();
    public static readonly OpportunisticReconcileOptions Disabled = new(false);
}

/// <summary>
/// The reconcile pass over the engine-owned ledger and the durable gate in front of it (the
/// PHP Reconciler / Rails reconcile.rb twin). Attempt closure only ever happens from a
/// successful wallet scan observed at or after expiry plus the grace constant. A wallet
/// failure leaves every row pending; a hash absent from a truncated pass stays untouched.
/// </summary>
public sealed class Reconciler
{
    /// <summary>Floor for the durable gate interval, stretched by invoice age (3 s under 2 min old, 6 s under 5 min, else 12 s).</summary>
    public const int MinReconcileIntervalSeconds = 3;
    /// <summary>Wall-clock bound on an awaited request-path pass, a deadline checked between page fetches.</summary>
    public const double ReconcileScanTimeoutSeconds = 9;
    public const int ReconcileScanMaxPages = 50;
    /// <summary>How long one process waits before it tries a failed one-time repair again.</summary>
    public const int AbsenceRepairRetrySeconds = 60;
    /// <summary>Cap on the notifications worker's resubscribe backoff.</summary>
    public const int NotificationsMaxBackoffSeconds = 60;

    private readonly Service _service;
    private readonly IPaymentRepository _repository;
    private readonly Func<SettlementEvent, CancellationToken, Task> _settle;
    private readonly OpportunisticReconcileOptions _opportunistic;
    private readonly ILogger? _logger;
    private readonly Func<long> _clock;
    private readonly double _scanTimeoutSeconds;
    /// <summary>Set once this process has seen the repository's one-time repair done.</summary>
    private volatile bool _absenceRepairDone;
    /// <summary>After a failed repair, the time before which this process does not try it again.</summary>
    private long _absenceRepairRetryAt;
    /// <summary>1 while one pass of this process runs the repair; a pass that arrives meanwhile goes on without it.</summary>
    private int _absenceRepairRunning;

    public Reconciler(
        Service service,
        IPaymentRepository repository,
        Func<SettlementEvent, CancellationToken, Task> settle,
        OpportunisticReconcileOptions? opportunistic = null,
        ILogger? logger = null,
        Func<long>? clock = null,
        double scanTimeoutSeconds = ReconcileScanTimeoutSeconds)
    {
        _service = service;
        _repository = repository;
        _settle = settle;
        _opportunistic = opportunistic ?? OpportunisticReconcileOptions.Default;
        _logger = logger;
        _clock = clock ?? service.Clock;
        _scanTimeoutSeconds = scanTimeoutSeconds;
    }

    /// <summary>
    /// Opportunistic settlement discovery, piggybacked on any OpenReceive call: skip without a
    /// wallet call when nothing is pending, claim the durable gate shared by every worker
    /// (gate_busy means another worker just scanned), otherwise AWAIT one bounded pass. Never throws.
    /// </summary>
    public Task<ReconcilePass> MaybeReconcileAsync(long? now = null, CancellationToken cancellationToken = default) =>
        _opportunistic.Enabled ? GatedReconcileAsync(now, 60, cancellationToken) : Task.FromResult(ReconcilePass.Of("disabled"));

    /// <summary>One gated pass regardless of the opportunistic setting (the worker's periodic pass and the reconcile one-shot).</summary>
    public async Task<IReadOnlyList<JsonObject>> ReconcileAsync(int overlapSeconds = 60, long? now = null, CancellationToken cancellationToken = default) =>
        (await GatedReconcileAsync(now, overlapSeconds, cancellationToken).ConfigureAwait(false)).Checks;

    public async Task<ReconcilePass> GatedReconcileAsync(long? now = null, int overlapSeconds = 60, CancellationToken cancellationToken = default)
    {
        var committed = new OrderedDictionary<string, JsonObject>(StringComparer.Ordinal);
        try
        {
            var observedAt = now ?? _clock();
            await RequeueAbsenceClosuresOnceAsync(observedAt, cancellationToken).ConfigureAwait(false);
            var attempts = await _repository.ReconcilableAttemptsAsync(null, SqlPaymentRepository.ReconcileBatchSize, cancellationToken).ConfigureAwait(false);
            if (attempts.Count == 0) return ReconcilePass.Of("no_pending");
            // The pass may run for the scan timeout, and the gate counts whole seconds: claimed
            // late in a second, a pass that ends inside its bound reads one second more. The lease
            // covers both, with a second for the storage calls on either side, or the last
            // checkpoint of a pass that used its whole time would find the lease over.
            var leaseSeconds = (int)Math.Ceiling(_scanTimeoutSeconds) + 2;
            var claim = await _repository.ClaimReconcileGateAsync(observedAt, GateIntervalSeconds(attempts, observedAt), leaseSeconds, cancellationToken).ConfigureAwait(false);
            if (claim is null) return ReconcilePass.Of("gate_busy");
            var scheduler = claim.Scheduler;
            if (scheduler["windows"] is not JsonArray windows)
            {
                windows = new JsonArray();
                scheduler["windows"] = windows;
            }
            if (windows.Count < MetaStore.MaxWindows)
            {
                var cursor = scheduler["cursor"] as JsonObject;
                var candidates = await _repository.ReconcilableAttemptsAsync(cursor, SqlPaymentRepository.ReconcileBatchSize, cancellationToken).ConfigureAwait(false);
                if (candidates.Count == 0)
                {
                    scheduler["cursor"] = null;
                    candidates = await _repository.ReconcilableAttemptsAsync(null, SqlPaymentRepository.ReconcileBatchSize, cancellationToken).ConfigureAwait(false);
                }
                if (candidates.Count > 0)
                {
                    var queued = windows.OfType<JsonObject>().SelectMany(ReconcileScan.Attempts).Select(a => a.PaymentHash).ToHashSet(StringComparer.Ordinal);
                    // A host-clock attempt's window spans the whole wallet history, so it gets its own
                    // window and never drags wallet-timed attempts into that walk. The cursor moves only
                    // past attempts already queued or admitted; one whose clock source has no free slot
                    // stops the selection and is read again next time, never skipped.
                    var cohorts = new Dictionary<string, List<PendingAttempt>>(StringComparer.Ordinal);
                    var taken = 0;
                    foreach (var attempt in candidates)
                    {
                        if (!queued.Contains(attempt.PaymentHash))
                        {
                            var source = attempt.CreatedAtSource == "wallet" ? "wallet" : "host";
                            if (!cohorts.ContainsKey(source) && windows.Count + cohorts.Count >= MetaStore.MaxWindows) break;
                            if (!cohorts.TryGetValue(source, out var list)) cohorts[source] = list = new List<PendingAttempt>();
                            list.Add(attempt);
                        }
                        taken++;
                    }
                    if (taken > 0)
                    {
                        var last = candidates[taken - 1];
                        // A short batch taken whole already reached the ledger's tail: wrap now.
                        scheduler["cursor"] = taken == candidates.Count && candidates.Count < SqlPaymentRepository.ReconcileBatchSize
                            ? null
                            : new JsonObject { ["created_at"] = last.CreatedAt, ["payment_hash"] = last.PaymentHash };
                    }
                    foreach (var source in new[] { "wallet", "host" })
                    {
                        if (cohorts.TryGetValue(source, out var cohort)) windows.Add(ReconcileScan.NewWindow(cohort, observedAt, overlapSeconds));
                    }
                }
            }
            // Remove before I/O so failure or process loss frees a cohort slot. Pending rows return
            // on cursor wrap; successful slices save progress.
            JsonObject? window = null;
            if (windows.Count > 0)
            {
                window = windows[0] as JsonObject;
                windows.RemoveAt(0);
            }
            if (!await _repository.CheckpointReconcileGateAsync(claim, scheduler, now ?? _clock(), false, cancellationToken).ConfigureAwait(false))
            {
                return ReconcilePass.Of("gate_busy");
            }
            if (window is null)
            {
                await _repository.CheckpointReconcileGateAsync(claim, scheduler, observedAt, true, cancellationToken).ConfigureAwait(false);
                return ReconcilePass.Of("no_pending");
            }
            var byHash = ReconcileScan.Attempts(window).ToDictionary(a => a.PaymentHash, StringComparer.Ordinal);
            async Task<bool> Positive(JsonObject checkedResult)
            {
                if (!await _repository.CheckpointReconcileGateAsync(claim, scheduler, now ?? _clock(), false, cancellationToken).ConfigureAwait(false))
                {
                    throw new InvalidOperationException("Reconciliation lease expired before recording wallet evidence.");
                }
                var hash = Json.String(checkedResult["payment_hash"])!;
                if (Json.String(checkedResult["status"]) == "settled")
                {
                    if (!await SettleAttemptAsync(checkedResult, cancellationToken).ConfigureAwait(false)) return false;
                }
                else
                {
                    await RecordTransitionAsync(byHash[hash], checkedResult, observedAt, cancellationToken).ConfigureAwait(false);
                }
                committed[hash] = checkedResult;
                return true;
            }
            var slice = await ReconcileScan.SliceAsync(_service, window, ReconcileScanMaxPages, Clocks.Monotonic() + _scanTimeoutSeconds, Positive, cancellationToken).ConfigureAwait(false);
            foreach (var checkedResult in slice.Checks)
            {
                var hash = Json.String(checkedResult["payment_hash"])!;
                if (committed.ContainsKey(hash)) continue;
                if (!await _repository.CheckpointReconcileGateAsync(claim, scheduler, now ?? _clock(), false, cancellationToken).ConfigureAwait(false)) break;
                await RecordTransitionAsync(byHash[hash], checkedResult, Json.Long(checkedResult["_coverage_started_at"]) ?? observedAt, cancellationToken).ConfigureAwait(false);
                checkedResult.Remove("_coverage_started_at");
                committed[hash] = checkedResult;
            }
            if (!slice.Complete && !slice.Stalled)
            {
                var windowAttempts = ReconcileScan.Attempts(window);
                var times = windowAttempts.Select(a => a.CreatedAt).Distinct().OrderBy(t => t).ToList();
                var trusted = windowAttempts.All(a => a.CreatedAtSource == "wallet");
                if (windows.Count == 0 && times.Count > 1 && trusted)
                {
                    var middle = times[times.Count / 2];
                    foreach (var lower in new[] { true, false })
                    {
                        var half = windowAttempts.Where(a => (a.CreatedAt < middle) == lower).ToList();
                        windows.Add(ReconcileScan.NewWindow(half, observedAt, overlapSeconds));
                    }
                }
                else
                {
                    windows.Add(window);
                }
            }
            await _repository.CheckpointReconcileGateAsync(claim, scheduler, now ?? _clock(), true, cancellationToken).ConfigureAwait(false);
            LogPass(attempts, committed.Values.ToList(), overlapSeconds, observedAt);
            return new ReconcilePass("ran", committed.Values.ToList());
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            _logger?.LogWarning("[openreceive] opportunistic reconcile failed (will retry): {Error}", SanitizeFailureMessage(e));
            return new ReconcilePass("scan_failed", committed.Values.ToList());
        }
    }

    /// <summary>
    /// The repository's one-time <see cref="IAbsenceClosureRepair"/>, before the first pass on a
    /// database that has not had it: attempts an earlier version's narrower scan window closed
    /// unseen go back to pending, and the pass that follows asks the wallet about them again
    /// (issue #210). It runs without the lease, so a ledger with nothing pending is repaired
    /// too. A failure is logged, never stops the pass, and is tried again after
    /// <see cref="AbsenceRepairRetrySeconds"/>. A request cancelled part-way is no failure:
    /// the next pass runs the repair.
    /// </summary>
    private async Task RequeueAbsenceClosuresOnceAsync(long now, CancellationToken cancellationToken)
    {
        if (_absenceRepairDone || _repository is not IAbsenceClosureRepair repair || now < Interlocked.Read(ref _absenceRepairRetryAt)) return;
        if (Interlocked.Exchange(ref _absenceRepairRunning, 1) != 0) return;
        try
        {
            if (!await repair.AbsenceClosuresRequeuedAsync(cancellationToken).ConfigureAwait(false))
            {
                var requeued = await repair.RequeueAbsenceClosuresAsync(now, cancellationToken).ConfigureAwait(false);
                if (requeued > 0)
                {
                    _logger?.LogInformation("[openreceive] payment.reconcile.requeued: {Requeued} attempts closed as not found are checked against the wallet again", requeued);
                }
            }
            _absenceRepairDone = true;
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            Interlocked.Exchange(ref _absenceRepairRetryAt, now + AbsenceRepairRetrySeconds);
            _logger?.LogWarning("[openreceive] requeueing attempts closed as not found failed (will retry): {Error}", SanitizeFailureMessage(e));
        }
        finally
        {
            Volatile.Write(ref _absenceRepairRunning, 0);
        }
    }

    /// <summary>
    /// One ungated pass over exactly <paramref name="attempts"/>, for a caller that must know now
    /// (the check before a mint), cut at <paramref name="deadline"/> (monotonic seconds). Unlike
    /// the gated pass it throws: a failed walk, or a payment the hook did not record, reaches the caller.
    /// </summary>
    public async Task<ScanSlice> ReconcileAttemptsAsync(IReadOnlyList<PendingAttempt> attempts, double deadline, int overlapSeconds = 60, CancellationToken cancellationToken = default)
    {
        if (attempts.Count == 0) return new ScanSlice(Array.Empty<JsonObject>(), true, false);
        var observedAt = _clock();
        var byHash = attempts.ToDictionary(a => a.PaymentHash, StringComparer.Ordinal);
        var unrecorded = new List<string>();
        async Task<bool> Positive(JsonObject checkedResult)
        {
            if (await SettleAttemptAsync(checkedResult, cancellationToken).ConfigureAwait(false)) return true;
            unrecorded.Add(Json.String(checkedResult["payment_hash"])!);
            return false;
        }
        var window = ReconcileScan.NewWindow(attempts, observedAt, overlapSeconds);
        var slice = await ReconcileScan.SliceAsync(_service, window, ReconcileScanMaxPages, deadline, Positive, cancellationToken).ConfigureAwait(false);
        var checks = new List<JsonObject>();
        foreach (var checkedResult in slice.Checks)
        {
            if (Json.String(checkedResult["status"]) != "settled")
            {
                await RecordTransitionAsync(byHash[Json.String(checkedResult["payment_hash"])!], checkedResult, Json.Long(checkedResult["_coverage_started_at"]) ?? observedAt, cancellationToken).ConfigureAwait(false);
                checkedResult.Remove("_coverage_started_at");
            }
            checks.Add(checkedResult);
        }
        if (unrecorded.Count > 0) throw new InvalidOperationException("the wallet reported a payment the settlement hook did not record: " + string.Join(", ", unrecorded));
        LogPass(attempts, checks, overlapSeconds, observedAt);
        return slice with { Checks = checks };
    }

    /// <summary>
    /// One NWC-02 payload: a payment_received that satisfies the settlement rule and matches a
    /// pending attempt settles directly; anything less falls back to one bounded pass.
    /// </summary>
    public async Task HandleNotificationAsync(JsonObject notification, CancellationToken cancellationToken = default)
    {
        var type = Json.String(notification["notification_type"]) ?? Json.String(notification["type"]);
        if (type != "payment_received") return;
        if (!await SettleFromNotificationAsync(notification, cancellationToken).ConfigureAwait(false))
        {
            await ReconcileAsync(60, null, cancellationToken).ConfigureAwait(false);
        }
    }

    /// <summary>True only when the payload, normalized like a list_transactions row, satisfies the settlement rule AND matches a pending attempt.</summary>
    public async Task<bool> SettleFromNotificationAsync(JsonObject notification, CancellationToken cancellationToken = default)
    {
        try
        {
            if (notification["notification"] is not JsonObject payload) return false;
            var transaction = NwcNormalize.Transaction(payload);
            if (Nwc.Settlement.Classify(transaction).Status != "settled") return false;
            var hash = transaction.PaymentHash;
            if (string.IsNullOrEmpty(hash) || await _repository.FindPendingAttemptAsync(hash, cancellationToken).ConfigureAwait(false) is null) return false;
            var observedAt = _clock();
            var direct = transaction.SettledAt is > 0;
            await _settle(new SettlementEvent(hash, direct ? transaction.SettledAt!.Value : observedAt, new JsonObject
            {
                ["transaction"] = SwapJson.TransactionJson(transaction),
                ["observed_at"] = observedAt,
                ["paid_at_source"] = direct ? "settled_at" : "observed_at",
            }), cancellationToken).ConfigureAwait(false);
            return (await _repository.FindByPaymentHashAsync(hash, cancellationToken).ConfigureAwait(false))?.Status == "settled";
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            // A direct-settlement failure falls back to the scan-based safety net.
            _logger?.LogWarning("[openreceive] direct settlement from notification failed (falling back to a scan): {Error}", SanitizeFailureMessage(e));
            return false;
        }
    }

    /// <summary>The persisted status of one attempt, for payments/check on a gate-busy request.</summary>
    public async Task<(string Status, long? PaidAt)?> AttemptStatusAsync(string paymentHash, CancellationToken cancellationToken = default)
    {
        var row = await _repository.FindByPaymentHashAsync(paymentHash, cancellationToken).ConfigureAwait(false);
        return row is null ? null : (row.Status, row.PaidAt);
    }

    /// <summary>Doubles per consecutive failure up to the cap; a subscription that stayed up that long resets the ramp.</summary>
    public static int NotificationsRetryDelay(int? previousDelay, double subscribedSeconds)
    {
        if (previousDelay is null || subscribedSeconds >= NotificationsMaxBackoffSeconds) return 1;
        return Math.Min(previousDelay.Value * 2, NotificationsMaxBackoffSeconds);
    }

    /// <summary>Failure text can embed wallet credentials; redact before it reaches a log.</summary>
    public static string SanitizeFailureMessage(Exception error) => SecretSafeDiagnostics.Text($"{error.GetType().Name}: {error.Message}");

    public int GateIntervalSeconds(IReadOnlyList<PendingAttempt> attempts, long now)
    {
        var floor = MinReconcileIntervalSeconds;
        if (_opportunistic.MinIntervalSeconds is { } min) floor = Math.Max(min, floor);
        if (attempts.Count == 0) return floor;
        var stretch = int.MaxValue;
        foreach (var attempt in attempts)
        {
            var elapsed = Math.Max(now - attempt.CreatedAt, 0);
            stretch = Math.Min(stretch, elapsed < 120 ? 3 : elapsed < 300 ? 6 : 12);
        }
        return Math.Max(floor, stretch);
    }

    /// <summary>One failing settlement must not abort the rest of the pass.</summary>
    private async Task<bool> SettleAttemptAsync(JsonObject checkedResult, CancellationToken cancellationToken)
    {
        var hash = Json.String(checkedResult["payment_hash"])!;
        try
        {
            await _settle(new SettlementEvent(hash, Json.Long(checkedResult["paid_at"]) ?? _clock(), checkedResult["details"] is JsonObject d ? Json.Clone(d) : null), cancellationToken).ConfigureAwait(false);
            return (await _repository.FindByPaymentHashAsync(hash, cancellationToken).ConfigureAwait(false))?.Status == "settled";
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            _logger?.LogWarning("[openreceive] settlement for {Hash} failed (will retry next pass): {Error}", hash, SanitizeFailureMessage(e));
            return false;
        }
    }

    private async Task RecordTransitionAsync(PendingAttempt attempt, JsonObject checkedResult, long observedAt, CancellationToken cancellationToken)
    {
        var state = Json.String(checkedResult["details"]?["transaction"]?["transaction_state"]);
        var transition = Reconciliation.Transition(attempt.ExpiresAt, Json.String(checkedResult["status"])!, observedAt, state);
        if (transition is not { } t) return;
        await _repository.RecordReconciliationAsync(attempt.PaymentHash, t.Status, observedAt, t.Reason, cancellationToken).ConfigureAwait(false);
    }

    private void LogPass(IReadOnlyList<PendingAttempt> attempts, IReadOnlyList<JsonObject> results, int overlapSeconds, long observedAt)
    {
        if (_logger is null) return;
        try
        {
            var counts = results.GroupBy(r => Json.String(r["status"]) ?? "").ToDictionary(g => g.Key, g => g.Count());
            var decided = new[] { "settled", "pending", "not_found" }
                .Where(s => counts.GetValueOrDefault(s) > 0)
                .Select(s => $"{counts[s]} {s.Replace('_', ' ')}")
                .ToList();
            var scanned = results.Count == attempts.Count ? "" : $" of {attempts.Count} attempts";
            var from = attempts.Count == 0 ? 0 : Math.Max(attempts.Min(a => a.CreatedAt) - overlapSeconds, 0);
            _logger.LogInformation("[openreceive] payment.reconcile.completed: {Decided}{Scanned} attempt_count={Count} window={From}..{Until}",
                decided.Count == 0 ? "0 decided" : string.Join(", ", decided), scanned, attempts.Count, from, observedAt + overlapSeconds);
        }
        catch (Exception)
        {
            // Diagnostics must never affect the pass.
        }
    }
}
