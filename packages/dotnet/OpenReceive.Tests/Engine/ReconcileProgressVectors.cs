using System.Text.Json.Nodes;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Support;

namespace OpenReceive.Tests.Engine;

/// <summary>
/// reconcile-progress.json (durable gated progress) and the snapshot cases of
/// attempt-reconciliation.json, through the real repository and reconciler on every dialect
/// (the PHP PaymentSafetyTest twin).
/// </summary>
public sealed class ReconcileProgressVectors
{
    private long _now = 1000;
    private int _fulfilled;

    private static readonly Lazy<JsonObject> Family = new(() => TestVectors.Load("reconcile-progress.json").AsObject());

    private static JsonObject ProgressVector(string key) =>
        Family.Value["vectors"]!.AsArray().Select(v => v!.AsObject()).Single(v => v.ContainsKey(key));

    private async Task<(Reconciler Reconciler, Service Service)> ReconcilerAsync(SqlPaymentRepository repo, Func<JsonObject, CancellationToken, Task<JsonNode?>> list,
        Func<PaymentSettlement, Task>? fulfill = null, double scanTimeout = Reconciler.ReconcileScanTimeoutSeconds, CapturingLogger? logger = null)
    {
        var service = await Service.CreateAsync(new ScriptedWallet(list), new ServiceOptions { DisablePrices = true, SwapProviders = Array.Empty<ISwapProvider>(), Clock = () => _now });
        fulfill ??= _ =>
        {
            _fulfilled++;
            return Task.CompletedTask;
        };
        var reconciler = new Reconciler(service, repo, (e, ct) => repo.MarkPaidOnceAsync(e.PaymentHash, e.PaidAt, e.Details, fulfill, ct), OpportunisticReconcileOptions.Disabled, logger, () => _now, scanTimeout);
        return (reconciler, service);
    }

    private Task<(Reconciler Reconciler, Service Service)> ReconcilerAsync(SqlPaymentRepository repo, Func<JsonObject, JsonNode?> list, Func<PaymentSettlement, Task>? fulfill = null) =>
        ReconcilerAsync(repo, (request, _) => Task.FromResult(list(request)), fulfill);

    private static Task Seed(SqlPaymentRepository repo, string hash, string? reference = null, string source = "wallet", long expiry = 2800, JsonObject? swap = null)
    {
        reference ??= "order-" + hash;
        return repo.CommitAttemptAsync(reference, hash, TestDb.Checkout(reference, hash, 1000, expiry, source), swap);
    }

    private static JsonObject Paid(string hash, long createdAt = 1000) => new()
    {
        ["type"] = "incoming", ["payment_hash"] = hash, ["created_at"] = createdAt, ["transaction_state"] = "settled", ["settled_at"] = 1500,
    };

    private static JsonObject Page(IEnumerable<JsonObject> rows, JsonObject request, int pageSize = 20) =>
        ScriptedWallet.Page(rows.Skip((int)(Json.Long(request["offset"]) ?? 0)).Take(pageSize));

    [Fact]
    public async Task TheWorkerSettlesWhenRequestPathReconcileIsDisabled()
    {
        await using var db = await TestDb.CreateAsync("sqlite");
        var repo = db.Repository(() => _now);
        var hash = TestDb.Hash("worker-only");
        await Seed(repo, hash);
        var calls = 0;
        var (reconciler, service) = await ReconcilerAsync(repo, request =>
        {
            calls++;
            return ScriptedWallet.Page(Json.Long(request["offset"]) is null or 0 ? new[] { Paid(hash) } : Array.Empty<JsonObject>());
        });
        Assert.Equal("disabled", (await reconciler.MaybeReconcileAsync()).Reason);
        Assert.Equal(0, calls);
        var worker = new NotificationsWorker(service, reconciler);
        await worker.PeriodicPassAsync(CancellationToken.None);
        Assert.Equal(1, _fulfilled);
        Assert.Equal("settled", (await repo.FindByPaymentHashAsync(hash))!.Status);
        var before = calls;
        await worker.PeriodicPassAsync(CancellationToken.None);
        Assert.Equal(before, calls);
        Assert.Equal(1, _fulfilled);
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task SharedProgressVectorsUseTheDurableRepository(string dialect)
    {
        var family = Family.Value;
        foreach (var vector in family["vectors"]!.AsArray().Select(v => v!.AsObject()))
        {
            // Dedicated tests below drive the deadline-cut, host-clock, mixed and seen-pending rules.
            if (vector.ContainsKey("pages_before_deadline") || vector.ContainsKey("host_created_at") || vector.ContainsKey("mixed_clock_sources") || vector.ContainsKey("seen_pending")) continue;
            var name = vector["name"]!.GetValue<string>();
            _now = 5000;
            _fulfilled = 0;
            await using var db = await TestDb.CreateAsync(dialect);
            var repo = db.Repository(() => _now);
            if (vector["lease_seconds"] is { } lease)
            {
                var claim = await repo.ClaimReconcileGateAsync(0, 2, lease.GetValue<int>());
                var next = await repo.ClaimReconcileGateAsync(vector["new_claim_at"]!.GetValue<long>(), 2, lease.GetValue<int>());
                Assert.NotNull(claim);
                Assert.NotNull(next);
                Assert.Equal(vector["expected_old_checkpoint"]!.GetValue<bool>(), await repo.CheckpointReconcileGateAsync(claim!, claim!.Scheduler, vector["new_claim_at"]!.GetValue<long>()));
                continue;
            }
            if (vector["coverage_started_at"] is { } coverage)
            {
                _now = coverage.GetValue<long>();
                var hash = TestDb.Hash("coverage");
                await Seed(repo, hash, expiry: vector["expires_at"]!.GetValue<long>());
                var completedAt = vector["completed_at"]!.GetValue<long>();
                var (engine, _) = await ReconcilerAsync(repo, _ =>
                {
                    _now = Math.Max(_now, completedAt);
                    return ScriptedWallet.Page(Array.Empty<JsonObject>());
                });
                await engine.ReconcileAsync();
                Assert.Equal("pending", (await repo.FindByPaymentHashAsync(hash))!.Status);
                _now = vector["next_scan_at"]!.GetValue<long>();
                await engine.ReconcileAsync();
                Assert.Equal("expired", (await repo.FindByPaymentHashAsync(hash))!.Status);
                continue;
            }
            var paidIndex = Json.Long(vector["paid_index"]);
            var target = TestDb.Counter((paidIndex ?? 0) + 1);
            var pendingCount = Json.Long(vector["pending_count"]);
            var stride = Json.Long(vector["creation_stride"]) ?? 0;
            for (var i = 0; i < (pendingCount ?? 1); i++)
            {
                var hash = pendingCount is not null ? TestDb.Counter(i + 1) : target;
                await repo.CommitAttemptAsync($"progress-{i}", hash, TestDb.Checkout($"progress-{i}", hash, 1000 + i * stride, paidIndex is not null ? 100000 : 2800, "wallet"));
            }
            var rows = new List<JsonObject>();
            var historyRows = Json.Long(vector["history_rows"]);
            for (var i = 0; i < (historyRows ?? 1); i++) rows.Add(Paid(TestDb.Hash("history-" + i)));
            if (paidIndex is { } pi) rows[historyRows is not null ? (int)pi : 0] = Paid(target);
            var calls = 0;
            var pageSize = (int)(Json.Long(vector["page_size"]) ?? 20);
            var failedCohorts = vector.ContainsKey("failed_cohorts");
            JsonNode? List(JsonObject request)
            {
                calls++;
                if (failedCohorts && (Json.Long(request["from"]) ?? 0) < 1000 + paidIndex!.Value * stride - 60) throw new InvalidOperationException("historical cohort unavailable");
                return Page(rows, request, pageSize);
            }
            var failures = Json.Long(vector["failed_fulfillments"]) ?? 0;
            Task Fulfill(PaymentSettlement _)
            {
                if (failures > 0)
                {
                    failures--;
                    throw new InvalidOperationException("host rollback");
                }
                _fulfilled++;
                return Task.CompletedTask;
            }
            for (var pass = 0; pass < (Json.Long(vector["max_passes"]) ?? 4); pass++)
            {
                for (var arrival = 0; arrival < (Json.Long(vector["arrivals_per_pass"]) ?? 0); arrival++)
                {
                    var reference = $"arrival-{pass}-{arrival}";
                    var hash = TestDb.Hash(reference);
                    await repo.CommitAttemptAsync(reference, hash, TestDb.Checkout(reference, hash, _now, _now + 600, "wallet"));
                }
                var before = calls;
                await (await ReconcilerAsync(repo, List, Fulfill)).Reconciler.ReconcileAsync();
                Assert.True(calls - before <= family["max_pages"]!.GetValue<int>(), name);
                _now += 12;
                // A fresh instance each pass proves progress is stored in the database.
                repo = db.Repository(() => _now);
            }
            var status = (await repo.FindByPaymentHashAsync(target))!.Status;
            Assert.True((paidIndex is not null ? "settled" : "pending") == status, $"{dialect}: {name}: {status}");
            var checkpoint = await repo.Meta.ReadGateDocumentAsync() ?? "";
            Assert.True(System.Text.Encoding.UTF8.GetByteCount(checkpoint) <= family["max_checkpoint_bytes"]!.GetValue<int>(), name);
            Assert.DoesNotContain("preimage", checkpoint);
        }
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task ASeenPendingInvoiceEndsTheWalk(string dialect)
    {
        var vector = ProgressVector("seen_pending");
        _now = vector["first_scan_at"]!.GetValue<long>();
        await using var db = await TestDb.CreateAsync(dialect);
        var repo = db.Repository(() => _now);
        var hash = TestDb.Hash("seen-pending");
        await repo.CommitAttemptAsync("seen-pending", hash, TestDb.Checkout("seen-pending", hash, vector["created_at"]!.GetValue<long>(), vector["expires_at"]!.GetValue<long>(), "wallet"));
        var row = new JsonObject { ["type"] = "incoming", ["payment_hash"] = hash, ["created_at"] = vector["created_at"]!.GetValue<long>(), ["transaction_state"] = "pending" };
        var calls = new List<JsonObject>();
        var (engine, _) = await ReconcilerAsync(repo, request =>
        {
            calls.Add(request);
            return Page(Json.IsTrue(request["unpaid"]) ? new[] { row } : Array.Empty<JsonObject>(), request);
        });
        foreach (var (at, status) in new[] { (vector["first_scan_at"]!.GetValue<long>(), "pending"), (vector["last_scan_at"]!.GetValue<long>(), vector["status_after_grace"]!.GetValue<string>()) })
        {
            _now = at;
            calls.Clear();
            await engine.ReconcileAsync();
            // The settled view, then the unpaid page, and no page after it.
            Assert.Equal(vector["calls_per_pass"]!.GetValue<int>(), calls.Count);
            Assert.Equal(new[] { false, true }, calls.Select(c => Json.IsTrue(c["unpaid"])));
            Assert.Equal(status, (await repo.FindByPaymentHashAsync(hash))!.Status);
        }
        Assert.Equal(0, _fulfilled);
    }

    public static TheoryData<string, string, string> DeadlineCutCases()
    {
        var data = new TheoryData<string, string, string>();
        foreach (var dialect in TestDb.AllDialects)
        {
            foreach (var vector in TestVectors.Load("reconcile-progress.json")["vectors"]!.AsArray())
            {
                if (vector!["pages_before_deadline"] is null) continue;
                var sources = vector["created_at_sources"] is JsonArray s ? s.Select(x => x!.GetValue<string>()).ToArray() : new[] { "wallet" };
                foreach (var source in sources) data.Add(dialect, vector["name"]!.GetValue<string>(), source);
            }
        }
        return data;
    }

    [Theory]
    [MemberData(nameof(DeadlineCutCases))]
    public async Task APageCutByTheScanDeadlineKeepsTheWalksProgress(string dialect, string name, string source)
    {
        var vector = Family.Value["vectors"]!.AsArray().Select(v => v!.AsObject()).Single(v => v["name"]!.GetValue<string>() == name);
        _now = 5000;
        await using var db = await TestDb.CreateAsync(dialect);
        var repo = db.Repository(() => _now);
        var target = TestDb.Hash("deadline-cut");
        await Seed(repo, target, source: source, expiry: 100000);
        var rows = Enumerable.Range(0, vector["history_rows"]!.GetValue<int>()).Select(i => Paid(TestDb.Hash("history-" + i))).ToList();
        rows[vector["paid_index"]!.GetValue<int>()] = Paid(target);
        var pagesBeforeDeadline = vector["pages_before_deadline"]!.GetValue<int>();
        var pageSize = vector["page_size"]!.GetValue<int>();
        var calls = 0;
        // Past the answered pages the wallet goes quiet, and the page in flight fails at the slice
        // deadline exactly as the relay client fails it.
        async Task<JsonNode?> List(JsonObject request, CancellationToken ct)
        {
            if (++calls > pagesBeforeDeadline)
            {
                await Task.Delay(Timeout.Infinite, ct);
            }
            return Page(rows, request, pageSize);
        }
        for (var pass = 0; pass < vector["max_passes"]!.GetValue<int>(); pass++)
        {
            calls = 0;
            var (reconciler, _) = await ReconcilerAsync(repo, List, scanTimeout: 0.5);
            var result = await reconciler.GatedReconcileAsync();
            Assert.True(result.Reason == "ran", $"pass {pass}: {result.Reason}");
            Assert.True(calls <= pagesBeforeDeadline + 1, $"pass {pass}");
            if (pass == 0) Assert.Equal(pagesBeforeDeadline + 1, calls);
            _now += 12;
            repo = db.Repository(() => _now);
        }
        Assert.Equal("settled", (await repo.FindByPaymentHashAsync(target))!.Status);
        Assert.Equal(1, _fulfilled);
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task MixedBatchesCannotSkipAHostTimedAttempt(string dialect)
    {
        var vector = ProgressVector("mixed_clock_sources");
        var family = Family.Value;
        var start = vector["created_at_start"]!.GetValue<long>();
        var count = vector["pending_count"]!.GetValue<int>();
        var paidIndex = vector["paid_index"]!.GetValue<int>();
        _now = start + count + 1000;
        await using var db = await TestDb.CreateAsync(dialect);
        var repo = db.Repository(() => _now);
        var rows = new List<JsonObject>();
        for (var i = 0; i < count; i++)
        {
            var hash = TestDb.Counter(i + 1);
            await repo.CommitAttemptAsync($"mixed-{i}", hash, TestDb.Checkout($"mixed-{i}", hash, start + i, start + i + 100000, i % 2 == 0 ? "wallet" : "host"));
            var row = new JsonObject { ["type"] = "incoming", ["payment_hash"] = hash, ["created_at"] = start + i };
            if (i == paidIndex)
            {
                row["transaction_state"] = "settled";
                row["settled_at"] = vector["settled_at"]!.GetValue<long>();
            }
            rows.Add(row);
        }
        var calls = 0;
        var pageSize = vector["page_size"]!.GetValue<int>();
        JsonNode? List(JsonObject request)
        {
            calls++;
            var from = Json.Long(request["from"]) ?? 0;
            var until = Json.Long(request["until"]) ?? long.MaxValue;
            var visible = rows.Where(r => (Json.IsTrue(request["unpaid"]) || r["settled_at"] is not null) && Json.Long(r["created_at"]) >= from && Json.Long(r["created_at"]) <= until);
            return Page(visible, request, pageSize);
        }
        for (var pass = 0; pass < vector["max_passes"]!.GetValue<int>(); pass++)
        {
            var before = calls;
            await (await ReconcilerAsync(repo, List)).Reconciler.ReconcileAsync();
            Assert.True(calls - before <= family["max_pages"]!.GetValue<int>(), $"pass {pass}");
            var checkpoint = await repo.Meta.ReadGateDocumentAsync() ?? "";
            Assert.True(System.Text.Encoding.UTF8.GetByteCount(checkpoint) <= family["max_checkpoint_bytes"]!.GetValue<int>());
            Assert.True(JsonNode.Parse(checkpoint)!["scheduler"]!["windows"]!.AsArray().Count <= family["max_windows"]!.GetValue<int>());
            _now += vector["pass_seconds"]!.GetValue<long>();
            repo = db.Repository(() => _now);
        }
        Assert.Equal("settled", (await repo.FindByPaymentHashAsync(TestDb.Counter(paidIndex + 1)))!.Status);
        Assert.Equal(1, _fulfilled);
        Assert.Equal(count - 1, await db.CountAsync("status = 'pending'"));
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task AFirstPageCutByTheScanDeadlineStillFailsThePass(string dialect)
    {
        _now = 5000;
        await using var db = await TestDb.CreateAsync(dialect);
        var repo = db.Repository(() => _now);
        var hash = TestDb.Hash("silent-wallet");
        await Seed(repo, hash, expiry: 100000);
        var calls = 0;
        var logger = new CapturingLogger();
        var (reconciler, _) = await ReconcilerAsync(repo, async (_, ct) =>
        {
            calls++;
            await Task.Delay(Timeout.Infinite, ct);
            return null;
        }, scanTimeout: 0.2, logger: logger);
        // No page answered: the slice made no progress, and a wallet that never answers must stay visible.
        Assert.Equal("scan_failed", (await reconciler.GatedReconcileAsync()).Reason);
        Assert.Equal(1, calls);
        Assert.Single(logger.Warnings);
        Assert.Contains("opportunistic reconcile failed", logger.Warnings[0]);
        Assert.Equal("pending", (await repo.FindByPaymentHashAsync(hash))!.Status);
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task AHostClockAttemptCannotWidenAWalletTimedCohort(string dialect)
    {
        var vector = ProgressVector("host_created_at");
        var walletCreatedAt = vector["wallet_created_at"]!.GetValue<long>();
        var overlap = vector["overlap"]!.GetValue<int>();
        _now = walletCreatedAt;
        await using var db = await TestDb.CreateAsync(dialect);
        var repo = db.Repository(() => _now);
        var host = TestDb.Hash("host-clock");
        var wallet = TestDb.Hash("wallet-clock");
        // A legacy row predates created_at_source, so the key is absent.
        await repo.CommitAttemptAsync("host-clock", host, TestDb.Checkout("host-clock", host, vector["host_created_at"]!.GetValue<long>(), 100000));
        await repo.CommitAttemptAsync("wallet-clock", wallet, TestDb.Checkout("wallet-clock", wallet, walletCreatedAt, 100000, "wallet"));
        var row = Paid(wallet, walletCreatedAt);
        var requests = new List<JsonObject>();
        JsonNode? List(JsonObject request)
        {
            requests.Add(request);
            var inside = (Json.Long(request["from"]) ?? 0) <= walletCreatedAt && walletCreatedAt <= (Json.Long(request["until"]) ?? long.MaxValue);
            return Page(inside ? new[] { row } : Array.Empty<JsonObject>(), request);
        }
        for (var pass = 0; pass < vector["max_passes"]!.GetValue<int>(); pass++)
        {
            await (await ReconcilerAsync(repo, List)).Reconciler.ReconcileAsync(overlap);
            if (pass == 0)
            {
                Assert.Equal(walletCreatedAt - overlap, Json.Long(requests[0]["from"]));
                Assert.Equal(walletCreatedAt + overlap, Json.Long(requests[0]["until"]));
                Assert.Equal("settled", (await repo.FindByPaymentHashAsync(wallet))!.Status);
            }
            _now += 12;
        }
        Assert.Contains(requests, r => Json.Long(r["from"]) == 0 && r["until"] is null);
        Assert.Equal(1, _fulfilled);
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task SnapshotExpiryUsesTheWalletInvoiceDeadline(string dialect)
    {
        foreach (var item in TestVectors.Load("attempt-reconciliation.json")["snapshot_cases"]!.AsArray().Select(c => c!.AsObject()))
        {
            _now = item["observed_at"]!.GetValue<long>();
            await using var db = await TestDb.CreateAsync(dialect);
            var repo = db.Repository(() => _now);
            var hash = TestDb.Hash(item["name"]!.GetValue<string>());
            await Seed(repo, hash, expiry: item["wallet_expires_at"]!.GetValue<long>(), swap: TestDb.SwapData("USDT_TRON", item["instruction_expires_at"]!.GetValue<long>()));
            Assert.Equal(item["instruction_expires_at"]!.GetValue<long>(), (await repo.FindByPaymentHashAsync(hash))!.ExpiresAt);
            Assert.Equal(item["wallet_expires_at"]!.GetValue<long>(), (await repo.FindPendingAttemptAsync(hash))!.ExpiresAt);
            await (await ReconcilerAsync(repo, _ => ScriptedWallet.Page(Array.Empty<JsonObject>()))).Reconciler.ReconcileAsync();
            var expected = item["expected"]?["status"]?.GetValue<string>() ?? "pending";
            Assert.True(expected == (await repo.FindByPaymentHashAsync(hash))!.Status, item["name"]!.GetValue<string>());
            await db.ExecuteAsync($"UPDATE {db.Table} SET status = 'pending', checkout_data = ? WHERE payment_hash = ?", "{\"provider_token\":\"test-private\"}", hash);
            var error = await Assert.ThrowsAsync<InvalidOperationException>(() => repo.FindPendingAttemptAsync(hash));
            Assert.Contains("checkout_data", error.Message);
            Assert.DoesNotContain("test-private", error.Message);
        }
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task PositiveEvidenceSurvivesALaterPageFailureAndAHookRollback(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        var repo = db.Repository(() => _now);
        var paid = TestDb.Hash("paid");
        var pending = TestDb.Hash("pending");
        await Seed(repo, paid);
        await Seed(repo, pending);
        var (reconciler, _) = await ReconcilerAsync(repo, request =>
            (Json.Long(request["offset"]) ?? 0) > 0 ? throw new InvalidOperationException("synthetic later page failure") : ScriptedWallet.Page(new[] { Paid(paid) }));
        Assert.Single(await reconciler.ReconcileAsync());
        Assert.Equal("settled", (await repo.FindByPaymentHashAsync(paid))!.Status);
        Assert.Equal("pending", (await repo.FindByPaymentHashAsync(pending))!.Status);
        Assert.Equal(1, _fulfilled);
        _now += 12;
        await (await ReconcilerAsync(repo, request => ScriptedWallet.Page((Json.Long(request["offset"]) ?? 0) == 0 ? new[] { Paid(pending) } : Array.Empty<JsonObject>()),
            _ => throw new InvalidOperationException("synthetic callback failure"))).Reconciler.ReconcileAsync();
        Assert.Equal("pending", (await repo.FindByPaymentHashAsync(pending))!.Status);
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task AFailedFulfillmentPastGraceCannotBecomeAbsenceAndDoesNotBlockASibling(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        var repo = db.Repository(() => _now);
        var failed = TestDb.Hash("failed-delivery");
        var paid = TestDb.Hash("other-paid");
        var unpaid = TestDb.Hash("unpaid");
        foreach (var hash in new[] { failed, paid, unpaid }) await Seed(repo, hash);
        _now = 4000;
        JsonNode? List(JsonObject request) => ScriptedWallet.Page((Json.Long(request["offset"]) ?? 0) == 0 && !Json.IsTrue(request["unpaid"]) ? new[] { Paid(failed), Paid(paid) } : Array.Empty<JsonObject>());
        var delivered = new List<string>();
        var fail = true;
        Task Fulfill(PaymentSettlement settlement)
        {
            if (fail && settlement.PaymentHash == failed) throw new InvalidOperationException("synthetic fulfillment rollback");
            delivered.Add(settlement.PaymentHash);
            return Task.CompletedTask;
        }
        var checks = await (await ReconcilerAsync(repo, List, Fulfill)).Reconciler.ReconcileAsync();
        Assert.Equal("pending", (await repo.FindByPaymentHashAsync(failed))!.Status);
        Assert.Equal("settled", (await repo.FindByPaymentHashAsync(paid))!.Status);
        Assert.Equal("expired", (await repo.FindByPaymentHashAsync(unpaid))!.Status);
        Assert.DoesNotContain(failed, checks.Select(c => Json.String(c["payment_hash"])));
        Assert.Equal(new[] { paid }, delivered);
        fail = false;
        _now += 12;
        await (await ReconcilerAsync(repo, List, Fulfill)).Reconciler.ReconcileAsync();
        _now += 12;
        await (await ReconcilerAsync(repo, List, Fulfill)).Reconciler.ReconcileAsync();
        Assert.Equal("settled", (await repo.FindByPaymentHashAsync(failed))!.Status);
        Assert.Equal(new[] { paid, failed }, delivered);
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task UnknownCreationProvenanceAndAnExpiredLeaseAreConservative(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        var repo = db.Repository(() => _now);
        var hash = TestDb.Hash("clock-skew");
        await Seed(repo, hash, source: "host");
        var (reconciler, _) = await ReconcilerAsync(repo, request =>
        {
            Assert.Equal(0, Json.Long(request["from"]));
            Assert.Null(request["until"]);
            _now += 11;
            return ScriptedWallet.Page(new[] { Paid(hash) });
        });
        Assert.Empty(await reconciler.ReconcileAsync());
        Assert.Equal("pending", (await repo.FindByPaymentHashAsync(hash))!.Status);
        _now += 12;
        await (await ReconcilerAsync(repo, _ => ScriptedWallet.Page(new[] { Paid(hash) }))).Reconciler.ReconcileAsync();
        Assert.Equal("settled", (await repo.FindByPaymentHashAsync(hash))!.Status);
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task ExplicitAttentionReviewAndEarlyClosureRepairPreserveHistory(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        var repo = db.Repository(() => _now);
        var hash = TestDb.Hash("attention");
        await Seed(repo, hash);
        _now = 3700;
        await (await ReconcilerAsync(repo, request => ScriptedWallet.Page((Json.Long(request["offset"]) ?? 0) == 0
            ? new[] { new JsonObject { ["payment_hash"] = hash, ["state"] = "accepted" } }
            : Array.Empty<JsonObject>()))).Reconciler.ReconcileAsync();
        Assert.Equal("attention", (await repo.FindByPaymentHashAsync(hash))!.Status);
        var (finality, _) = await ReconcilerAsync(repo, _ => ScriptedWallet.Page(new[] { Paid(hash) }));
        Assert.False(await finality.SettleFromNotificationAsync(new JsonObject { ["notification"] = Paid(hash) }));
        Assert.Empty(await finality.ReconcileAsync());
        var report = await repo.MaintenanceCandidatesAsync(limit: 1);
        Assert.Equal(1, report.Scanned);
        var candidate = report.Candidates[0];
        Assert.Equal("operator_attention", Json.String(candidate["reason"]));
        Assert.True(await repo.RequeueReviewedAttemptAsync(candidate, "ticket-1"));
        Assert.False(await repo.RequeueReviewedAttemptAsync(candidate, "ticket-1"));
        Assert.Equal(0, _fulfilled);
        _now += 12;
        await finality.ReconcileAsync();
        Assert.Equal("settled", (await repo.FindByPaymentHashAsync(hash))!.Status);
        Assert.Equal(1, _fulfilled);
        Assert.False(await repo.RequeueReviewedAttemptAsync(candidate, "ticket-2"));
        var early = TestDb.Hash("early");
        await Seed(repo, early, swap: TestDb.SwapData("USDT_TRON", 1600));
        await repo.RecordReconciliationAsync(early, "expired", 2500, "not_found_after_expiry");
        var earlyCandidate = (await repo.MaintenanceCandidatesAsync()).Candidates[0];
        Assert.Equal("early_deposit_deadline_closure", Json.String(earlyCandidate["reason"]));
        Assert.True(await repo.RequeueReviewedAttemptAsync(earlyCandidate, "early-review"));
        await repo.RecordReconciliationAsync(early, "attention", _now, "unsettled_after_expiry");
        var renewed = (await repo.MaintenanceCandidatesAsync()).Candidates[0];
        Assert.False(await repo.RequeueReviewedAttemptAsync(renewed, "early-review"));
        var key = dialect switch { "mysql" => "`key`", "sqlserver" => "[key]", _ => "key" };
        var audit = await db.QueryAsync($"SELECT value FROM {db.MetaTable} WHERE {key} LIKE 'repair:%'");
        Assert.Equal(2, audit.Count);
        Assert.DoesNotContain("provider_token", string.Join("\n", audit.Select(r => (string)r["value"]!)));
    }
}

/// <summary>Collects warning lines (formatted) for assertions; never prints them.</summary>
public sealed class CapturingLogger : Microsoft.Extensions.Logging.ILogger
{
    public List<string> Warnings { get; } = new();
    public List<string> Lines { get; } = new();

    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

    public bool IsEnabled(Microsoft.Extensions.Logging.LogLevel logLevel) => true;

    public void Log<TState>(Microsoft.Extensions.Logging.LogLevel logLevel, Microsoft.Extensions.Logging.EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
    {
        var line = formatter(state, exception);
        lock (Lines)
        {
            Lines.Add(line);
            if (logLevel == Microsoft.Extensions.Logging.LogLevel.Warning) Warnings.Add(line);
        }
    }
}
