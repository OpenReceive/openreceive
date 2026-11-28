using System.Text.Json.Nodes;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Support;

namespace OpenReceive.Tests.Engine;

/// <summary>
/// attempt-state-machine.json: every generated operation sequence replayed through the real
/// SqlPaymentRepository and Reconciler over SQLite, comparing the model's prediction after
/// every step and checking the state-machine invariants against the engine's own rows (the
/// PHP AttemptStateMachineRunner twin).
/// </summary>
public sealed class AttemptStateMachineVectors
{
    private static readonly Lazy<JsonArray> AllSequences = new(() => TestVectors.Load("attempt-state-machine.json")["sequences"]!.AsArray());

    public static TheoryData<string> Sequences()
    {
        var data = new TheoryData<string>();
        foreach (var sequence in TestVectors.Load("attempt-state-machine.json")["sequences"]!.AsArray()) data.Add(sequence!["name"]!.GetValue<string>());
        return data;
    }

    [Fact]
    public void TheVectorConstantsMatchTheEngine()
    {
        var family = TestVectors.Load("attempt-state-machine.json");
        Assert.Equal(Reconciliation.ExpiryGraceSeconds, family["expiry_grace_seconds"]!.GetValue<int>());
        Assert.Equal(SqlPaymentRepository.ReuseBufferSeconds, family["reuse_buffer_seconds"]!.GetValue<int>());
    }

    [Theory]
    [MemberData(nameof(Sequences))]
    public async Task Sequence(string name)
    {
        JsonObject sequence;
        lock (AllSequences) sequence = (JsonObject)AllSequences.Value.First(s => s!["name"]!.GetValue<string>() == name)!.DeepClone();
        await using var db = await TestDb.CreateAsync("sqlite");
        var runner = new Runner(db);
        await runner.RebuildAsync();
        var (ok, step, message) = await runner.ReplayAsync(sequence);
        Assert.True(ok, $"step {step}: {message} at {sequence["steps"]![step]?.ToJsonString()}");
    }

    private sealed class Failure(string kind, string message) : Exception(message)
    {
        public string Kind { get; } = kind;
    }

    private sealed class Runner(TestDb db)
    {
        private static readonly string[] Statuses = { "pending", "settled", "expired", "failed", "attention" };
        private static readonly string[] ClosedStatuses = { "expired", "failed", "attention" };
        private static readonly string[] WalletSettledStates = { "settled_at", "settled_state", "settled_full" };
        private static readonly string[] WalletTerminalStates = { "failed", "expired" };
        private const int GraceSeconds = 900;

        private long _now;
        private readonly List<(string Reference, string Hash)> _ledger = new();
        private bool _failFulfillment;
        private string _walletMode = "ok";
        private int _walletCalls;
        private readonly Dictionary<long, (long CreatedAt, string State, long? SettledAt)> _walletRows = new();
        private string? _outcome;
        private long? _reusedId;
        private string? _lastReason;
        private SqlPaymentRepository _repository = null!;
        private Reconciler _reconciler = null!;

        public async Task RebuildAsync()
        {
            _repository = db.Repository(() => _now);
            var repository = _repository;
            var wallet = new ScriptedWallet(ListTransactions);
            var service = await Service.CreateAsync(wallet, new ServiceOptions { DisablePrices = true, SwapProviders = Array.Empty<ISwapProvider>(), Clock = () => _now });
            _reconciler = new Reconciler(service, repository, (e, ct) => repository.MarkPaidOnceAsync(e.PaymentHash, e.PaidAt, e.Details, Fulfill, ct), OpportunisticReconcileOptions.Default, null, () => _now);
        }

        private Task Fulfill(PaymentSettlement settlement)
        {
            if (_failFulfillment) throw new InvalidOperationException("host rollback (model)");
            _ledger.Add((settlement.Reference, settlement.PaymentHash));
            return Task.CompletedTask;
        }

        private JsonNode? ListTransactions(JsonObject request)
        {
            var callIndex = _walletCalls++;
            var mode = _walletMode;
            if (mode == "fail") throw new InvalidOperationException("wallet unavailable (model)");
            if (mode == "unrecognized_key") return new JsonObject { ["rows"] = new JsonArray() };
            if (mode == "unrecognized_type") return new JsonObject { ["transactions"] = "nope" };
            if (mode == "unusable_rows") return new JsonObject { ["transactions"] = new JsonArray(1, 2) };
            if (mode.StartsWith("fail_after_", StringComparison.Ordinal) && callIndex >= int.Parse(mode["fail_after_".Length..])) throw new InvalidOperationException("wallet unavailable (model)");
            var low = Json.Long(request["from"]) ?? 0;
            var high = Json.Long(request["until"]);
            var unpaid = Json.IsTrue(request["unpaid"]);
            var rows = _walletRows
                .Where(r => r.Value.CreatedAt >= low && (high is null || r.Value.CreatedAt <= high) && (unpaid || WalletSettledStates.Contains(r.Value.State)))
                .OrderByDescending(r => r.Value.CreatedAt).ThenByDescending(r => r.Key)
                .ToList();
            var offset = (int)(Json.Long(request["offset"]) ?? 0);
            var limit = (int)(Json.Long(request["limit"]) ?? rows.Count);
            return new JsonObject { ["transactions"] = new JsonArray(rows.Skip(offset).Take(limit).Select(r => (JsonNode?)WireRow(r.Key, r.Value)).ToArray()) };
        }

        private static JsonObject WireRow(long id, (long CreatedAt, string State, long? SettledAt) row)
        {
            var wire = new JsonObject { ["type"] = "incoming", ["payment_hash"] = TestDb.Counter(id), ["amount"] = 1000, ["created_at"] = row.CreatedAt };
            switch (row.State)
            {
                case "settled_at":
                    wire["settled_at"] = row.SettledAt;
                    break;
                case "settled_full":
                    wire["state"] = "settled";
                    wire["settled_at"] = row.SettledAt;
                    break;
                case "settled_state":
                    wire["state"] = "settled";
                    break;
                case "stateless":
                    break;
                default:
                    wire["state"] = row.State;
                    break;
            }
            return wire;
        }

        private void SetWalletRow(long id, string kind, long? settledAt, long? createdAt)
        {
            if (kind == "absent")
            {
                _walletRows.Remove(id);
                return;
            }
            var existing = _walletRows.TryGetValue(id, out var row) ? row.CreatedAt : (long?)null;
            _walletRows[id] = (existing ?? createdAt ?? 0, kind, settledAt);
        }

        private static JsonObject CheckoutFor(JsonObject step) => new()
        {
            ["reference"] = step["ref"]!.GetValue<string>(),
            ["payment_hash"] = TestDb.Counter(step["id"]!.GetValue<long>()),
            ["bolt11"] = "lnbc-" + step["id"]!.GetValue<long>(),
            ["amount_msats"] = 1000,
            ["created_at"] = step["created_at"]!.GetValue<long>(),
            ["created_at_source"] = "wallet",
            ["expires_at"] = step["expires_at"]!.GetValue<long>(),
            ["fiat_quote"] = null,
        };

        private static JsonObject? SwapDataFor(JsonObject step)
        {
            var rail = step["rail"]!.GetValue<string>();
            if (rail == "ln") return null;
            return new JsonObject
            {
                ["version"] = 1,
                ["provider_order"] = new JsonObject
                {
                    ["provider"] = "model",
                    ["provider_order_id"] = "order-" + step["id"]!.GetValue<long>(),
                    ["provider_token"] = "model-token",
                    ["pay_in_asset"] = rail,
                    ["expires_at"] = step["deposit_expires_at"]!.GetValue<long>(),
                },
            };
        }

        private Task CommitAsync(JsonObject step) =>
            _repository.CommitAttemptAsync(step["ref"]!.GetValue<string>(), TestDb.Counter(step["id"]!.GetValue<long>()), CheckoutFor(step), SwapDataFor(step));

        private async Task ApplyStepAsync(JsonObject step)
        {
            _walletCalls = 0;
            _walletMode = "ok";
            _failFulfillment = Json.IsTrue(step["fail_fulfillment"]);
            _outcome = null;
            _reusedId = null;
            _lastReason = null;
            switch (step["op"]!.GetValue<string>())
            {
                case "advance":
                    return;
                case "restart":
                    await RebuildAsync();
                    return;
                case "wallet":
                    SetWalletRow(step["id"]!.GetValue<long>(), step["state"]!.GetValue<string>(), Json.Long(step["settled_at"]), Json.Long(step["created_at"]));
                    return;
                case "create":
                    await CreateAsync(step);
                    return;
                case "commit":
                    try
                    {
                        await CommitAsync(step);
                        _outcome = "inserted_or_idempotent";
                    }
                    catch (ConflictException)
                    {
                        _outcome = "conflict";
                    }
                    return;
                case "scan":
                    _walletMode = step["mode"]!.GetValue<string>();
                    _lastReason = (await _reconciler.MaybeReconcileAsync()).Reason;
                    return;
                case "notify":
                    await NotifyAsync(step);
                    return;
                case "replay_settlement":
                    try
                    {
                        await _repository.MarkPaidOnceAsync(TestDb.Counter(step["id"]!.GetValue<long>()), step["paid_at"]!.GetValue<long>(), null, Fulfill);
                    }
                    catch (InvalidOperationException) when (_failFulfillment)
                    {
                    }
                    return;
                case "stale_close":
                    await _repository.RecordReconciliationAsync(TestDb.Counter(step["id"]!.GetValue<long>()), step["status"]!.GetValue<string>(), _now, "stale_model");
                    return;
                default:
                    throw new InvalidOperationException("unknown op " + step["op"]);
            }
        }

        private async Task CreateAsync(JsonObject step)
        {
            var rail = step["rail"]!.GetValue<string>();
            PaymentRecord? selected;
            try
            {
                selected = await _repository.SelectedForAsync(step["ref"]!.GetValue<string>(), rail == "ln" ? "checkout.create" : "swap.create", null, rail == "ln" ? null : rail);
            }
            catch (ConflictException)
            {
                _outcome = "already_paid";
                return;
            }
            if (selected is not null)
            {
                _outcome = "reused";
                _reusedId = Convert.ToInt64(selected.PaymentHash[^12..], 16);
                return;
            }
            await CommitAsync(step);
            _outcome = "inserted";
        }

        private async Task NotifyAsync(JsonObject step)
        {
            var kind = Json.String(step["kind"]) ?? "";
            var finality = step["finality"]!.GetValue<string>();
            var id = step["id"]!.GetValue<long>();
            if (kind != "sent")
            {
                if (finality == "settled_at") SetWalletRow(id, "settled_full", Json.Long(step["settled_at"]), Json.Long(step["created_at"]));
                else if (finality == "state") SetWalletRow(id, "settled_state", null, Json.Long(step["created_at"]));
            }
            var type = kind == "sent" ? "payment_sent" : "payment_received";
            var notification = new JsonObject { ["notification_type"] = type };
            if (finality != "absent")
            {
                var payload = new JsonObject { ["payment_hash"] = TestDb.Counter(id), ["amount"] = 1000 };
                if (finality == "settled_at")
                {
                    payload["type"] = "incoming";
                    payload["state"] = "settled";
                    payload["settled_at"] = Json.Long(step["settled_at"]);
                }
                else if (finality == "state")
                {
                    payload["type"] = "incoming";
                    payload["state"] = "settled";
                }
                else if (finality == "preimage")
                {
                    payload["preimage"] = new string('a', 64);
                }
                notification["notification"] = payload;
            }
            await _reconciler.HandleNotificationAsync(notification);
        }

        private sealed record Row(string Status, string? Reason, long? PaidAt, string Reference, long ExpiresAt, bool HasSwap);

        private async Task<Row?> ReadRowAsync(long id)
        {
            var record = await _repository.FindByPaymentHashAsync(TestDb.Counter(id));
            return record is null ? null : new Row(record.Status, record.StatusReason, record.PaidAt, record.Reference, record.ExpiresAt, record.IsSwap);
        }

        private static Failure Fail(string kind, string message) => new(kind, message);

        private async Task CheckInvariantsAsync(JsonObject step, Dictionary<long, Row> before, Dictionary<long, Row> after, Dictionary<long, (long? ExpiresAt, string? Rail)> info)
        {
            foreach (var (id, row) in after)
            {
                if (!Statuses.Contains(row.Status)) throw Fail("invariant", $"row {id} has status {row.Status}");
                before.TryGetValue(id, out var previous);
                if (previous is not null && previous.Status == "settled" && (row.Status != "settled" || row.PaidAt != previous.PaidAt || row.Reason != previous.Reason))
                {
                    throw Fail("invariant", $"settled row {id} overwritten: {row}");
                }
                if (previous is not null && previous.Status != "pending" && row.Status != previous.Status) throw Fail("invariant", $"closed row {id} changed status to {row.Status}");
                if (previous is not null && previous.Status == "pending" && ClosedStatuses.Contains(row.Status))
                {
                    var mode = Json.String(step["mode"]) ?? "";
                    var op = step["op"]!.GetValue<string>();
                    var ranScan = op == "notify" || (op == "scan" && mode == "ok") || mode.StartsWith("fail_after_", StringComparison.Ordinal);
                    if (!ranScan) throw Fail("invariant", $"row {id} closed without a successful scan");
                    var terminal = _walletRows.TryGetValue(id, out var walletRow) && WalletTerminalStates.Contains(walletRow.State);
                    if (!terminal && _now < info[id].ExpiresAt + GraceSeconds) throw Fail("invariant", $"row {id} closed before expiry + grace");
                }
            }
            foreach (var group in _ledger.GroupBy(e => e.Reference))
            {
                if (group.Count() > 1) throw Fail("invariant", $"reference {group.Key} fulfilled {group.Count()} times");
            }
            foreach (var group in after.Where(r => r.Value.Status == "settled").GroupBy(r => r.Value.Reference))
            {
                var entries = _ledger.Where(e => e.Reference == group.Key).ToList();
                if (entries.Count != 1) throw Fail("invariant", $"reference {group.Key} has settled rows but {entries.Count} fulfillments");
                var first = group.Where(r => r.Value.Reason is null).Select(r => r.Key).ToList();
                if (first.Count != 1 || TestDb.Counter(first[0]) != entries[0].Hash) throw Fail("invariant", $"fulfillment for {group.Key} went to the wrong row");
                foreach (var (id, row) in group)
                {
                    if (row.Reason is not null && row.Reason != "duplicate_settlement") throw Fail("invariant", $"settled row {id} has reason {row.Reason}");
                }
            }
            var live = new Dictionary<string, long>();
            foreach (var (id, row) in after)
            {
                if (row.Status != "pending" || row.Reason == "superseded" || row.ExpiresAt <= _now) continue;
                var rail = row.HasSwap ? info[id].Rail : "ln";
                var key = $"{row.Reference} {rail}";
                if (live.TryGetValue(key, out var other)) throw Fail("invariant", $"two live attempts on {key}: {other} and {id}");
                live[key] = id;
            }
            var counts = await db.QueryAsync($"SELECT COUNT(*) AS total, COUNT(DISTINCT payment_hash) AS distinct_hashes FROM {db.Table}");
            if (Convert.ToInt64(counts[0]["total"]) != Convert.ToInt64(counts[0]["distinct_hashes"])) throw Fail("invariant", "payment_hash is not unique");
        }

        public async Task<(bool Ok, int Step, string? Message)> ReplayAsync(JsonObject sequence)
        {
            var expected = new Dictionary<long, (string Status, string? Reason, long? PaidAt)>();
            var expectedLedger = new List<(string Reference, long Id)>();
            var info = new Dictionary<long, (long? ExpiresAt, string? Rail)>();
            var current = new Dictionary<long, Row>();
            var steps = sequence["steps"]!.AsArray();
            for (var index = 0; index < steps.Count; index++)
            {
                var step = steps[index]!.AsObject();
                try
                {
                    _now = step["t"]!.GetValue<long>();
                    await ApplyStepAsync(step);
                    if (Json.String(step["outcome"]) is { } wantedOutcome)
                    {
                        var actual = _outcome;
                        if (step["op"]!.GetValue<string>() == "commit" && actual == "inserted_or_idempotent" && wantedOutcome is "inserted" or "idempotent") actual = wantedOutcome;
                        if (actual != wantedOutcome) throw Fail("outcome", $"expected {wantedOutcome}, got {actual}");
                        if (wantedOutcome == "reused" && _reusedId != Json.Long(step["reused_id"])) throw Fail("outcome", $"reused {_reusedId}, expected {step["reused_id"]}");
                    }
                    if (Json.String(step["reason"]) is { } wantedReason && _lastReason != wantedReason) throw Fail("outcome", $"reason {_lastReason}, expected {wantedReason}");
                    if (step["rows"] is JsonObject rows)
                    {
                        foreach (var (key, value) in rows)
                        {
                            var id = long.Parse(key);
                            if (!expected.ContainsKey(id)) info[id] = (Json.Long(step["expires_at"]), Json.String(step["rail"]));
                            var tuple = value!.AsArray();
                            expected[id] = (tuple[0]!.GetValue<string>(), Json.String(tuple[1]), Json.Long(tuple[2]));
                        }
                    }
                    if (step["fulfilled"] is JsonArray fulfilled)
                    {
                        foreach (var entry in fulfilled) expectedLedger.Add((entry![0]!.GetValue<string>(), entry[1]!.GetValue<long>()));
                    }
                    var after = new Dictionary<long, Row>();
                    foreach (var id in expected.Keys)
                    {
                        after[id] = await ReadRowAsync(id) ?? throw Fail("state", $"row {id} missing from the engine");
                    }
                    await CheckInvariantsAsync(step, current, after, info);
                    foreach (var (id, wanted) in expected)
                    {
                        var got = after[id];
                        if ((got.Status, got.Reason, got.PaidAt) != wanted) throw Fail("state", $"row {id}: engine {got}, model {wanted}");
                    }
                    if (await db.CountAsync() != expected.Count) throw Fail("state", "the engine holds rows the model does not");
                    var ledger = _ledger.Select(e => (e.Reference, Convert.ToInt64(e.Hash[^12..], 16))).ToList();
                    if (!ledger.SequenceEqual(expectedLedger)) throw Fail("state", $"fulfillment ledger [{string.Join(", ", ledger)}], model [{string.Join(", ", expectedLedger)}]");
                    current = after;
                }
                catch (Failure failure)
                {
                    return (false, index, $"{failure.Kind}: {failure.Message}");
                }
                catch (Exception error)
                {
                    return (false, index, $"error: {error.GetType().Name}: {error.Message}");
                }
            }
            return (true, 0, null);
        }
    }
}
